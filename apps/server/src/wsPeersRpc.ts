// FILE: wsPeersRpc.ts
// Purpose: The owner-only peers registry RPCs, brokered through the mobile
// companion's local admin socket.
// Layer: server RPC handlers
//
// The server is the only process that talks to the companion admin socket;
// the renderer never does. Every handler runs behind `requireOwnerRole`, and
// responses carry display fields only: the companion keeps peer credentials.

import * as Crypto from "node:crypto";
import * as FS from "node:fs/promises";
import * as Http from "node:http";
import * as OS from "node:os";
import * as Path from "node:path";

import {
  ACCOUNT_NAME_MAX_LENGTH,
  EnvironmentId,
  PeerPairingRequest,
  PeerMaintenanceAccess,
  PeerSummary,
  type PeersAddInput,
  type PeersDecideRequestInput,
  type PeersListRequestsResult,
  type PeersListResult,
  type PeersMaintenanceListResult,
  type PeersRemoveInput,
  type PeersRenameInput,
  type PeersRenewInput,
  type PeersRenewResult,
  type PeersCreatePairingLinkResult,
  type PeersSetMaintenanceGrantInput,
  type PeersSetAgentsAllowedInput,
  type PeersSetHubBridgeInput,
  type PeersStreamEvent,
  type PeersSubscribeInput,
  WS_METHODS,
  WsRpcError,
} from "@synara/contracts";
import { Effect, Queue, Schema, Stream } from "effect";

import { requireOwnerRole } from "./wsOwnerOnly";

const ADMIN_TIMEOUT_MS = 15_000;
const ADMIN_RESPONSE_LIMIT_BYTES = 65_536;

/** Mirrors the desktop's MOBILE_COMPANION_DIRECTORY so each flavor reaches only its own companion. */
export function companionDirectory(
  flavor: string,
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = OS.homedir(),
): string {
  return flavor === "beta" || flavor === "remote"
    ? Path.join(baseDir, "mobile")
    : Path.resolve(env.SYNARA_MOBILE_HOME || Path.join(home, ".synara-mobile"));
}

// Same address as extensions/mobile-remote/lib/admin.mjs `adminAddress`.
function adminAddress(directory: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return Path.join(directory, "admin.sock");
  const identity = Crypto.createHash("sha256")
    .update(Path.win32.resolve(directory).toLowerCase())
    .digest("hex")
    .slice(0, 32);
  return `\\\\.\\pipe\\synara-mobile-${identity}`;
}

class CompanionUnavailable extends Error {
  constructor() {
    super("The mobile companion is not running on this computer.");
  }
}

interface AdminResponse {
  readonly status: number;
  readonly data: Record<string, unknown>;
}

export interface CompanionAdmin {
  readonly request: (
    method: "GET" | "POST",
    path: string,
    payload?: unknown,
  ) => Promise<AdminResponse>;
}

export function makeCompanionAdmin(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): CompanionAdmin {
  return {
    request: async (method, path, payload) => {
      // Windows named pipes also require the credential held in the private store.
      let adminToken: string | undefined;
      if (platform === "win32") {
        try {
          const state = JSON.parse(
            await FS.readFile(Path.join(directory, "state.json"), "utf8"),
          ) as { adminToken?: unknown };
          if (typeof state.adminToken === "string") adminToken = state.adminToken;
        } catch {
          throw new CompanionUnavailable();
        }
        if (!adminToken) throw new CompanionUnavailable();
      }
      return new Promise<AdminResponse>((resolve, reject) => {
        let connected = false;
        const request = Http.request(
          {
            socketPath: adminAddress(directory, platform),
            path,
            method,
            headers: {
              "Content-Type": "application/json",
              ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
            },
          },
          (response) => {
            let raw = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              raw += chunk;
              if (Buffer.byteLength(raw) > ADMIN_RESPONSE_LIMIT_BYTES)
                response.destroy(new Error("The mobile companion response exceeds its limit."));
            });
            response.on("error", reject);
            response.on("end", () => {
              try {
                const data: unknown = JSON.parse(raw);
                if (!data || typeof data !== "object") throw new Error();
                resolve({
                  status: response.statusCode ?? 0,
                  data: data as Record<string, unknown>,
                });
              } catch {
                reject(new Error("The mobile companion returned an invalid response."));
              }
            });
          },
        );
        request.on("socket", (socket) => socket.on("connect", () => (connected = true)));
        // A missing or closed socket means no companion, not a failed command.
        request.on("error", (error) => reject(connected ? error : new CompanionUnavailable()));
        request.setTimeout(ADMIN_TIMEOUT_MS, () =>
          request.destroy(new Error("The mobile companion did not answer in time.")),
        );
        request.end(payload === undefined ? undefined : JSON.stringify(payload));
      });
    },
  };
}

