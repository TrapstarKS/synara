// Purpose: Collects the fleet update inventory (UPD-23): this app, each paired peer over the
//          per-environment relay (DEV-41), and the hub's hosts that run no Synara (D-112).
// Layer: Web logic. Every value read from another machine is untrusted data: it only feeds
// `planFleetUpdate`, which can narrow the plan, never widen it. Nothing here starts an update.
import {
  MaintenanceInventory,
  WS_METHODS,
  type EnvironmentId,
  type RemoteComputerDirectory,
} from "@synara/contracts";
import { Schema } from "effect";

import {
  readRemoteComputerDirectory,
  fetchRemoteComputers,
  isRemoteComputerPage,
} from "../hosts/remoteComputers";
import {
  LOCAL_ENVIRONMENT_API,
  getSharedPeerEnvironmentApi,
  type EnvironmentApi,
} from "../peers/environmentApi";
import { useEnvironmentRegistry, type PeerEnvironment } from "../peers/environmentRegistry";
import type { FleetMachine } from "./plan";

/** Short on purpose: one slow machine must not hold the dialog (it stays "checking more"). */
export const FLEET_SOURCE_TIMEOUT_MS = 8_000;

// The target's refusal for a peer without a live maintenance grant
// (PEER_METHOD_DENIED in apps/server/src/wsRequestAdmission.ts, which web cannot import).
const PEER_METHOD_DENIED_TEXT = "not available to paired computers";

type RequestApi = Pick<EnvironmentApi, "request">;

export interface FleetPeerApi extends RequestApi {
  /** Holds the relay transport open for the call; the returned function releases it. */
  retain?: () => () => void;
}

export interface FleetSourceDeps {
  readonly local: { readonly id: string; readonly label: string; readonly api: RequestApi };
  readonly peers: readonly PeerEnvironment[];
  readonly peerApi: (environmentId: EnvironmentId) => FleetPeerApi;
  /** The companion's `/mobile/api/status` directory; null when there is none. */
  readonly readHubDirectory?: (signal: AbortSignal) => Promise<RemoteComputerDirectory | null>;
  readonly timeoutMs?: number;
}

export interface FleetSourcesSnapshot {
  readonly local: FleetMachine;
  /** Peers and hub-only hosts read so far, in a stable order (peers, then hub-only). */
  readonly machines: readonly FleetMachine[];
  /** Ids still being read; non-empty means the dialog shows "checking more". */
  readonly pending: readonly string[];
}

const isMaintenanceInventory = Schema.is(MaintenanceInventory);

class FleetSourceTimeout extends Error {}

function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outer: AbortSignal | undefined,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  outer?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new FleetSourceTimeout("Timed out"));
    }, timeoutMs);
  });
  return Promise.race([run(controller.signal), timeout]).finally(() => {
    clearTimeout(timer);
    outer?.removeEventListener("abort", abort);
  });
}

function isPermissionDenied(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? error.code : undefined;
  if (typeof code === "string" && code.startsWith("maintenance_")) return true;
  const message = "message" in error ? error.message : undefined;
  return typeof message === "string" && message.includes(PEER_METHOD_DENIED_TEXT);
}

