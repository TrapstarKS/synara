// FILE: peerBridgeRoute.ts
// Purpose: The local `/peers/:environmentId/ws` upgrade a renderer opens to reach
//          a paired computer through this desktop's mobile companion bridge.
// Layer: server transport
//
// Owner-only, like `/ws/remote/:hostId`: the renderer keeps talking only to this
// backend with its current local credential. The backend proves itself to the
// companion's loopback `/mobile/bridge/<peerId>/ws` with the per-launch secret
// file (DEV-11, never an env value), and the companion holds the peer's bridge
// credential, so no peer credential ever reaches the renderer. Frames are relayed
// both ways without parsing, application pings included.
//
// Before the renderer is upgraded, the backend asks the remote for its descriptor
// (`server.getEnvironment`) over the same link: a different flavor is refused, the
// first contact records the remote's `environmentId` in the companion, and a later
// divergence is refused as `identity-mismatch` (DEV-32).
//
// Maintenance calls (update status, install, provider update) cross this link only to
// a same-flavor computer, which is the authority for them: its admission applies the
// bridge allowlist, `confirmRestart`, rate limits and audit (maintenanceAudit.ts, UPD-06).

import * as FS from "node:fs/promises";

import { ExecutionEnvironmentDescriptor, WS_METHODS } from "@synara/contracts";
import { desktopFlavorFromBundleId } from "@synara/shared/betaFeatures";
import {
  SYNARA_DESKTOP_BUNDLE_ID_ENV,
  synaraMobileCompanionLocation,
} from "@synara/shared/desktopIdentity";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { WebSocket } from "ws";

import { makeEffectAuthRequest } from "./auth/effectHttp";
import { ServerAuth } from "./auth/Services/ServerAuth";
import {
  SessionCapacityError,
  SessionCredentialError,
  SessionCredentialService,
} from "./auth/Services/SessionCredentialService";
import { ServerConfig } from "./config";
import { serverEnvironmentChannel } from "./environment/Layers/ServerEnvironment";
import { upgradeNativeWebSocket } from "./nodeHttpServer";
import { RemoteSessionRegistryService } from "./remoteSessions/sessionRegistry";
import { shouldRejectUntrustedRequestOrigin } from "./trustedOrigins";
import { type CompanionAdmin, companionDirectory, makeCompanionAdmin } from "./wsPeersRpc";
import { authenticateRpcWebSocketUpgrade } from "./wsRpc";

export const PEER_BRIDGE_WS_PATH = "/peers/:environmentId/ws";
/** Same env name and header as extensions/mobile-remote/lib/bridge.mjs. */
export const MOBILE_BRIDGE_SECRET_FILE_ENV = "SYNARA_MOBILE_BRIDGE_SECRET_FILE";
export const MOBILE_BRIDGE_SECRET_HEADER = "x-synara-bridge-secret";
/** The companion bridge's frame ceiling; also the per-direction buffer limit. */
export const PEER_BRIDGE_MAX_PAYLOAD = 16 * 1024 * 1024;

const environmentIdPattern = /^[\w.:-]{1,256}$/;
const BRIDGE_HANDSHAKE_TIMEOUT_MS = 10_000;
const IDENTITY_PROBE_TIMEOUT_MS = 10_000;
/** Far above any renderer request id, so the probe never collides with one. */
const IDENTITY_PROBE_REQUEST_ID = "9007199254740991";

/** What the companion answered when asked to record or compare a computer's identity. */
export type PeerIdentityResult = "recorded" | "match" | "mismatch";

export interface PeerBridgeTarget {
  /** The companion's id for the computer the renderer named, or `null` when none matches. */
  readonly resolvePeerId: (environmentId: string) => Promise<string | null>;
  /** This launch's bridge secret, or `null` while it is absent or unreadable. */
  readonly readSecret: () => Promise<string | null>;
  /** The loopback `/mobile/bridge/<peerId>/ws` URL of this flavor's companion. */
  readonly bridgeUrl: (peerId: string) => string;
  /** This install's descriptor channel; a remote reporting another one is refused. */
  readonly channel: NonNullable<ExecutionEnvironmentDescriptor["channel"]>;
  /**
   * Records the remote's `environmentId` on first contact and compares it afterwards.
   * `null` when the companion could not answer, which refuses the connection.
   */
  readonly bindIdentity: (
    peerId: string,
    environmentId: string,
  ) => Promise<PeerIdentityResult | null>;
}