/**
 * Live maintenance grant check for bridge session `peerId` (UPD-04/UPD-05).
 * Fails closed: no companion, an error or any answer but `granted: true` is no grant.
 */
export function companionMaintenanceGrants(admin: CompanionAdmin) {
  return (peerId: string): Effect.Effect<boolean> =>
    Effect.promise(() =>
      admin.request("GET", `/maintenance-grant?id=${encodeURIComponent(peerId)}`).then(
        (response) => response.status === 200 && response.data.granted === true,
        () => false,
      ),
    );
}

const isPeerSummary = Schema.is(PeerSummary);
const isPeerPairingRequest = Schema.is(PeerPairingRequest);
const isPeerMaintenanceAccess = Schema.is(PeerMaintenanceAccess);
const isEnvironmentId = Schema.is(EnvironmentId);

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;

/** Companion output is untrusted: keep only well-formed display fields. */
export function toPeerSummary(raw: unknown): PeerSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const peer = raw as Record<string, unknown>;
  const candidate = {
    id: peer.id,
    name: text(peer.name, ACCOUNT_NAME_MAX_LENGTH) ?? text(peer.id, ACCOUNT_NAME_MAX_LENGTH),
    os: text(peer.os, 64),
    route: peer.route === "hub" ? "hub" : "tailnet",
    // Recorded by the peer bridge on first contact (DEV-32); dropped when malformed.
    environmentId: isEnvironmentId(peer.environmentId) ? peer.environmentId : null,
    state: peer.online === true ? "online" : "offline",
    agentsAllowed: peer.agentsAllowed === true,
    lastSeenAt:
      typeof peer.lastSeenAt === "number" && Number.isFinite(peer.lastSeenAt)
        ? new Date(peer.lastSeenAt).toISOString()
        : null,
    hubBridge: peer.hubBridge === true,
    ...(typeof peer.bridge === "boolean" ? { bridgeReady: peer.bridge } : {}),
  };
  return isPeerSummary(candidate) ? candidate : null;
}

const isoFromMs = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : null;

/**
 * A computer's live bridge session (`kind: peer`) from the companion's `/devices`, with its
 * "may update this machine" grant (UPD-05). Untrusted: malformed entries and grants drop.
 */
function toPeerMaintenanceAccess(raw: unknown, now: number): PeerMaintenanceAccess | null {
  if (!raw || typeof raw !== "object") return null;
  const device = raw as Record<string, unknown>;
  if (device.kind !== "peer") return null;
  if (typeof device.expiresAt === "number" && device.expiresAt <= now) return null;
  const rawGrant = device.maintenanceGrant as Record<string, unknown> | null | undefined;
  const grant =
    rawGrant && typeof rawGrant === "object"
      ? {
          grantedAt: isoFromMs(rawGrant.grantedAt),
          expiresAt: isoFromMs(rawGrant.expiresAt),
          grantedBy: rawGrant.grantedBy,
        }
      : null;
  const candidate = {
    sessionId: device.id,
    name: text(device.name, ACCOUNT_NAME_MAX_LENGTH) ?? text(device.id, ACCOUNT_NAME_MAX_LENGTH),
    grant,
  };
  if (isPeerMaintenanceAccess(candidate)) return candidate;
  // A malformed grant reads as none; the computer itself stays listed.
  const withoutGrant = { ...candidate, grant: null };
  return isPeerMaintenanceAccess(withoutGrant) ? withoutGrant : null;
}

