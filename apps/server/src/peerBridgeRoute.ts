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
// `/peers/:environmentId/ws/negotiate` answers the renderer's HTTP negotiation the
// same way the local `/ws/negotiate` does, but with the remote's answer: the backend
// opens a short-lived link to the remote's bootstrap socket and asks it itself, so no
// renderer frame crosses there. Only the feature socket's compatibility query is
// forwarded on the relay, which lets the remote's `/ws` admit the negotiated session.

import * as FS from "node:fs/promises";

import {
  type AuthSessionId,
  ExecutionEnvironmentDescriptor,
  SERVER_READ_ATTACHMENT_MAX_BYTES,
  ServerReadAttachmentResult,
  WS_BOOTSTRAP_METHOD,
  WS_COMPATIBILITY_QUERY,
  WS_METHODS,
  WS_PROTOCOL_EPOCH,
  WS_PROTOCOL_MAX_REVISION,
  WS_PROTOCOL_MIN_REVISION,
  type WsBootstrapNegotiateInput,
  WsBootstrapNegotiateResult,
  WsCompatibilityError,
} from "@synara/contracts";
import { desktopFlavorFromBundleId } from "@synara/shared/betaFeatures";
import {
  SYNARA_DESKTOP_BUNDLE_ID_ENV,
  synaraMobileCompanionLocation,
} from "@synara/shared/desktopIdentity";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { WebSocket } from "ws";

import { sniffRasterImageMimeType } from "./attachmentRead";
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
import {
  isTrustedAppOrigin,
  normalizeCorsOrigin,
  shouldRejectUntrustedRequestOrigin,
} from "./trustedOrigins";
import { parseWsNegotiateSearchParams } from "./wsCompatibility";
import { type CompanionAdmin, companionDirectory, makeCompanionAdmin } from "./wsPeersRpc";
import { authenticateRpcWebSocketUpgrade } from "./wsRpc";
import { version as serverBuild } from "../package.json" with { type: "json" };

export const PEER_BRIDGE_WS_PATH = "/peers/:environmentId/ws";
export const PEER_BRIDGE_NEGOTIATE_PATH = "/peers/:environmentId/ws/negotiate";
/** The bridge's only HTTP read (DEV-54): a conversation image, fetched over the WS link. */
export const PEER_BRIDGE_ATTACHMENT_PATH = "/peers/:environmentId/attachments/:attachmentId";
/** Same env name and header as extensions/mobile-remote/lib/bridge.mjs. */
export const MOBILE_BRIDGE_SECRET_FILE_ENV = "SYNARA_MOBILE_BRIDGE_SECRET_FILE";
export const MOBILE_BRIDGE_SECRET_HEADER = "x-synara-bridge-secret";
/** The companion bridge's frame ceiling; also the per-direction buffer limit. */
export const PEER_BRIDGE_MAX_PAYLOAD = 16 * 1024 * 1024;

const environmentIdPattern = /^[\w.:-]{1,256}$/;
/** Same shape as the contract's `ServerReadAttachmentInput`: no dot, slash or separator. */
const attachmentIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const ATTACHMENT_READ_TIMEOUT_MS = 30_000;
/** A second fixed id below the probe's, also far above any renderer request id. */
const ATTACHMENT_READ_REQUEST_ID = "9007199254740990";
const BRIDGE_HANDSHAKE_TIMEOUT_MS = 10_000;
const IDENTITY_PROBE_TIMEOUT_MS = 10_000;
const NEGOTIATE_TIMEOUT_MS = 10_000;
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
const decodeNegotiateResult = Schema.decodeUnknownOption(WsBootstrapNegotiateResult);
const decodeCompatibilityError = Schema.decodeUnknownOption(WsCompatibilityError);

/** An RPC exit as the remote encoded it; untrusted until decoded. */
type PeerLinkExit = Readonly<Record<string, unknown>>;

/**
 * Sends one RPC request over the opened link and waits for its exit. Remote output is
 * untrusted: a closed link or silence past the deadline is `null`. Listeners are removed
 * before the link is handed on, so no frame of the renderer's session is consumed here.
 */
