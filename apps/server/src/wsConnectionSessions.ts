// Purpose: correlate authenticated WebSocket upgrades with RPC handler execution.
// Layer: server transport support
//
// RpcServer.toHttpEffectWebsocket forks the RPC server on the layer-build scope,
// so services provided around the per-connection HTTP upgrade effect never reach
// handler fibers. This registry bridges that gap: the upgrade route registers the
// connection's authenticated session under an unguessable key, injects the key as
// a synthetic request header (overriding any client-supplied value), and the RPC
// admission middleware resolves it back into handler-scoped services. Logical
// request headers are filtered before the RPC transport adds this trusted key.
import { randomUUID } from "node:crypto";
import { WS_PEER_ACTOR_AGENT, type WsPeerActor } from "@synara/contracts";
import { CurrentArtifactDevice } from "./artifactSessions";
import { CurrentDesktopUpdateAuthority } from "./desktopUpdateRpc";

import { Effect, Layer, Scope, ServiceMap } from "effect";
import { RpcSerialization } from "effect/unstable/rpc";

import {
  CurrentManagedAttachmentPrincipal,
  type ManagedAttachmentPrincipal,
} from "./managedAttachmentPrincipal";

/**
 * `peer` is a local connection the desktop downgraded for another computer's
 * companion hop; it is never an owner.
 */
export type WsSessionRole = "owner" | "client" | "peer";

export const CurrentWsSessionRole = ServiceMap.Reference<WsSessionRole>(
  "synara/ws/CurrentSessionRole",
  { defaultValue: () => "client" },
);

/**
 * Who drives a `peer` session, as the paired computer's desktop attested it on the
 * bridge (BOTN-D09): its owner's window (`human`) or one of its agents (`agent`).
 * Fixed for the connection at upgrade, never from a request; `agent` unless a `peer`
 * session carried the exact `human` attestation. Meaningful only with role `peer`.
 */
export const CurrentWsPeerActor = ServiceMap.Reference<WsPeerActor>("synara/ws/CurrentPeerActor", {
  defaultValue: () => WS_PEER_ACTOR_AGENT,
});

export interface WsConnectionSession {
  readonly role: WsSessionRole;
  readonly attachmentPrincipal: ManagedAttachmentPrincipal;
  readonly artifactDevice?: (() => boolean) | undefined;
  readonly desktopUpdateAuthority?: string | undefined;
  /** Companion bridge session id behind a `peer` connection (UPD-04); set only with that role. */
  readonly peerId?: string | undefined;
  /** Attested actor behind a `peer` connection (BOTN-D09); ignored on any other role. */
  readonly peerActor?: WsPeerActor | undefined;
}

/**
 * Synthetic header carrying the connection-session key. It is set server-side on
 * the upgrade request (never sent to clients), and Headers.set overrides any
 * upgrade value. withoutWsConnectionSessionHeaders also removes logical request
 * overrides before Effect merges request and upgrade headers.
 */
export const WS_CONNECTION_SESSION_HEADER = "x-synara-ws-connection-session";

/** Preserve protocol metadata while keeping connection identity transport-owned. */
export function withoutWsConnectionSessionHeaders(
  serialization: RpcSerialization.RpcSerialization["Service"],
): RpcSerialization.RpcSerialization["Service"] {
  return {
    ...serialization,
    makeUnsafe: () => {
      const parser = serialization.makeUnsafe();
      return {
        encode: parser.encode,
        decode: (data) =>
          parser.decode(data).map((message) => {
            if (
              !message ||
              typeof message !== "object" ||
              !("_tag" in message) ||
              message._tag !== "Request" ||
              !("headers" in message) ||
              !Array.isArray(message.headers) ||
              message.headers.length === 0
            )
              return message;
            // Effect appends logical headers after upgrade headers; remove only
            // our reserved key before that merge, including case variants.
            return {
              ...message,
              headers: message.headers.filter(
                (header: unknown) =>
                  !Array.isArray(header) ||
                  typeof header[0] !== "string" ||
                  header[0].toLowerCase() !== WS_CONNECTION_SESSION_HEADER,
              ),
            };
          }),
      };
    },
  };
}

export interface WsConnectionSessionsShape {
  /** Registers the session for the lifetime of the connection scope. */
  readonly register: (session: WsConnectionSession) => Effect.Effect<string, never, Scope.Scope>;
  readonly lookup: (key: string | undefined) => WsConnectionSession | undefined;
  /** Registers cleanup on a live socket; false means it has already closed. */
  readonly onClose: (key: string, cleanup: () => void) => boolean;
}

export class WsConnectionSessions extends ServiceMap.Service<
  WsConnectionSessions,
  WsConnectionSessionsShape
>()("synara/ws/WsConnectionSessions") {}

// Process-wide, not per registry: every registry instance holds real sockets of
// this one server, and consumers outside the WebSocket route (the agent gateway)
// cannot reach the route-local instance.
let openOwnerSessions = 0;

/** True while at least one owner-role WebSocket connection is open. */
export function hasOpenOwnerSession(): boolean {
  return openOwnerSessions > 0;
}

export const makeWsConnectionSessions = Effect.sync(() => {
  const sessions = new Map<
    string,
    { readonly session: WsConnectionSession; readonly cleanups: Set<() => void> }
  >();
  return {
    register: (session: WsConnectionSession) =>
      Effect.gen(function* () {
        const key = randomUUID();
        const cleanups = new Set<() => void>();
        sessions.set(key, { session, cleanups });
        const isOwner = session.role === "owner";
        if (isOwner) openOwnerSessions += 1;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (isOwner) openOwnerSessions -= 1;
            sessions.delete(key);
            for (const cleanup of cleanups) cleanup();
            cleanups.clear();
          }),
        );
        return key;
      }),
    lookup: (key: string | undefined) =>
      key === undefined ? undefined : sessions.get(key)?.session,
    onClose: (key: string, cleanup: () => void) => {
      const connection = sessions.get(key);
      if (!connection) return false;
      connection.cleanups.add(cleanup);
      return true;
    },
  } satisfies WsConnectionSessionsShape;
});

export const WsConnectionSessionsLive = Layer.effect(
  WsConnectionSessions,
  makeWsConnectionSessions,
);

/**
 * Provides the connection session's identity services to an RPC handler
 * effect. Direct local callers may keep the defaults when no session is
 * supplied; network admission must reject missing or expired registry keys.
 */
export function provideWsConnectionSession<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  session: WsConnectionSession | undefined,
): Effect.Effect<A, E, R> {
  return session
    ? effect.pipe(
        Effect.provideService(CurrentArtifactDevice, session.artifactDevice),
        Effect.provideService(CurrentWsSessionRole, session.role),
        Effect.provideService(CurrentManagedAttachmentPrincipal, session.attachmentPrincipal),
        Effect.provideService(CurrentDesktopUpdateAuthority, session.desktopUpdateAuthority),
        Effect.provideService(
          CurrentWsPeerActor,
          session.role === "peer"
            ? (session.peerActor ?? WS_PEER_ACTOR_AGENT)
            : WS_PEER_ACTOR_AGENT,
        ),
      )
    : effect;
}