function expectOk(response: AdminResponse): Record<string, unknown> {
  if (response.status === 200) return response.data;
  const message = response.data.error;
  throw new Error(
    typeof message === "string" && message
      ? message.slice(0, 300)
      : `The mobile companion refused the command (${response.status}).`,
  );
}

const isoTime = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : null;

/** Companion output is untrusted: keep only well-formed display fields, never the full origin. */
function toPeerPairingRequest(raw: unknown): PeerPairingRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const request = raw as Record<string, unknown>;
  let host: string | null = null;
  try {
    host = typeof request.origin === "string" ? new URL(request.origin).host || null : null;
  } catch {
    host = null;
  }
  const candidate = {
    id: request.id,
    name: text(request.name, ACCOUNT_NAME_MAX_LENGTH) ?? host,
    host,
    requestedAt: isoTime(request.requestedAt),
    expiresAt: isoTime(request.expiresAt),
    accepted: request.accepted === true,
  };
  return isPeerPairingRequest(candidate) ? candidate : null;
}

async function listPeers(admin: CompanionAdmin): Promise<PeersListResult> {
  const data = await expectOk(await admin.request("GET", "/peers"));
  return {
    peers: (Array.isArray(data.peers) ? data.peers : []).flatMap((peer) => {
      const summary = toPeerSummary(peer);
      return summary ? [summary] : [];
    }),
    hubBridgeAvailable: data.hubBridgeAvailable === true,
  };
}

async function readPeersList(admin: CompanionAdmin): Promise<PeersListResult> {
  try {
    return await listPeers(admin);
  } catch (error) {
    if (error instanceof CompanionUnavailable)
      return { peers: [], unavailableReason: "companion-unavailable" };
    throw error;
  }
}

const PEER_STATE_POLL_MS = 3_000;

export interface PeerStateFeed {
  /** Delivers the current state (or `resumed` for a current cursor), then every change. */
  readonly subscribe: (
    cursor: string | undefined,
    listener: (event: PeersStreamEvent) => void,
  ) => () => void;
}

/**
 * One shared watcher for every `peers.subscribe` stream. It runs only while
 * someone listens and publishes a snapshot with a fresh cursor on change.
 */
export function makePeerStateFeed(
  admin: CompanionAdmin,
  intervalMs: number = PEER_STATE_POLL_MS,
): PeerStateFeed {
  // A per-process epoch keeps a cursor from a previous server run from matching.
  const epoch = Crypto.randomUUID();
  let sequence = 0;
  let latest: { readonly key: string; readonly event: PeersStreamEvent } | null = null;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<(event: PeersStreamEvent) => void>();

  const publish = (event: PeersStreamEvent) => {
    for (const listener of listeners) listener(event);
  };
  // ponytail: polls the local admin socket because the companion does not push
  // peer state yet; switch the source to the DEV-30 state events when they land.
  const refresh = () =>
    (inFlight ??= readPeersList(admin)
      .then((result) => {
        const key = JSON.stringify(result);
        if (key === latest?.key) return;
        latest = { key, event: { type: "snapshot", cursor: `${epoch}:${++sequence}`, ...result } };
        publish(latest.event);
      })
      // A malformed companion answer keeps the last known state.
      .catch(() => undefined)
      .finally(() => {
        inFlight = null;
      }));

  return {
    subscribe: (cursor, listener) => {
      listeners.add(listener);
      if (latest)
        listener(cursor === latest.event.cursor ? { type: "resumed", cursor } : latest.event);
      if (!timer) {
        timer = setInterval(() => void refresh(), intervalMs);
        timer.unref?.();
        // The cached state may be old after an idle stretch.
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || !timer) return;
        clearInterval(timer);
        timer = undefined;
      };
    },
  };
}

const toPeersWsRpcError = (cause: unknown, fallbackMessage: string) =>
  cause instanceof WsRpcError
    ? cause
    : new WsRpcError({
        message: cause instanceof Error && cause.message ? cause.message : fallbackMessage,
        ...(cause instanceof CompanionUnavailable ? { code: "companion-unavailable" } : {}),
      });