function requestOverPeerLink(
  target: WebSocket,
  tag: string,
  payload: unknown,
  timeoutMs: number,
  requestId: string = IDENTITY_PROBE_REQUEST_ID,
): Promise<PeerLinkExit | null> {
  return new Promise((resolve) => {
    const finish = (value: PeerLinkExit | null) => {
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
        if (message._tag !== "Exit" || String(message.requestId) !== requestId)
          continue;
        const exit = message.exit;
        finish(exit && typeof exit === "object" ? (exit as PeerLinkExit) : null);
        return;
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    target.on("message", onMessage);
    target.once("close", onClose);
    target.send(
      JSON.stringify({ _tag: "Request", id: requestId, tag, payload, headers: [] }),
    );
  });
}

const decodeReadAttachmentResult = Schema.decodeUnknownOption(ServerReadAttachmentResult);

/** One request over the opened link; its successful value, untrusted and undecoded, or `null`. */
export async function requestPeerOnce(
  target: WebSocket,
  request: { readonly id: string; readonly tag: string; readonly payload: unknown },
  timeoutMs: number,
): Promise<unknown> {
  const exit = await requestOverPeerLink(
    target,
    request.tag,
    request.payload,
    timeoutMs,
    request.id,
  );
  return exit?._tag === "Success" ? (exit.value ?? null) : null;
}

/**
 * Sends one `server.getEnvironment` request over the opened link. Anything but a
 * well-formed descriptor, a closed link or silence past the deadline is `null`.
 */
export async function probePeerEnvironment(
  target: WebSocket,
  timeoutMs: number = IDENTITY_PROBE_TIMEOUT_MS,
): Promise<ExecutionEnvironmentDescriptor | null> {
  const exit = await requestOverPeerLink(target, WS_METHODS.serverGetEnvironment, {}, timeoutMs);
  return exit?._tag === "Success"
    ? Option.getOrNull(decodeEnvironmentDescriptor(exit.value))
    : null;
}

/** The remote's negotiation verdict, in the shape the local `/ws/negotiate` answers. */
export type PeerNegotiation =
  | { readonly status: 200; readonly body: WsBootstrapNegotiateResult }
  | { readonly status: 426; readonly body: WsCompatibilityError };

/**
 * Asks the remote's bootstrap socket to negotiate `input`. Its answer is untrusted: only a
 * well-formed result or a typed compatibility refusal counts, anything else is `null`.
 */
export async function negotiateOverPeerLink(
  target: WebSocket,
  input: WsBootstrapNegotiateInput,
  timeoutMs: number = NEGOTIATE_TIMEOUT_MS,
): Promise<PeerNegotiation | null> {
  const exit = await requestOverPeerLink(target, WS_BOOTSTRAP_METHOD, input, timeoutMs);
  if (exit?._tag === "Success") {
    const result = Option.getOrNull(decodeNegotiateResult(exit.value));
    return result ? { status: 200, body: result } : null;
  }
  if (exit?._tag !== "Failure" || !Array.isArray(exit.cause)) return null;
  for (const reason of exit.cause as unknown[]) {
    if (!reason || typeof reason !== "object") continue;
    const error = Option.getOrNull(
      decodeCompatibilityError((reason as Record<string, unknown>).error),
    );
    if (error) return { status: 426, body: error };
  }
  return null;
}

/**
 * The companion link for `kind`: the feature socket carries only the renderer's
 * compatibility query (never its token or anything else), and the bootstrap link
 * none, since its request is built here.
 */
export function peerBridgeLinkUrl(
  bridgeUrl: string,
  kind: "feature" | "bootstrap",
  rendererQuery: URLSearchParams = new URLSearchParams(),
): string {
  const url = new URL(bridgeUrl);
  url.search = "";
  if (kind === "bootstrap") {
    url.pathname = `${url.pathname}/bootstrap`;
    return url.toString();
  }
  for (const key of Object.values(WS_COMPATIBILITY_QUERY)) {
    const value = rendererQuery.get(key);
    if (value !== null) url.searchParams.set(key, value);
  }
  return url.toString();
}

/**
 * The only HTTP read a renderer may make through the bridge (DEV-54): one conversation
 * image by attachment id. Any other path is not routed at all. `null` refuses the id.
 */
export function peerAttachmentIdParam(
  params: Readonly<Record<string, string | undefined>>,
): string | null {
  const raw = params.attachmentId;
  if (!raw) return null;
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return attachmentIdPattern.test(id) ? id : null;
}

export interface PeerAttachmentImage {
  readonly mimeType: ServerReadAttachmentResult["mimeType"];
  readonly bytes: Uint8Array;
}

/**
 * Checks the remote's answer as untrusted data: the declared type must be what the bytes
 * really are (a raster image) and the decoded size must stay under the ceiling.
 */
export function decodePeerAttachmentImage(value: unknown): PeerAttachmentImage | null {
  const result = Option.getOrNull(decodeReadAttachmentResult(value));
  if (!result) return null;
  // base64 grows by 4/3; refuse before decoding anything clearly over the ceiling.
  if (result.dataBase64.length > Math.ceil(SERVER_READ_ATTACHMENT_MAX_BYTES / 3) * 4) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(result.dataBase64)) return null;
  const bytes = new Uint8Array(Buffer.from(result.dataBase64, "base64"));
  if (bytes.byteLength === 0 || bytes.byteLength > SERVER_READ_ATTACHMENT_MAX_BYTES) return null;
  const sniffed = sniffRasterImageMimeType(bytes);
  return sniffed && sniffed === result.mimeType ? { mimeType: sniffed, bytes } : null;
}

