// FILE: peerBridgeClient.ts
// Purpose: The backend's client side of this desktop's companion bridge
//          (`/mobile/bridge/<peerId>/ws`): peer lookup, the per-launch secret and
//          the socket. Shared by the renderer relay (peerBridgeRoute, DEV-31) and
//          agent tools run on a paired computer (DEV-74).
// Layer: server transport
//
// Only the bridge secret and the attested actor (BOTN-D09) leave this process; the
// companion holds the peer credential, so no peer or local credential crosses here.
// The actor is fixed by the caller's code path, never read from a client frame: the
// owner's renderer relay is `human`, an agent tool run on a paired computer `agent`.

import * as FS from "node:fs/promises";

import {
  type ExecutionEnvironmentDescriptor,
  WS_BOOTSTRAP_METHOD,
  WS_COMPATIBILITY_QUERY,
  WS_PEER_ACTOR_HEADER,
  type WsBootstrapNegotiateInput,
  WsBootstrapNegotiateResult,
  WsCompatibilityError,
  type WsPeerActor,
} from "@synara/contracts";
import { desktopFlavorFromBundleId } from "@synara/shared/betaFeatures";
import {
  SYNARA_DESKTOP_BUNDLE_ID_ENV,
  synaraMobileCompanionLocation,
} from "@synara/shared/desktopIdentity";
import { Option, Schema } from "effect";
import { WebSocket } from "ws";

import { serverEnvironmentChannel } from "./environment/Layers/ServerEnvironment";
import {
  type CompanionAdmin,
  companionDirectory,
  makeCompanionAdmin,
  toPeerSummary,
} from "./wsPeersRpc";

export const MOBILE_BRIDGE_SECRET_FILE_ENV = "SYNARA_MOBILE_BRIDGE_SECRET_FILE";
export const MOBILE_BRIDGE_SECRET_HEADER = "x-synara-bridge-secret";
/** The companion bridge's frame ceiling; also the per-direction buffer limit. */
export const PEER_BRIDGE_MAX_PAYLOAD = 16 * 1024 * 1024;

export const environmentIdPattern = /^[\w.:-]{1,256}$/;
const BRIDGE_HANDSHAKE_TIMEOUT_MS = 10_000;

/** What the companion answered when asked to record or compare a computer's identity. */
export type PeerIdentityResult = "recorded" | "match" | "mismatch";

/** What opening the companion link needs: peer lookup, the secret and the URL. */
export interface PeerBridgeConnector {
  /** The companion's id for the computer the renderer named, or `null` when none matches. */
  readonly resolvePeerId: (environmentId: string) => Promise<string | null>;
  /** This launch's bridge secret, or `null` while it is absent or unreadable. */
  readonly readSecret: () => Promise<string | null>;
  /** The loopback `/mobile/bridge/<peerId>/ws` URL of this flavor's companion. */
  readonly bridgeUrl: (peerId: string) => string;
}

