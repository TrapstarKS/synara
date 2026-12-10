// Renderer-side registry of the computers this window can address: the local
// execution environment plus the companion's paired peers (from `peers.list`).
// The window's execution context stays frozen in `hosts/executionContext.ts`;
// this registry only adds peer refs next to it and never changes local keys.
import type {
  EnvironmentId,
  PeerRoute,
  PeersListResult,
  PeerState,
  PeerSummary,
} from "@synara/contracts";
import { create } from "zustand";
import { readExecutionContext } from "../hosts/executionContext";

/** Addresses one computer. Peer transports relay through `/peers/<environmentId>/ws`. */
export interface ComputerRef {
  readonly environmentId: EnvironmentId;
}

export interface PeerEnvironment {
  readonly ref: ComputerRef;
  readonly peerId: string;
  readonly name: string;
  readonly os: string | null;
  readonly route: PeerRoute;
  readonly state: PeerState;
  readonly lastSeenAt: string | null;
  /** `false` when the computer must be paired again before its chats can show; absent if unknown. */
  readonly bridgeReady?: boolean;
}

export interface EnvironmentRegistryState {
  readonly local: ComputerRef | null;
  readonly peers: readonly PeerEnvironment[];
  /**
   * Companion ids of online peers that have not reported their environment yet. They are
   * not addressable here until this computer's server first relays to them, which records
   * their environmentId (see `peerFirstContact.ts`).
   */
  readonly unboundPeerIds: readonly string[];
  readonly unavailableReason: PeersListResult["unavailableReason"] | null;
}

const INITIAL_STATE: EnvironmentRegistryState = {
  local: null,
  peers: [],
  unboundPeerIds: [],
  unavailableReason: null,
};

export const useEnvironmentRegistry = create<EnvironmentRegistryState>(() => INITIAL_STATE);

/**
 * Records the local environment once per window, like `initializeExecutionContext`.
 * Repeating the same id is a no-op; a different id needs a reset (window reload).
 */
export function registerLocalEnvironment(environmentId: EnvironmentId): void {
  const current = useEnvironmentRegistry.getState().local;
  if (current) {
    if (current.environmentId === environmentId) return;
    throw new Error("Local environment cannot change without reloading the window");
  }
  useEnvironmentRegistry.setState((state) => ({
    local: Object.freeze({ environmentId }),
    peers: state.peers.filter((peer) => peer.ref.environmentId !== environmentId),
  }));
}

/** Registers the local environment from the frozen execution context, when it exists. */
export function registerLocalEnvironmentFromExecutionContext(): ComputerRef | null {
  const environmentId = readExecutionContext()?.execution.environmentId;
  if (environmentId) registerLocalEnvironment(environmentId);
  return useEnvironmentRegistry.getState().local;
}

/**
 * The local environment id: the registered one, else the window's frozen execution context.
 * `null` before either exists.
 */
export function readLocalEnvironmentId(): EnvironmentId | null {
  return (
    useEnvironmentRegistry.getState().local?.environmentId ??
    readExecutionContext()?.execution.environmentId ??
    null
  );
}

function toPeerEnvironment(peer: PeerSummary): PeerEnvironment | null {
  // A peer that has not reported its environment cannot be addressed yet.
  if (!peer.environmentId) return null;
  return Object.freeze({
    ref: Object.freeze({ environmentId: peer.environmentId }),
    peerId: peer.id,
    name: peer.name,
    os: peer.os,
    route: peer.route,
    state: peer.state,
    lastSeenAt: peer.lastSeenAt,
    ...(peer.bridgeReady === undefined ? {} : { bridgeReady: peer.bridgeReady }),
  });
}

/** Replaces the peer list with the latest `peers.list` result. The local entry is untouched. */
export function applyPeersList(result: PeersListResult): void {
  useEnvironmentRegistry.setState((state) => {
    const localId = state.local?.environmentId;
    const seen = new Set<string>();
    const peers: PeerEnvironment[] = [];
    const unboundPeerIds: string[] = [];
    for (const summary of result.peers) {
      const peer = toPeerEnvironment(summary);
      if (!peer) {
        // A computer that must be paired again has no bridge to contact it through.
        if (
          summary.state === "online" &&
          summary.bridgeReady !== false &&
          !unboundPeerIds.includes(summary.id)
        ) {
          unboundPeerIds.push(summary.id);
        }
        continue;
      }
      const id = peer.ref.environmentId;
      if (id === localId || seen.has(id)) continue;
      seen.add(id);
      peers.push(peer);
    }
    return { peers, unboundPeerIds, unavailableReason: result.unavailableReason ?? null };
  });
}

/** Local first, then peers in list order. */
export function selectComputerRefs(state: EnvironmentRegistryState): ComputerRef[] {
  const peers = state.peers.map((peer) => peer.ref);
  return state.local ? [state.local, ...peers] : peers;
}

export function findPeerEnvironment(
  state: EnvironmentRegistryState,
  environmentId: EnvironmentId,
): PeerEnvironment | undefined {
  return state.peers.find((peer) => peer.ref.environmentId === environmentId);
}

export function isLocalEnvironment(
  state: EnvironmentRegistryState,
  environmentId: EnvironmentId,
): boolean {
  return state.local?.environmentId === environmentId;
}

/** Restores the initial state. For tests and window teardown. */
export function resetEnvironmentRegistry(): void {
  useEnvironmentRegistry.setState(useEnvironmentRegistry.getInitialState(), true);
}
