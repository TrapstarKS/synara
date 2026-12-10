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
  WS_PEER_ACTOR_HEADER,
  type WsPeerActor,
} from "@synara/contracts";
import { desktopFlavorFromBundleId } from "@synara/shared/betaFeatures";
import {
  SYNARA_DESKTOP_BUNDLE_ID_ENV,
  synaraMobileCompanionLocation,
} from "@synara/shared/desktopIdentity";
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
