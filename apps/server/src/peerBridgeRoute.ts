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
//
// `/peers/:environmentId/ws/negotiate` answers the renderer's HTTP negotiation the
// same way the local `/ws/negotiate` does, but with the remote's answer: the backend
// opens a short-lived link to the remote's bootstrap socket and asks it itself, so no
// renderer frame crosses there. Only the feature socket's compatibility query is
// forwarded on the relay, which lets the remote's `/ws` admit the negotiated session.

import {
  type AuthSessionId,
  ExecutionEnvironmentDescriptor,
  SERVER_READ_ATTACHMENT_MAX_BYTES,
  ServerReadAttachmentResult,
  WS_BOOTSTRAP_METHOD,
  WS_COMPATIBILITY_QUERY,
  WS_FEATURE_PATH,
  WS_METHODS,
  WS_PEER_ACTOR_HUMAN,
  WS_PROTOCOL_EPOCH,
  WS_PROTOCOL_MAX_REVISION,
  WS_PROTOCOL_MIN_REVISION,
  type WsBootstrapNegotiateInput,
  WsBootstrapNegotiateResult,
  WsCompatibilityError,
} from "@synara/contracts";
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
import { upgradeNativeWebSocket } from "./nodeHttpServer";
import { RemoteSessionRegistryService } from "./remoteSessions/sessionRegistry";
import {
  isTrustedAppOrigin,
  normalizeCorsOrigin,
  shouldRejectUntrustedRequestOrigin,
} from "./trustedOrigins";
import {
  environmentIdPattern,
  makeDefaultPeerBridgeTarget,
  negotiateOverPeerLink,
  openPeerBridgeSocket,
  peerBridgeLinkUrl,
  PEER_BRIDGE_MAX_PAYLOAD,
  PeerBridgeRefused,
  type PeerBridgeTarget,
  requestOverPeerLink,
} from "./peerBridgeClient";
import { parseWsNegotiateSearchParams } from "./wsCompatibility";
import { authenticateRpcWebSocketUpgrade } from "./wsRpc";
import { version as serverBuild } from "../package.json" with { type: "json" };

export {
  bindPeerIdentityInCompanion,
  MOBILE_BRIDGE_SECRET_FILE_ENV,
  MOBILE_BRIDGE_SECRET_HEADER,
  makeDefaultPeerBridgeTarget,
  negotiateOverPeerLink,
  openPeerBridgeSocket,
  peerBridgeLinkUrl,
  PEER_BRIDGE_MAX_PAYLOAD,
  PeerBridgeRefused,
  type PeerBridgeTarget,
  type PeerIdentityResult,
  type PeerNegotiation,
  readMobileBridgeSecret,
  resolvePeerIdFromCompanion,
} from "./peerBridgeClient";

export const PEER_BRIDGE_WS_PATH = "/peers/:environmentId/ws";
export const PEER_BRIDGE_NEGOTIATE_PATH = "/peers/:environmentId/ws/negotiate";
/** The bridge's only HTTP read (DEV-54): a conversation image, fetched over the WS link. */
export const PEER_BRIDGE_ATTACHMENT_PATH = "/peers/:environmentId/attachments/:attachmentId";
/** An image file of the peer, by `path` (absolute, or relative to `cwd`) in the query. */
export const PEER_BRIDGE_FILE_IMAGE_PATH = "/peers/:environmentId/file-image";
const PEER_FILE_IMAGE_PATH_MAX_LENGTH = 4096;

/** Same shape as the contract's `ServerReadAttachmentInput`: no dot, slash or separator. */
const attachmentIdPattern = /^[A-Za-z0-9_-]{1,256}$/;
const ATTACHMENT_READ_TIMEOUT_MS = 30_000;
/** A second fixed id below the probe's, also far above any renderer request id. */
const ATTACHMENT_READ_REQUEST_ID = "9007199254740990";
const IDENTITY_PROBE_TIMEOUT_MS = 10_000;

const decodeEnvironmentDescriptor = Schema.decodeUnknownOption(ExecutionEnvironmentDescriptor);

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

