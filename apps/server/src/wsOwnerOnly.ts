// FILE: wsOwnerOnly.ts
// Purpose: Owner-role admission and account identity filtering for WebSocket RPC.
// Layer: server transport support
//
// Distinct from the external-MCP guard in wsRpc.ts, which additionally
// requires a loopback-only instance: the account RPCs are owner-only on any
// bind — the machine account is owner state on remote hosts too — so the
// check here is the session role and nothing else.

import {
  type ExternalCliSession,
  type ExternalCliSessionListResult,
  type ExternalCliSessionStreamEvent,
  type ImportProjectResult,
  type ServerProviderStatus,
  ServerProviderUpdateError,
  type ServerProviderUpdateInput,
  WsRpcError,
} from "@synara/contracts";
import { type Duration, Effect, Stream } from "effect";

import { CurrentDesktopUpdateAuthority, isMaintenanceAuthority } from "./desktopUpdateRpc";
import type {
  ExternalCliSessionScanner,
  ExternalCliSessionSource,
} from "./provider/externalCliSessions/scanner";
import { withoutProviderAccountIdentity } from "./provider/providerStatusCache";
import { CurrentWsSessionRole, type WsSessionRole } from "./wsConnectionSessions";

export function isOwnerRole(role: WsSessionRole): boolean {
  return role === "owner";
}

/** Paired clients need provider availability. Sign-in identity belongs to the owner. */
export const projectProviderStatusesForWsSession = (
  statuses: ReadonlyArray<ServerProviderStatus>,
) =>
  Effect.gen(function* () {
    const role = yield* CurrentWsSessionRole;
    return isOwnerRole(role) ? statuses : statuses.map(withoutProviderAccountIdentity);
  });

/**
 * Fails with an authorization `WsRpcError` unless the connection's session
 * role is `owner`. Connections without a registered session keep the
 * conservative default role `client` and are refused.
 */
export const requireOwnerRole: Effect.Effect<void, WsRpcError> = Effect.gen(function* () {
  if (!isOwnerRole(yield* CurrentWsSessionRole)) {
    return yield* Effect.fail(
      new WsRpcError({ message: "Owner authorization is required for this operation." }),
    );
  }
});

/**
 * Mates card answers that change owner state (BOTN-S06): `create:*` makes mates
 * (scope, instructions and engine come from the card draft) and `init` runs
 * `git init` plus a commit in a folder on this machine. Other answers (dismiss,
 * start/cancel of a delegation the owner already scoped) stay open.
 */
export function isOwnerOnlyMatesCardOption(optionId: string): boolean {
  return optionId === "init" || optionId.startsWith("create:");
}

/**
 * Provider updates run package-manager commands on this machine, so only the
 * owner may start one, or a `peer` that admission just found holding a live
 * maintenance grant (UPD-04). The denial uses the RPC's own typed error.
 */
export const requireOwnerForProviderUpdate = (
  input: ServerProviderUpdateInput,
): Effect.Effect<void, ServerProviderUpdateError> =>
  Effect.gen(function* () {
    if (
      (yield* CurrentWsSessionRole) === "peer" &&
      isMaintenanceAuthority(yield* CurrentDesktopUpdateAuthority)
    )
      return;
    yield* requireOwnerRole;
  }).pipe(
    Effect.mapError(
      (error) =>
        new ServerProviderUpdateError({
          provider: input.provider,
          ...(input.instanceId ? { instanceId: input.instanceId } : {}),
          reason: error.message,
        }),
    ),
  );

// External CLI sessions (#101, D1): reading other apps' transcripts is owner-only and
// off until the owner turns `externalCliSessionsEnabled` on. While off, nothing on the
// file system is touched: the setting is checked before the scanner runs.

export const EXTERNAL_CLI_SESSIONS_POLL_INTERVAL: Duration.Input = "5 seconds";

export interface ExternalCliSessionsDeps {
  readonly isEnabled: Effect.Effect<boolean, unknown>;
  /** Provider session ids Synara owns, read only when enabled. */
  readonly ownedSessionIds: Effect.Effect<ReadonlySet<string>, unknown>;
  readonly scanner: ExternalCliSessionScanner;
}

const externalCliSessionsOff = () =>
  new WsRpcError({
    message: "External CLI sessions are turned off in Settings.",
    code: "external-cli-sessions-disabled",
    retryable: false,
  });

export const listExternalCliSessions = (
  deps: ExternalCliSessionsDeps,
): Effect.Effect<ExternalCliSessionListResult, WsRpcError> =>
  Effect.gen(function* () {
    yield* requireOwnerRole;
    if (!(yield* deps.isEnabled)) return yield* Effect.fail(externalCliSessionsOff());
    const ownedSessionIds = yield* deps.ownedSessionIds;
    const sessions = yield* Effect.tryPromise(() =>
      deps.scanner.scan({ now: Date.now(), ownedSessionIds }),
    );
    return { sessions };
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof WsRpcError
        ? cause
        : new WsRpcError({ message: "Failed to list external CLI sessions." }),
    ),
  );

/** A snapshot, then upserts/removals per poll. Turning the setting off ends the stream. */
export const streamExternalCliSessions = (
  deps: ExternalCliSessionsDeps,
  interval: Duration.Input = EXTERNAL_CLI_SESSIONS_POLL_INTERVAL,
): Stream.Stream<ExternalCliSessionStreamEvent, WsRpcError> =>
  Stream.unwrap(
    Effect.sync(() => {
      let previous: Map<string, ExternalCliSession> | null = null;
      return Stream.tick(interval).pipe(
        Stream.mapEffect(() => listExternalCliSessions(deps)),
        Stream.flatMap(({ sessions }) => {
          const next = new Map(sessions.map((session) => [session.id, session]));
          const prior = previous;
          previous = next;
          if (!prior) return Stream.make({ type: "snapshot" as const, sessions });
          const events: ExternalCliSessionStreamEvent[] = [];
          for (const session of sessions) {
            const old = prior.get(session.id);
            if (!old || JSON.stringify(old) !== JSON.stringify(session)) {
              events.push({ type: "session-upserted", session });
            }
          }
          for (const id of prior.keys()) {
            if (!next.has(id)) events.push({ type: "session-removed", sessionId: id });
          }
          return Stream.fromIterable(events);
        }),
      );
    }),
  );

/**
 * Imports a listed session as a thread (D9). The client sends only the id; a fresh scan
 * (owner and setting checked inside) resolves it, so an unknown, stale or forged id is
 * refused before anything is imported.
 */
export const importExternalCliSession = <E>(
  deps: ExternalCliSessionsDeps,
  sessionId: string,
  importSession: (source: ExternalCliSessionSource) => Effect.Effect<ImportProjectResult, E>,
): Effect.Effect<ImportProjectResult, WsRpcError | E> =>
  Effect.gen(function* () {
    yield* listExternalCliSessions(deps);
    const source = deps.scanner.resolve(sessionId);
    if (!source) {
      return yield* new WsRpcError({
        message: "This CLI session is no longer listed. Refresh and try again.",
        code: "external-cli-session-not-found",
        retryable: false,
      });
    }
    return yield* importSession(source);
  });