export interface PeerBridgeTarget extends PeerBridgeConnector {
  /** This install's descriptor channel; a remote reporting another one is refused (DEV-32). */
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

/** What the backend reads of one companion peer record. */
export interface CompanionPeerRecord {
  readonly id: string;
  /** The "agents may work here" permission (DEV-75); only a literal `true` counts. */
  readonly agentsAllowed: boolean;
}

/**
 * Matches the companion's recorded `environmentId` first (DEV-32 records it on first
 * contact); until then a peer is addressed by its companion id. Companion output is
 * untrusted, so only string ids of the bridge route's shape are accepted.
 */
export async function findCompanionPeer(
  admin: CompanionAdmin,
  environmentId: string,
): Promise<CompanionPeerRecord | null> {
  const response = await admin.request("GET", "/peers");
  if (response.status !== 200 || !Array.isArray(response.data.peers)) return null;
  const peers = response.data.peers.flatMap((raw: unknown) => {
    if (!raw || typeof raw !== "object") return [];
    const peer = raw as Record<string, unknown>;
    return typeof peer.id === "string" && environmentIdPattern.test(peer.id)
      ? [{ id: peer.id, environmentId: peer.environmentId, agentsAllowed: peer.agentsAllowed }]
      : [];
  });
  const match =
    peers.find((peer) => peer.environmentId === environmentId) ??
    peers.find((peer) => peer.id === environmentId);
  return match ? { id: match.id, agentsAllowed: match.agentsAllowed === true } : null;
}

/** One paired computer as an agent sees it: display fields only, never a credential. */
export interface CompanionPeerListing {
  /** The companion's id for the computer; what the bridge route is addressed by. */
  readonly id: string;
  readonly name: string;
  /** Recorded on first contact (DEV-32); null until then. */
  readonly environmentId: string | null;
  readonly online: boolean;
  readonly agentsAllowed: boolean;
  readonly os: string | null;
  readonly route: "tailnet" | "hub";
  readonly lastSeenAt: string | null;
}

/**
 * Every paired computer the companion knows, reduced to well-formed display fields. Companion
 * output is untrusted: a malformed record drops instead of failing the whole list.
 */
export async function listCompanionPeers(admin: CompanionAdmin): Promise<CompanionPeerListing[]> {
  const response = await admin.request("GET", "/peers");
  if (response.status !== 200 || !Array.isArray(response.data.peers)) return [];
  return response.data.peers.flatMap((raw: unknown) => {
    const summary = toPeerSummary(raw);
    if (!summary || !environmentIdPattern.test(summary.id)) return [];
    return [
      {
        id: summary.id,
        name: summary.name,
        environmentId: summary.environmentId,
        online: summary.state === "online",
        agentsAllowed: summary.agentsAllowed === true,
        os: summary.os,
        route: summary.route,
        lastSeenAt: summary.lastSeenAt,
      },
    ];
  });
}

export async function resolvePeerIdFromCompanion(
  admin: CompanionAdmin,
  environmentId: string,
): Promise<string | null> {
  return (await findCompanionPeer(admin, environmentId))?.id ?? null;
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

function companionFlavor(env: NodeJS.ProcessEnv) {
  const detected = desktopFlavorFromBundleId(env[SYNARA_DESKTOP_BUNDLE_ID_ENV]);
  return detected === "unknown" ? "production" : detected;
}

/** This flavor's companion admin socket; each flavor reaches only its own companion. */
export function makeDefaultCompanionAdmin(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): CompanionAdmin {
  return makeCompanionAdmin(companionDirectory(companionFlavor(env), baseDir, env));
}

export function makeDefaultPeerBridgeTarget(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): PeerBridgeTarget {
  const { port } = synaraMobileCompanionLocation({
    flavor: companionFlavor(env),
    stableOverrides: { home: env.SYNARA_MOBILE_HOME, port: env.SYNARA_MOBILE_PORT },
  });
  const admin = makeDefaultCompanionAdmin(baseDir, env);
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

export class PeerBridgeRefused extends Error {
  constructor(readonly status: number) {
    super(`The companion bridge refused the connection (${status}).`);
  }
}

/**
 * Opens the companion link: before the renderer is upgraded (so refusals stay HTTP),
 * and for agent tools run on a paired computer (DEV-74).
 */
export function openPeerBridgeSocket(
  url: string,
  secret: string,
  actor: WsPeerActor,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    // Built from scratch: no Origin (the companion refuses one) and nothing from the renderer.
    const target = new WebSocket(url, {
      headers: { [MOBILE_BRIDGE_SECRET_HEADER]: secret, [WS_PEER_ACTOR_HEADER]: actor },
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
      fail(new PeerBridgeRefused(response.statusCode ?? 502));
    });
    target.once("error", fail);
    target.once("open", () => {
      target.off("error", fail);
      resolve(target);
    });
  });
}

/** Far above any renderer request id, so the probe never collides with one. */
const IDENTITY_PROBE_REQUEST_ID = "9007199254740991";
const NEGOTIATE_TIMEOUT_MS = 10_000;

const decodeNegotiateResult = Schema.decodeUnknownOption(WsBootstrapNegotiateResult);
const decodeCompatibilityError = Schema.decodeUnknownOption(WsCompatibilityError);

/** An RPC exit as the remote encoded it; untrusted until decoded. */
type PeerLinkExit = Readonly<Record<string, unknown>>;

/**
 * Sends one RPC request over the opened link and waits for its exit. Remote output is
 * untrusted: a closed link or silence past the deadline is `null`. Listeners are removed
 * before the link is handed on, so no frame of the renderer's session is consumed here.
 */
export function requestOverPeerLink(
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
        if (message._tag !== "Exit" || String(message.requestId) !== requestId) continue;
        const exit = message.exit;
        finish(exit && typeof exit === "object" ? (exit as PeerLinkExit) : null);
        return;
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    target.on("message", onMessage);
    target.once("close", onClose);
    target.send(JSON.stringify({ _tag: "Request", id: requestId, tag, payload, headers: [] }));
  });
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
