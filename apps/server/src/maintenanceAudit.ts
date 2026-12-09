// FILE: maintenanceAudit.ts
// Purpose: The target-side guard for maintenance calls relayed by a paired computer
//          over the companion bridge (UPD-06, D-116): an explicit method allowlist,
//          `confirmRestart` on `install`, per-caller rate limits and a JSONL audit trail.
// Layer: server transport (used by wsRequestAdmission after the maintenance grant check)
//
// The bridge relays frames without parsing them (peerBridgeRoute.ts); the authority
// is the target, which sees every relayed call as a `peer` session. A maintenance
// method crosses only when it is on MAINTENANCE_BRIDGE_ALLOWLIST, so classifying a
// new method as `maintenance` in peerSessionPolicy.ts is not enough to expose it.
//
// The audit file lives in this flavor's own logs directory and holds only
// `{ts, callerKind, peerId, method, action, expectedVersion, result}`: never payloads,
// error messages, prompts, paths or project names. Retention is by size.

import * as Path from "node:path";

import { WS_METHODS, WsRpcError } from "@synara/contracts";
import { RotatingFileSink } from "@synara/shared/logging";
import { Effect, Exit, ServiceMap } from "effect";

import {
  ensurePrivateDirectorySync,
  ensurePrivateFileSync,
  PRIVATE_FILE_MODE,
} from "./privatePathPermissions";

/** The only maintenance methods a paired computer may call through the bridge. */
export const MAINTENANCE_BRIDGE_ALLOWLIST: ReadonlySet<string> = new Set([
  WS_METHODS.serverGetMaintenanceInventory,
  WS_METHODS.serverDesktopUpdateStatus,
  WS_METHODS.serverDesktopUpdate,
  WS_METHODS.serverUpdateProvider,
]);

/** Reads: allowlisted but neither rate limited nor audited, so fleet polling stays cheap. */
const MAINTENANCE_READ_METHODS: ReadonlySet<string> = new Set([
  WS_METHODS.serverGetMaintenanceInventory,
  WS_METHODS.serverDesktopUpdateStatus,
]);

/** One `install` per target machine in this window, whichever peer asks (D-116). */
export const MAINTENANCE_INSTALL_COOLDOWN_MS = 2 * 60_000;
/** Maintenance actions each peer may start per sliding hour (D-116). */
export const MAINTENANCE_ACTIONS_PER_HOUR = 6;
const HOUR_MS = 60 * 60_000;

export const MAINTENANCE_AUDIT_FILE = "maintenance-audit.jsonl";
const MAINTENANCE_AUDIT_MAX_BYTES = 1024 * 1024;
const MAINTENANCE_AUDIT_MAX_FILES = 2;

export type MaintenanceRefusalCode =
  | "maintenance_not_allowlisted"
  | "maintenance_confirm_required"
  | "maintenance_install_cooldown"
  | "maintenance_rate_limited";

export type MaintenanceAuditResult = "ok" | "not_accepted" | "error" | MaintenanceRefusalCode;

export interface MaintenanceAuditRecord {
  readonly ts: string;
  readonly callerKind: "peer";
  readonly peerId: string;
  readonly method: string;
  readonly action: string | null;
  readonly expectedVersion: string | null;
  readonly result: MaintenanceAuditResult;
}

export type MaintenanceAuditSink = (record: MaintenanceAuditRecord) => Effect.Effect<void>;

const REFUSAL_MESSAGES: Record<MaintenanceRefusalCode, string> = {
  maintenance_not_allowlisted: "This maintenance action is not available to paired computers.",
  maintenance_confirm_required: "Confirm the restart before installing an update on this computer.",
  maintenance_install_cooldown: "This computer started an update moments ago. Try again later.",
  maintenance_rate_limited: "Too many maintenance actions on this computer. Try again later.",
};

const boundedString = (value: unknown, max: number, pattern: RegExp): string | null =>
  typeof value === "string" && value.length <= max && pattern.test(value) ? value : null;

/** Only the fields the audit and the limits need; everything else in the payload is ignored. */
function describeCall(method: string, payload: unknown) {
  const input = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  if (method === WS_METHODS.serverDesktopUpdate) {
    return {
      action: boundedString(input.action, 16, /^[a-z]+$/),
      expectedVersion: boundedString(input.expectedVersion, 64, /^[\w.+-]+$/),
      confirmRestart: input.confirmRestart === true,
      acknowledgesRestart: typeof input.restartToken === "string",
    };
  }
  if (method === WS_METHODS.serverUpdateProvider) {
    // The provider kind is a fixed enum; the instance id is user-named and stays out.
    return {
      action: boundedString(input.provider, 64, /^[\w-]+$/),
      expectedVersion: null,
      confirmRestart: false,
      acknowledgesRestart: false,
    };
  }
  return { action: null, expectedVersion: null, confirmRestart: false, acknowledgesRestart: false };
}

function auditResultOf(exit: Exit.Exit<unknown, unknown>): MaintenanceAuditResult {
  if (Exit.isFailure(exit)) return "error";
  const value = exit.value;
  return value && typeof value === "object" && (value as { accepted?: unknown }).accepted === false
    ? "not_accepted"
    : "ok";
}