async function readInventory(
  api: RequestApi,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<MaintenanceInventory> {
  const value = await withTimeout(
    (inner) =>
      api.request(WS_METHODS.serverGetMaintenanceInventory, {}, { timeoutMs, signal: inner }),
    timeoutMs,
    signal,
  );
  if (!isMaintenanceInventory(value)) throw new Error("Invalid maintenance inventory");
  return value;
}

async function readLocal(
  deps: FleetSourceDeps,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<FleetMachine> {
  const base = { id: deps.local.id, label: deps.local.label };
  // This app always holds maintenance over itself: refresh provider versions first, best effort.
  // Peers deny `server.refreshProviders` (peerSessionPolicy), so they report their cached versions.
  await withTimeout(
    (inner) =>
      deps.local.api.request(WS_METHODS.serverRefreshProviders, {}, { timeoutMs, signal: inner }),
    timeoutMs,
    signal,
  ).catch(() => undefined);
  try {
    return {
      ...base,
      reachability: "online",
      inventory: await readInventory(deps.local.api, timeoutMs, signal),
    };
  } catch {
    return { ...base, reachability: "offline" };
  }
}

async function readPeer(
  deps: FleetSourceDeps,
  peer: PeerEnvironment,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<FleetMachine> {
  const base = { id: peer.ref.environmentId, label: peer.name };
  // The companion already knows it is unreachable: do not open a relay socket for nothing.
  if (peer.state !== "online") return { ...base, reachability: "offline" };
  const api = deps.peerApi(peer.ref.environmentId);
  const release = api.retain?.();
  try {
    return {
      ...base,
      reachability: "online",
      inventory: await readInventory(api, timeoutMs, signal),
    };
  } catch (error) {
    return { ...base, reachability: isPermissionDenied(error) ? "no-permission" : "offline" };
  } finally {
    release?.();
  }
}

function normalizedName(name: string): string {
  return name.trim().toLowerCase();
}

/** Hub hosts that are neither this app nor a registered peer run no Synara: listed as skipped. */
export function hubOnlyMachines(
  directory: RemoteComputerDirectory,
  peers: readonly PeerEnvironment[],
): FleetMachine[] {
  const peerIds = new Set(peers.map((peer) => peer.peerId));
  const peerNames = new Set(peers.map((peer) => normalizedName(peer.name)));
  const localId = directory.host ?? "local";
  return directory.hosts
    .filter(
      (host) =>
        host.id !== localId &&
        host.id !== "local" &&
        !peerIds.has(host.id) &&
        !peerNames.has(normalizedName(host.name)),
    )
    .map((host) => ({ id: `hub:${host.id}`, label: host.name, reachability: "hub-only" }));
}

/**
 * Reads every source in parallel. `onUpdate` fires once at the start (everything pending)
 * and again as each source settles; the promise resolves with the final snapshot.
 * Errors never reject: each one becomes `offline` or `no-permission` on its own row.
 */
export async function collectFleetSources(
  deps: FleetSourceDeps,
  options: {
    readonly signal?: AbortSignal;
    readonly onUpdate?: (snapshot: FleetSourcesSnapshot) => void;
  } = {},
): Promise<FleetSourcesSnapshot> {
  const timeoutMs = deps.timeoutMs ?? FLEET_SOURCE_TIMEOUT_MS;
  const { signal } = options;
  const hubKey = "hub:directory";

  let local: FleetMachine = { id: deps.local.id, label: deps.local.label, reachability: "offline" };
  const peers = new Map<string, FleetMachine>();
  let hubOnly: FleetMachine[] = [];
  const pending = new Set<string>([
    deps.local.id,
    ...deps.peers.map((peer) => peer.ref.environmentId),
    ...(deps.readHubDirectory ? [hubKey] : []),
  ]);

  const snapshot = (): FleetSourcesSnapshot => ({
    local,
    machines: [
      ...deps.peers.flatMap((peer) => {
        const machine = peers.get(peer.ref.environmentId);
        return machine ? [machine] : [];
      }),
      ...hubOnly,
    ],
    pending: [...pending],
  });
  const settle = (id: string) => {
    pending.delete(id);
    if (!signal?.aborted) options.onUpdate?.(snapshot());
  };
  options.onUpdate?.(snapshot());

  const readHubDirectory = deps.readHubDirectory;
  await Promise.all([
    readLocal(deps, timeoutMs, signal).then((machine) => {
      local = machine;
      settle(deps.local.id);
    }),
    ...deps.peers.map((peer) =>
      readPeer(deps, peer, timeoutMs, signal).then((machine) => {
        peers.set(peer.ref.environmentId, machine);
        settle(peer.ref.environmentId);
      }),
    ),
    ...(readHubDirectory
      ? [
          withTimeout(readHubDirectory, timeoutMs, signal)
            .then((directory) => {
              hubOnly = directory ? hubOnlyMachines(directory, deps.peers) : [];
            })
            // Without the directory the hub-only hosts are unknown, never guessed.
            .catch(() => undefined)
            .then(() => settle(hubKey)),
        ]
      : []),
  ]);
  return snapshot();
}

/** The companion directory the computer picker already reads; null outside a desktop or proxy. */
export async function readDefaultHubDirectory(
  signal: AbortSignal,
): Promise<RemoteComputerDirectory | null> {
  if (isRemoteComputerPage()) return fetchRemoteComputers(signal);
  const getRemoteComputers = window.desktopBridge?.getRemoteComputers;
  if (!getRemoteComputers) return null;
  return readRemoteComputerDirectory(await getRemoteComputers());
}

/** Wires the sources to this window: the registry (DEV-38) and the per-environment API (DEV-41). */
export function defaultFleetSourceDeps(localLabel: string): FleetSourceDeps {
  const registry = useEnvironmentRegistry.getState();
  return {
    local: {
      id: registry.local?.environmentId ?? "local",
      label: localLabel,
      api: LOCAL_ENVIRONMENT_API,
    },
    peers: registry.peers,
    peerApi: getSharedPeerEnvironmentApi,
    readHubDirectory: readDefaultHubDirectory,
  };
}