/** Headers of a peer image served from this origin: never cached, never sniffed, never run. */
export const PEER_ATTACHMENT_RESPONSE_HEADERS = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;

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

type PeerAdmission =
  | { readonly _tag: "Refused"; readonly response: HttpServerResponse.HttpServerResponse }
  | {
      readonly _tag: "Admitted";
      readonly url: URL;
      readonly authenticated: { readonly sessionId: AuthSessionId } | null;
      readonly peerId: string;
      readonly secret: string;
    };

const refuse = (response: HttpServerResponse.HttpServerResponse): PeerAdmission => ({
  _tag: "Refused",
  response,
});

/** Opens the companion link, mapping a refusal to the status the renderer sees. */
const acquireBridgeLink = (url: string, secret: string) =>
  Effect.acquireRelease(
    Effect.tryPromise(() => openBridgeTarget(url, secret)),
    (socket) => Effect.sync(() => socket.terminate()),
  ).pipe(
    Effect.catch((failure) => {
      const status = failure.cause instanceof BridgeRefused ? failure.cause.status : 0;
      return Effect.succeed(
        status === 404
          ? HttpServerResponse.text("Unknown computer", { status: 404 })
          : HttpServerResponse.text("The computer is unreachable", { status: 502 }),
      );
    }),
  );

/**
 * The feature-socket query for a link this backend opens on its own (the DEV-54 read). The
 * remote `/ws` admits only a negotiated session, so it first negotiates with the remote's
 * bootstrap socket as this server's build; a refusal or silence is an HTTP status.
 */
const negotiatedFeatureQuery = (bridgeUrl: string, secret: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const link = yield* acquireBridgeLink(peerBridgeLinkUrl(bridgeUrl, "bootstrap"), secret);
      if (!(link instanceof WebSocket)) return link;
      const answer = yield* Effect.promise(() =>
        negotiateOverPeerLink(link, {
          protocolEpoch: WS_PROTOCOL_EPOCH,
          minRevision: WS_PROTOCOL_MIN_REVISION,
          maxRevision: WS_PROTOCOL_MAX_REVISION,
          clientBuild: serverBuild,
          requiredCapabilities: [],
        }),
      );
      if (answer?.status !== 200)
        return HttpServerResponse.text("The computer is unreachable", { status: 502 });
      return new URLSearchParams({
        [WS_COMPATIBILITY_QUERY.clientBuild]: serverBuild,
        [WS_COMPATIBILITY_QUERY.protocolEpoch]: String(answer.body.protocolEpoch),
        [WS_COMPATIBILITY_QUERY.protocolRevision]: String(answer.body.negotiatedRevision),
        [WS_COMPATIBILITY_QUERY.serverInstanceId]: answer.body.serverInstanceId,
      });
    }),
  );

const sessionFailureResponse = (
  error: unknown,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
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
};