/** Same rule as the companion's `readBridgeSecret`: too short counts as absent. */
export async function readMobileBridgeSecret(path: string | undefined): Promise<string | null> {
  if (!path) return null;
  try {
    const value = (await FS.readFile(path, "utf8")).trim();
    return value.length >= 32 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Matches the companion's recorded `environmentId` first (recorded on first contact,
 * see `checkPeerIdentity`); until then a peer is addressed by its companion id. Companion output is
 * untrusted, so only string ids of the bridge route's shape are accepted.
 */
export async function resolvePeerIdFromCompanion(
  admin: CompanionAdmin,
  environmentId: string,
): Promise<string | null> {
  const response = await admin.request("GET", "/peers");
  if (response.status !== 200 || !Array.isArray(response.data.peers)) return null;
  const peers = response.data.peers.flatMap((raw: unknown) => {
    if (!raw || typeof raw !== "object") return [];
    const peer = raw as Record<string, unknown>;
    return typeof peer.id === "string" && environmentIdPattern.test(peer.id)
      ? [{ id: peer.id, environmentId: peer.environmentId }]
      : [];
  });
  return (
    peers.find((peer) => peer.environmentId === environmentId)?.id ??
    peers.find((peer) => peer.id === environmentId)?.id ??
    null
  );
}

/** Asks the companion to record or compare the identity; its answer is untrusted. */
export async function bindPeerIdentityInCompanion(
  admin: CompanionAdmin,
  peerId: string,
  environmentId: string,
): Promise<PeerIdentityResult | null> {
  const response = await admin.request("POST", "/peers/identity", { id: peerId, environmentId });
  if (response.status === 409 && response.data.error === "identity-mismatch") return "mismatch";
  if (response.status !== 200) return null;
  const result = response.data.result;
  return result === "recorded" || result === "match" ? result : null;
}

export function makeDefaultPeerBridgeTarget(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): PeerBridgeTarget {
  const detected = desktopFlavorFromBundleId(env[SYNARA_DESKTOP_BUNDLE_ID_ENV]);
  const flavor = detected === "unknown" ? "production" : detected;
  const { port } = synaraMobileCompanionLocation({
    flavor,
    stableOverrides: { home: env.SYNARA_MOBILE_HOME, port: env.SYNARA_MOBILE_PORT },
  });
  const admin = makeCompanionAdmin(companionDirectory(flavor, baseDir, env));
  return {
    resolvePeerId: (environmentId) =>
      resolvePeerIdFromCompanion(admin, environmentId).catch(() => null),
    readSecret: () => readMobileBridgeSecret(env[MOBILE_BRIDGE_SECRET_FILE_ENV]),
    bridgeUrl: (peerId) => `ws://127.0.0.1:${port}/mobile/bridge/${encodeURIComponent(peerId)}/ws`,
    channel: serverEnvironmentChannel(env[SYNARA_DESKTOP_BUNDLE_ID_ENV]),
    bindIdentity: (peerId, environmentId) =>
      bindPeerIdentityInCompanion(admin, peerId, environmentId).catch(() => null),
  };
}

const decodeEnvironmentDescriptor = Schema.decodeUnknownOption(ExecutionEnvironmentDescriptor);

/**
 * Sends one `server.getEnvironment` request over the opened link and waits for its
 * exit. Remote output is untrusted: anything but a well-formed descriptor, a closed
 * link or silence past the deadline is `null`. Listeners are removed before the link
 * is handed to the relay, so no frame of the renderer's session is consumed here.
 */
export function probePeerEnvironment(
  target: WebSocket,
  timeoutMs: number = IDENTITY_PROBE_TIMEOUT_MS,
): Promise<ExecutionEnvironmentDescriptor | null> {
  return new Promise((resolve) => {
    const finish = (value: ExecutionEnvironmentDescriptor | null) => {
      clearTimeout(timer);
      target.off("message", onMessage);
      target.off("close", onClose);
      resolve(value);
    };
    const onClose = () => finish(null);
    const onMessage = (data: unknown, binary: boolean) => {
      if (binary) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        return;
      }
      for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!frame || typeof frame !== "object") continue;
        const message = frame as Record<string, unknown>;
        if (message._tag !== "Exit" || String(message.requestId) !== IDENTITY_PROBE_REQUEST_ID)
          continue;
        const exit = message.exit as Record<string, unknown> | undefined;
        finish(
          exit?._tag === "Success"
            ? Option.getOrNull(decodeEnvironmentDescriptor(exit.value))
            : null,
        );
        return;
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    target.on("message", onMessage);
    target.once("close", onClose);
    target.send(
      JSON.stringify({
        _tag: "Request",
        id: IDENTITY_PROBE_REQUEST_ID,
        tag: WS_METHODS.serverGetEnvironment,
        payload: {},
        headers: [],
      }),
    );
  });
}