/** The `server.readFileImage` payload a file-image request names; `null` refuses it. */
export function peerFileImageQuery(
  requestUrl: string,
): { readonly path: string; readonly cwd?: string } | null {
  let url: URL;
  try {
    url = new URL(requestUrl, "http://peer.invalid");
  } catch {
    return null;
  }
  const filePath = url.searchParams.get("path")?.trim();
  const cwd = url.searchParams.get("cwd")?.trim();
  const valid = (value: string) =>
    value.length > 0 && value.length <= PEER_FILE_IMAGE_PATH_MAX_LENGTH && !value.includes("\0");
  if (!filePath || !valid(filePath) || (cwd !== undefined && cwd !== "" && !valid(cwd)))
    return null;
  return cwd ? { path: filePath, cwd } : { path: filePath };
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

/**
 * Headers of a peer image served from this origin: never cached, never sniffed, never run.
 *
 * The desktop renderer is `synara://app` and this server is `http://127.0.0.1:<port>`, so the
 * `<img>` load is cross-origin. `Cross-Origin-Resource-Policy: same-origin` (the previous value)
 * makes Chromium block it (ERR_BLOCKED_BY_RESPONSE.NotSameOrigin), which showed every peer
 * image as broken. The route is session/token gated and returns only sniffed raster bytes, so
 * `cross-origin` exposes nothing a caller without the credential could read.
 */
export const PEER_ATTACHMENT_RESPONSE_HEADERS = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "cross-origin",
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
    // Every link here serves the owner's own window, so the remote sees a human (BOTN-D09).
    Effect.tryPromise(() => openPeerBridgeSocket(url, secret, WS_PEER_ACTOR_HUMAN)),
    (socket) => Effect.sync(() => socket.terminate()),
  ).pipe(
    Effect.catch((failure) => {
      const status = failure.cause instanceof PeerBridgeRefused ? failure.cause.status : 0;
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
          sessionCookieName: (yield* SessionCredentialService).cookieName,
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

      // Installed mobile hubs forward WebSocket upgrades only under /ws.
      const addPeerSocketRoute = <E, R>(
        path: typeof PEER_BRIDGE_WS_PATH | typeof PEER_BRIDGE_NEGOTIATE_PATH,
        handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
      ) =>
        Effect.andThen(
          router.add("GET", path, handler),
          router.add("GET", `${WS_FEATURE_PATH}${path}`, handler),
        );

      yield* addPeerSocketRoute(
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
      yield* addPeerSocketRoute(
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
      // Both image reads share one path: admit the peer, open a fresh link, check its
      // identity, ask once, and serve only the checked raster bytes.
      const servePeerImage = (request: { readonly tag: string; readonly payload: unknown }) =>
        Effect.gen(function* () {
          const admission = yield* admitPeer;
          if (admission._tag === "Refused") return admission.response;
          const { authenticated, peerId, secret, url } = admission;
          // The viewer's download fetches this URL (a CORS request from `synara://app`), like
          // the negotiation route's answer.
          const corsOrigin = normalizeCorsOrigin(
            (yield* HttpServerRequest.HttpServerRequest).headers.origin,
          );
          const corsHeaders =
            corsOrigin &&
            isTrustedAppOrigin({ origin: corsOrigin, requestOrigin: url.origin, config })
              ? { "Access-Control-Allow-Origin": corsOrigin, Vary: "Origin" }
              : {};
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
                      tag: request.tag,
                      payload: request.payload,
                    },
                    ATTACHMENT_READ_TIMEOUT_MS,
                  ),
                ),
              );
              return image
                ? HttpServerResponse.uint8Array(image.bytes, {
                    status: 200,
                    contentType: image.mimeType,
                    headers: { ...PEER_ATTACHMENT_RESPONSE_HEADERS, ...corsHeaders },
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
        }).pipe(Effect.catch(sessionFailureResponse));
      yield* router.add(
        "GET",
        PEER_BRIDGE_ATTACHMENT_PATH,
        Effect.gen(function* () {
          const attachmentId = peerAttachmentIdParam(yield* HttpRouter.params);
          if (!attachmentId) return HttpServerResponse.text("Not Found", { status: 404 });
          return yield* servePeerImage({
            tag: WS_METHODS.serverReadAttachment,
            payload: { attachmentId },
          });
        }).pipe(Effect.catch(sessionFailureResponse)),
      );
      // An image file of the peer (markdown image or file link of one of its threads).
      yield* router.add(
        "GET",
        PEER_BRIDGE_FILE_IMAGE_PATH,
        Effect.gen(function* () {
          const payload = peerFileImageQuery((yield* HttpServerRequest.HttpServerRequest).url);
          if (!payload) return HttpServerResponse.text("Not Found", { status: 404 });
          return yield* servePeerImage({ tag: WS_METHODS.serverReadFileImage, payload });
        }).pipe(Effect.catch(sessionFailureResponse)),
      );
    }),
  );

export const peerBridgeRouteLayer = makePeerBridgeRouteLayer();