export interface MaintenanceRelayGuard {
  /**
   * Runs `effect` for an already granted peer, or fails with a typed `WsRpcError`.
   * The peerId comes from the authenticated session, never from the payload.
   */
  readonly guard: <A, E, R>(
    peerId: string,
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | WsRpcError, R>;
}

export function makeMaintenanceRelayGuard(options: {
  readonly audit: MaintenanceAuditSink;
  readonly now?: () => number;
}): MaintenanceRelayGuard {
  const now = options.now ?? Date.now;
  let lastInstallAt: number | null = null;
  const actionsByPeer = new Map<string, number[]>();

  /** Admits and records the call, or returns why it is refused and when to retry. */
  const take = (
    peerId: string,
    countsAsInstall: boolean,
  ): { readonly code: MaintenanceRefusalCode; readonly retryAfterMs: number } | null => {
    const at = now();
    if (
      countsAsInstall &&
      lastInstallAt !== null &&
      at - lastInstallAt < MAINTENANCE_INSTALL_COOLDOWN_MS
    ) {
      return {
        code: "maintenance_install_cooldown",
        retryAfterMs: MAINTENANCE_INSTALL_COOLDOWN_MS - (at - lastInstallAt),
      };
    }
    const recent = (actionsByPeer.get(peerId) ?? []).filter((time) => at - time < HOUR_MS);
    if (recent.length >= MAINTENANCE_ACTIONS_PER_HOUR) {
      actionsByPeer.set(peerId, recent);
      return { code: "maintenance_rate_limited", retryAfterMs: HOUR_MS - (at - recent[0]!) };
    }
    recent.push(at);
    actionsByPeer.set(peerId, recent);
    if (countsAsInstall) lastInstallAt = at;
    return null;
  };

  function guard<A, E, R>(
    peerId: string,
    method: string,
    payload: unknown,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | WsRpcError, R> {
    if (!MAINTENANCE_BRIDGE_ALLOWLIST.has(method)) {
      return Effect.fail(
        new WsRpcError({
          code: "maintenance_not_allowlisted",
          message: REFUSAL_MESSAGES.maintenance_not_allowlisted,
        }),
      );
    }
    if (MAINTENANCE_READ_METHODS.has(method)) return effect;

    const call = describeCall(method, payload);
    const record = (result: MaintenanceAuditResult) =>
      options.audit({
        ts: new Date(now()).toISOString(),
        callerKind: "peer",
        peerId,
        method,
        action: call.action,
        expectedVersion: call.expectedVersion,
        result,
      });
    const refuse = (
      code: MaintenanceRefusalCode,
      retryAfterMs?: number,
    ): Effect.Effect<never, WsRpcError> =>
      record(code).pipe(
        Effect.andThen(
          Effect.fail(
            new WsRpcError({
              code,
              message: REFUSAL_MESSAGES[code],
              ...(retryAfterMs === undefined
                ? {}
                : { retryable: true, retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)) }),
            }),
          ),
        ),
      );

    const install = call.action === "install";
    if (install && !call.confirmRestart) return refuse("maintenance_confirm_required");
    // The restartToken acknowledgement completes the install this window admitted; it
    // still counts toward the hourly budget, since a forged token reaches the backup step.
    const refusal = Effect.sync(() => take(peerId, install && !call.acknowledgesRestart));
    return refusal.pipe(
      Effect.flatMap(
        (denied): Effect.Effect<A, E | WsRpcError, R> =>
          denied
            ? refuse(denied.code, denied.retryAfterMs)
            : effect.pipe(Effect.onExit((exit) => record(auditResultOf(exit)))),
      ),
    );
  }

  return { guard };
}

/** Appends JSONL to `<logsDir>/maintenance-audit.jsonl`; a failed write never blocks the call. */
export function makeMaintenanceAuditFileSink(logsDir: string): MaintenanceAuditSink {
  const filePath = Path.join(logsDir, MAINTENANCE_AUDIT_FILE);
  let sink: RotatingFileSink | null = null;
  return (record) =>
    Effect.sync(() => {
      if (!sink) {
        ensurePrivateDirectorySync(logsDir);
        ensurePrivateFileSync(filePath);
        sink = new RotatingFileSink({
          filePath,
          maxBytes: MAINTENANCE_AUDIT_MAX_BYTES,
          maxFiles: MAINTENANCE_AUDIT_MAX_FILES,
          mode: PRIVATE_FILE_MODE,
        });
      }
      sink.write(`${JSON.stringify(record)}\n`);
    }).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("Maintenance audit write failed", { method: record.method }),
      ),
    );
}

/**
 * The guard wsRequestAdmission applies to granted maintenance calls. The server wires
 * the file-backed one (wsRpc.ts); the default refuses every relayed maintenance call so
 * an unwired admission never runs one without limits or audit.
 */
export const PeerMaintenanceRelayGuard = ServiceMap.Reference<MaintenanceRelayGuard>(
  "synara/ws/PeerMaintenanceRelayGuard",
  {
    defaultValue: () => ({
      guard: <A, E, R>(): Effect.Effect<A, E | WsRpcError, R> =>
        Effect.fail(
          new WsRpcError({
            code: "maintenance_not_allowlisted",
            message: REFUSAL_MESSAGES.maintenance_not_allowlisted,
          }),
        ),
    }),
  },
);