export type PeerIdentityRefusal =
  | { readonly status: 403; readonly reason: "flavor-mismatch" }
  | { readonly status: 409; readonly reason: "identity-mismatch" }
  | { readonly status: 502; readonly reason: "identity-unavailable" };

/**
 * Same flavor is required before any renderer frame crosses; then the first contact
 * records the remote's environmentId and every later connection must match it.
 */
export async function checkPeerIdentity(
  bridgeTarget: Pick<PeerBridgeTarget, "channel" | "bindIdentity">,
  peerId: string,
  descriptor: ExecutionEnvironmentDescriptor | null,
): Promise<PeerIdentityRefusal | null> {
  if (!descriptor) return { status: 502, reason: "identity-unavailable" };
  // An older remote that reports no channel cannot prove its flavor, so it is refused.
  if (descriptor.channel !== bridgeTarget.channel)
    return { status: 403, reason: "flavor-mismatch" };
  const bound = await bridgeTarget.bindIdentity(peerId, descriptor.environmentId);
  if (bound === "mismatch") return { status: 409, reason: "identity-mismatch" };
  return bound ? null : { status: 502, reason: "identity-unavailable" };
}

/** A code `ws` may send is forwarded as is; anything else (1005/1006/1015) becomes 1012. */
export function peerBridgeCloseCode(code: number): number {
  return code === 1000 ||
    code === 1001 ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1012;
}

/**
 * Relays frames both ways without parsing them. A side whose peer is not open or has
 * more than `maxBuffered` bytes queued is closed with 1013 and the other terminated;
 * either side closing closes the other with an explicit code (1012 when it dropped).
 * Resolves once both sockets are closed.
 */
export function relayPeerBridge(
  client: WebSocket,
  target: WebSocket,
  { maxBuffered = PEER_BRIDGE_MAX_PAYLOAD }: { readonly maxBuffered?: number } = {},
): Promise<void> {
  const relay = (from: WebSocket, to: WebSocket) =>
    from.on("message", (data, binary) => {
      if (to.readyState !== WebSocket.OPEN || to.bufferedAmount > maxBuffered) {
        from.close(1013, "Reconnect");
        to.terminate();
        return;
      }
      to.send(data, { binary });
    });
  relay(client, target);
  relay(target, client);
  const finish = (to: WebSocket, code: number, reason: string) => {
    if (to.readyState === WebSocket.CONNECTING || to.readyState === WebSocket.OPEN)
      to.close(peerBridgeCloseCode(code), reason);
  };
  // `ws` always follows an error with `close` (1006), which then sets the other side's code.
  client.on("error", () => {});
  target.on("error", () => {});
  const closed = (socket: WebSocket) =>
    socket.readyState === WebSocket.CLOSED
      ? Promise.resolve()
      : new Promise<void>((resolve) => socket.once("close", () => resolve()));
  client.on("close", (code) => finish(target, code, "Bridge client closed"));
  target.on("close", (code) => finish(client, code, "Peer disconnected"));
  return Promise.all([closed(client), closed(target)]).then(() => undefined);
}

class BridgeRefused extends Error {
  constructor(readonly status: number) {
    super(`The companion bridge refused the connection (${status}).`);
  }
}

/** Opens the companion link before the renderer is upgraded, so refusals stay HTTP. */
function openBridgeTarget(url: string, secret: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    // Built from scratch: no Origin (the companion refuses one) and nothing from the renderer.
    const target = new WebSocket(url, {
      headers: { [MOBILE_BRIDGE_SECRET_HEADER]: secret },
      maxPayload: PEER_BRIDGE_MAX_PAYLOAD,
      handshakeTimeout: BRIDGE_HANDSHAKE_TIMEOUT_MS,
      perMessageDeflate: false,
    });
    const fail = (error: Error) => {
      target.terminate();
      reject(error);
    };
    target.once("unexpected-response", (request, response) => {
      response.resume();
      request.destroy();
      fail(new BridgeRefused(response.statusCode ?? 502));
    });
    target.once("error", fail);
    target.once("open", () => {
      target.off("error", fail);
      resolve(target);
    });
  });
}