const ownerPeersRpc = <A>(run: () => Promise<A>, fallbackMessage: string) =>
  requireOwnerRole.pipe(
    Effect.flatMap(() =>
      Effect.tryPromise({
        try: run,
        catch: (cause) => toPeersWsRpcError(cause, fallbackMessage),
      }),
    ),
  );

export function makePeersRpcHandlers({
  admin,
  feed = makePeerStateFeed(admin),
}: {
  readonly admin: CompanionAdmin;
  readonly feed?: PeerStateFeed;
}) {
  return {
    [WS_METHODS.peersList]: () =>
      ownerPeersRpc(() => readPeersList(admin), "Failed to list computers"),
    [WS_METHODS.subscribePeers]: (input: PeersSubscribeInput) =>
      Stream.unwrap(
        Effect.as(
          requireOwnerRole,
          Stream.callback<PeersStreamEvent>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() =>
                feed.subscribe(input.cursor, (event) => {
                  Queue.offerUnsafe(queue, event);
                }),
              ),
              (unsubscribe) => Effect.sync(unsubscribe),
            ),
          ),
        ),
      ),
    [WS_METHODS.peersAdd]: (input: PeersAddInput) =>
      ownerPeersRpc(async (): Promise<PeerSummary> => {
        // The companion needs the peer's origin, which only the link carries.
        if (!("link" in input))
          throw new Error("Paste the computer's full pairing link, not only its code.");
        let host: string;
        try {
          host = new URL(input.link).hostname;
        } catch {
          throw new Error("Use the computer's https://…/mobile#pair=… link.");
        }
        const added = await expectOk(
          await admin.request("POST", "/peers", {
            link: input.link,
            name: input.name ?? host.split(".")[0] ?? host,
          }),
        );
        const peer = (await listPeers(admin)).peers.find((entry) => entry.id === added.id);
        if (!peer) throw new Error("The computer did not finish pairing.");
        return peer;
      }, "Failed to add the computer"),
    [WS_METHODS.peersRemove]: (input: PeersRemoveInput) =>
      ownerPeersRpc(async (): Promise<void> => {
        // The companion revokes the remote sessions first and tombstones the peer.
        await expectOk(await admin.request("POST", "/peers/remove", { id: input.peerId }));
      }, "Failed to remove the computer"),
    [WS_METHODS.peersRename]: (input: PeersRenameInput) =>
      ownerPeersRpc(async (): Promise<PeerSummary> => {
        // The name is a local label only: the companion keeps identity on the id.
        await expectOk(
          await admin.request("POST", "/peers/rename", { id: input.peerId, name: input.name }),
        );
        const peer = (await listPeers(admin)).peers.find((entry) => entry.id === input.peerId);
        if (!peer) throw new Error("The computer is no longer paired.");
        return peer;
      }, "Failed to rename the computer"),
    [WS_METHODS.peersListRequests]: () =>
      ownerPeersRpc(async (): Promise<PeersListRequestsResult> => {
        try {
          const data = expectOk(await admin.request("GET", "/peer-requests"));
          return {
            requests: (Array.isArray(data.requests) ? data.requests : []).flatMap((entry) => {
              const request = toPeerPairingRequest(entry);
              return request ? [request] : [];
            }),
          };
        } catch (error) {
          if (error instanceof CompanionUnavailable)
            return { requests: [], unavailableReason: "companion-unavailable" };
          throw error;
        }
      }, "Failed to list pairing requests"),
    [WS_METHODS.peersAcceptRequest]: (input: PeersDecideRequestInput) =>
      ownerPeersRpc(async (): Promise<void> => {
        // The computer collects its credentials on its next verified request.
        expectOk(await admin.request("POST", "/peer-requests/accept", { id: input.requestId }));
      }, "Failed to accept the pairing request"),
    [WS_METHODS.peersDeclineRequest]: (input: PeersDecideRequestInput) =>
      ownerPeersRpc(async (): Promise<void> => {
        // The companion drops the request and tombstones the computer.
        expectOk(await admin.request("POST", "/peer-requests/decline", { id: input.requestId }));
      }, "Failed to decline the pairing request"),
    [WS_METHODS.peersMaintenanceList]: () =>
      ownerPeersRpc(async (): Promise<PeersMaintenanceListResult> => {
        let data: Record<string, unknown>;
        try {
          data = expectOk(await admin.request("GET", "/devices"));
        } catch (error) {
          if (error instanceof CompanionUnavailable)
            return { computers: [], unavailableReason: "companion-unavailable" };
          throw error;
        }
        const now = Date.now();
        return {
          computers: (Array.isArray(data.devices) ? data.devices : []).flatMap((device) => {
            const access = toPeerMaintenanceAccess(device, now);
            return access ? [access] : [];
          }),
        };
      }, "Failed to list computers"),
    // Granted on this computer (the target) by its owner, never through the peer scope.
    [WS_METHODS.peersSetMaintenanceGrant]: (input: PeersSetMaintenanceGrantInput) =>
      ownerPeersRpc(async (): Promise<void> => {
        await expectOk(
          await admin.request(
            "POST",
            input.granted ? "/maintenance-grant/grant" : "/maintenance-grant/revoke",
            input.granted ? { id: input.sessionId, grantedBy: "local" } : { id: input.sessionId },
          ),
        );
      }, "Failed to change the update permission"),
    [WS_METHODS.peersSetAgentsAllowed]: (input: PeersSetAgentsAllowedInput) =>
      ownerPeersRpc(async (): Promise<void> => {
        // Stored on the companion's peer record, so removing the computer drops it too.
        await expectOk(
          await admin.request("POST", "/peers/agents", {
            id: input.peerId,
            allowed: input.allowed,
          }),
        );
      }, "Failed to change the computer's agent permission"),
    [WS_METHODS.peersSetHubBridge]: (input: PeersSetHubBridgeInput) =>
      ownerPeersRpc(async (): Promise<void> => {
        // The companion derives both origins itself; the renderer only says on or off.
        await expectOk(
          await admin.request("POST", "/peers/hub-bridge", {
            id: input.peerId,
            enabled: input.enabled,
          }),
        );
      }, "Failed to change the hub fallback"),
    // "Pair again" for an expired computer or one without a bridge credential: the companion
    // asks it over the tailnet and that computer's owner accepts the request there. A 409 means
    // it cannot be reached that way, so the owner pairs it with a new code instead.
    [WS_METHODS.peersRenew]: (input: PeersRenewInput) =>
      ownerPeersRpc(async (): Promise<PeersRenewResult> => {
        const response = await admin.request("POST", "/peers/renew", { id: input.peerId });
        if (response.status === 202 || response.status === 200) return { result: "requested" };
        if (response.status === 409) return { result: "needs-code" };
        // Anything else throws with the companion's own reason (404: no longer paired).
        expectOk(response);
        throw new Error("The mobile companion refused the command.");
      }, "Failed to ask the computer to pair again"),
    // This computer's own pairing link, so the owner never needs the companion CLI to pair.
    [WS_METHODS.peersCreatePairingLink]: () =>
      ownerPeersRpc(async (): Promise<PeersCreatePairingLinkResult> => {
        const data = expectOk(await admin.request("POST", "/pair", {}));
        // `peerUrl` (tailnet address) is absent on companions that predate it.
        const link = toPairingLink(data.peerUrl) ?? toPairingLink(data.url);
        if (!link) throw new Error("The mobile companion returned an invalid pairing link.");
        const minutes =
          typeof data.expiresInMinutes === "number" &&
          data.expiresInMinutes > 0 &&
          data.expiresInMinutes <= 60
            ? data.expiresInMinutes
            : 15;
        return { link, expiresAt: new Date(Date.now() + minutes * 60_000).toISOString() };
      }, "Failed to create a pairing link"),
  };
}

/** Accepts only `https://host/mobile#pair=<43-char code>`, the companion's own link shape. */
function toPairingLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.pathname !== "/mobile" ||
    !/^#pair=[A-Za-z0-9_-]{43}$/.test(url.hash)
  )
    return null;
  return url.href;
}