export const makePeerBridgeRouteLayer = (
  makeTarget: (baseDir: string) => PeerBridgeTarget = (baseDir) =>
    makeDefaultPeerBridgeTarget(baseDir),
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const config = yield* ServerConfig;
      const bridgeTarget = makeTarget(config.baseDir);

      // Same admission for the relay and its negotiation: trusted origin, the local
      // `/ws` authentication, owner only, then a known computer and this launch's secret.
      const admitPeer = Effect.gen(function* () {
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
          return refuse(HttpServerResponse.text("Forbidden", { status: 403 }));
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
          return refuse(HttpServerResponse.text("Unauthorized", { status: 401 }));
        if (authenticated && authenticated.role !== "owner")
          return refuse(HttpServerResponse.text("Forbidden", { status: 403 }));

        const environmentId = environmentIdParam(yield* HttpRouter.params);
        if (!environmentId) return refuse(HttpServerResponse.text("Not Found", { status: 404 }));
        const secret = yield* Effect.promise(() => bridgeTarget.readSecret());
        if (!secret)
          return refuse(
            HttpServerResponse.text("The computer bridge is unavailable", { status: 503 }),
          );
        const peerId = yield* Effect.promise(() => bridgeTarget.resolvePeerId(environmentId));
        if (!peerId) return refuse(HttpServerResponse.text("Unknown computer", { status: 404 }));
        return {
          _tag: "Admitted",
          url,
          authenticated: authenticated ?? null,
          peerId,
          secret,
        } satisfies PeerAdmission as PeerAdmission;
      });

      yield* router.add(
        "GET",
        PEER_BRIDGE_WS_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const admission = yield* admitPeer;
          if (admission._tag === "Refused") return admission.response;
          const { authenticated, peerId, secret, url } = admission;

          const bridge = Effect.scoped(
            Effect.gen(function* () {
              // Opened only after the session check, and before the renderer is
              // upgraded so a refusal stays an HTTP status.
              const target = yield* acquireBridgeLink(
                peerBridgeLinkUrl(bridgeTarget.bridgeUrl(peerId), "feature", url.searchParams),
                secret,
              );
              if (!(target instanceof WebSocket)) return target;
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
        }).pipe(Effect.catch(sessionFailureResponse)),
      );

      // The renderer's HTTP negotiation, answered by the remote's bootstrap socket over a
      // link of its own. Like `/ws/remote/:hostId/ws/negotiate`, no bootstrap socket is
      // relayed: the request is built here from the parsed query.
      yield* router.add(
        "GET",
        PEER_BRIDGE_NEGOTIATE_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const admission = yield* admitPeer;
          if (admission._tag === "Refused") return admission.response;
          const { peerId, secret, url } = admission;
          // Desktop renderers fetch from synara://app, as on the local negotiation route.
          const origin = normalizeCorsOrigin(request.headers.origin);
          const headers = {
            "Cache-Control": "no-store",
            ...(origin && isTrustedAppOrigin({ origin, requestOrigin: url.origin, config })
              ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
              : {}),
          };
          const input = parseWsNegotiateSearchParams(url.searchParams);
          if (input instanceof WsCompatibilityError)
            return HttpServerResponse.jsonUnsafe(input, { status: 426, headers });
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const target = yield* acquireBridgeLink(
                peerBridgeLinkUrl(bridgeTarget.bridgeUrl(peerId), "bootstrap"),
                secret,
              );
              if (!(target instanceof WebSocket)) return target;
              const answer = yield* Effect.promise(() => negotiateOverPeerLink(target, input));
              return answer
                ? HttpServerResponse.jsonUnsafe(answer.body, { status: answer.status, headers })
                : HttpServerResponse.text("The computer is unreachable", { status: 502, headers });
            }),
          );
        }).pipe(Effect.catch(sessionFailureResponse)),
      );
      // The bridge's only HTTP read (DEV-54). The bytes cross as one `server.readAttachment`
      // response over a fresh link and reach the renderer from this origin, so no URL or
      // credential of the other computer reaches the DOM.
      yield* router.add(
        "GET",
        PEER_BRIDGE_ATTACHMENT_PATH,
        Effect.gen(function* () {
          const attachmentId = peerAttachmentIdParam(yield* HttpRouter.params);
          if (!attachmentId) return HttpServerResponse.text("Not Found", { status: 404 });
          const admission = yield* admitPeer;
          if (admission._tag === "Refused") return admission.response;
          const { authenticated, peerId, secret } = admission;
          const read = Effect.scoped(
            Effect.gen(function* () {
              const featureQuery = yield* negotiatedFeatureQuery(
                bridgeTarget.bridgeUrl(peerId),
                secret,
              );
              if (!(featureQuery instanceof URLSearchParams)) return featureQuery;
              const target = yield* acquireBridgeLink(
                peerBridgeLinkUrl(bridgeTarget.bridgeUrl(peerId), "feature", featureQuery),
                secret,
              );
              if (!(target instanceof WebSocket)) return target;
              const refusal = yield* Effect.promise(async () =>
                checkPeerIdentity(bridgeTarget, peerId, await probePeerEnvironment(target)),
              );
              if (refusal)
                return HttpServerResponse.text(refusal.reason, {
                  status: refusal.status,
                  headers: { "Cache-Control": "no-store" },
                });
              const image = yield* Effect.promise(async () =>
                decodePeerAttachmentImage(
                  await requestPeerOnce(
                    target,
                    {
                      id: ATTACHMENT_READ_REQUEST_ID,
                      tag: WS_METHODS.serverReadAttachment,
                      payload: { attachmentId },
                    },
                    ATTACHMENT_READ_TIMEOUT_MS,
                  ),
                ),
              );
              return image
                ? HttpServerResponse.uint8Array(image.bytes, {
                    status: 200,
                    contentType: image.mimeType,
                    headers: PEER_ATTACHMENT_RESPONSE_HEADERS,
                  })
                : HttpServerResponse.text("Not Found", {
                    status: 404,
                    headers: { "Cache-Control": "no-store" },
                  });
            }),
          );
          return authenticated
            ? yield* (yield* SessionCredentialService).runAuthenticatedConnection(
                authenticated.sessionId,
                read,
              )
            : yield* read;
        }).pipe(Effect.catch(sessionFailureResponse)),
      );
    }),
  );

export const peerBridgeRouteLayer = makePeerBridgeRouteLayer();