function environmentIdParam(params: Readonly<Record<string, string | undefined>>): string | null {
  const raw = params.environmentId;
  if (!raw) return null;
  try {
    const id = decodeURIComponent(raw);
    return environmentIdPattern.test(id) ? id : null;
  } catch {
    return null;
  }
}

export const makePeerBridgeRouteLayer = (
  makeTarget: (baseDir: string) => PeerBridgeTarget = (baseDir) =>
    makeDefaultPeerBridgeTarget(baseDir),
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const config = yield* ServerConfig;
      const bridgeTarget = makeTarget(config.baseDir);
      yield* router.add(
        "GET",
        PEER_BRIDGE_WS_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const serverAuth = yield* ServerAuth;
          const url = HttpServerRequest.toURL(request);
          if (
            !url ||
            shouldRejectUntrustedRequestOrigin({
              rawOrigin: request.headers.origin,
              requestOrigin: url.origin,
              config,
            })
          ) {
            return HttpServerResponse.text("Forbidden", { status: 403 });
          }
          // Same admission as the local `/ws`; only the owner may cross to another computer.
          const authenticated = yield* authenticateRpcWebSocketUpgrade({
            config,
            legacyToken: url.searchParams.get("token"),
            request: makeEffectAuthRequest(request),
            serverAuth,
            remoteSessions: yield* RemoteSessionRegistryService,
          }).pipe(Effect.catch(() => Effect.succeed("refused" as const)));
          if (authenticated === "refused")
            return HttpServerResponse.text("Unauthorized", { status: 401 });
          if (authenticated && authenticated.role !== "owner")
            return HttpServerResponse.text("Forbidden", { status: 403 });

          const environmentId = environmentIdParam(yield* HttpRouter.params);
          if (!environmentId) return HttpServerResponse.text("Not Found", { status: 404 });
          const secret = yield* Effect.promise(() => bridgeTarget.readSecret());
          if (!secret)
            return HttpServerResponse.text("The computer bridge is unavailable", { status: 503 });
          const peerId = yield* Effect.promise(() => bridgeTarget.resolvePeerId(environmentId));
          if (!peerId) return HttpServerResponse.text("Unknown computer", { status: 404 });

          const bridge = Effect.scoped(
            Effect.gen(function* () {
              // Opened only after the session check, and before the renderer is
              // upgraded so a refusal stays an HTTP status.
              const target = yield* Effect.acquireRelease(
                Effect.tryPromise(() => openBridgeTarget(bridgeTarget.bridgeUrl(peerId), secret)),
                (socket) => Effect.sync(() => socket.terminate()),
              ).pipe(Effect.catch((failure) => Effect.succeed(failure.cause)));
              if (!(target instanceof WebSocket)) {
                const status = target instanceof BridgeRefused ? target.status : 0;
                return status === 404
                  ? HttpServerResponse.text("Unknown computer", { status: 404 })
                  : HttpServerResponse.text("The computer is unreachable", { status: 502 });
              }
              const refusal = yield* Effect.promise(async () =>
                checkPeerIdentity(bridgeTarget, peerId, await probePeerEnvironment(target)),
              );
              if (refusal)
                return HttpServerResponse.text(refusal.reason, {
                  status: refusal.status,
                  headers: { "Cache-Control": "no-store" },
                });
              // Interruption terminates both sockets: the upgrade's finalizer the
              // renderer side, the release above the companion link.
              const socket = yield* upgradeNativeWebSocket(request.source);
              yield* Effect.promise(() => relayPeerBridge(socket, target));
              return HttpServerResponse.empty();
            }),
          );
          // Match `/ws`: durable owner sessions own their live bridges too. The
          // trusted-loopback/desktop path has no session to expire.
          return authenticated
            ? yield* (yield* SessionCredentialService).runAuthenticatedConnection(
                authenticated.sessionId,
                bridge,
              )
            : yield* bridge;
        }).pipe(
          Effect.catch((error: unknown): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
            if (error instanceof SessionCredentialError)
              return Effect.succeed(HttpServerResponse.text(error.message, { status: 401 }));
            if (error instanceof SessionCapacityError)
              return Effect.succeed(
                HttpServerResponse.text(error.message, {
                  status: 429,
                  headers: {
                    "Cache-Control": "no-store",
                    "Retry-After": String(error.retryAfterSeconds),
                  },
                }),
              );
            return Effect.succeed(HttpServerResponse.empty());
          }),
        ),
      );
    }),
  );

export const peerBridgeRouteLayer = makePeerBridgeRouteLayer();
