// Wires PeerSubscriptionManager to the window: cached peer shells are restored
// at boot (offline computers stay visible), the environment registry is
// loaded from `peers.list` at boot and refreshed periodically, shell streams
// follow its online peers, and `usePeerThreadSubscription` holds the
// open peer thread's stream for as long as the caller stays mounted.
import {
  WS_METHODS,
  type EnvironmentId,
  type PeersListResult,
  type ThreadId,
} from "@synara/contracts";
import { useEffect } from "react";
import { resolvePeerEnvironmentId, selectEnvironmentState, useStore } from "../../store";
import { LOCAL_ENVIRONMENT_API, getSharedPeerEnvironmentApi } from "./environmentApi";
import {
  applyPeersList,
  registerLocalEnvironmentFromExecutionContext,
  useEnvironmentRegistry,
  type EnvironmentRegistryState,
} from "./environmentRegistry";
import { PeerSubscriptionManager, type PeerSubscriptionStore } from "./peerSubscriptions";

export const appPeerSubscriptionStore: PeerSubscriptionStore = {
  syncShellSnapshot: (environmentId, snapshot) =>
    useStore.getState().syncEnvironmentShellSnapshot(environmentId, snapshot),
  applyShellEvent: (environmentId, event) =>
    useStore.getState().applyEnvironmentShellEvent(environmentId, event),
  syncThreadDetail: (environmentId, thread) =>
    useStore.getState().syncEnvironmentThreadDetail(environmentId, thread),
  applyThreadEvents: (environmentId, events) =>
    useStore.getState().applyEnvironmentOrchestrationEventsHotPath(environmentId, events),
  hasSyncedThreadDetail: (environmentId, threadId) =>
    selectEnvironmentState(useStore.getState(), environmentId).threadDetailSyncById?.[threadId] ===
    "synced",
  markThreadDetailFailed: (environmentId, threadId) =>
    useStore.getState().markEnvironmentThreadDetailSyncFailed({ environmentId, threadId }),
  clearThreadDetailFailure: (environmentId, threadId) =>
    useStore.getState().clearEnvironmentThreadDetailSyncFailure({ environmentId, threadId }),
};

let windowManager: PeerSubscriptionManager | null = null;

export function getPeerSubscriptionManager(): PeerSubscriptionManager {
  windowManager ??= new PeerSubscriptionManager({
    getApi: getSharedPeerEnvironmentApi,
    store: appPeerSubscriptionStore,
  });
  return windowManager;
}

/** Disposes the window's manager. For tests and window teardown. */
export function resetPeerSubscriptionManager(): void {
  windowManager?.dispose();
  windowManager = null;
}

export function selectOnlinePeerEnvironmentIds(state: EnvironmentRegistryState): EnvironmentId[] {
  return state.peers
    .filter((peer) => peer.state === "online")
    .map((peer) => peer.ref.environmentId);
}

/** No push channel announces peer changes, so the list is re-read on this interval. */
export const PEERS_LIST_REFRESH_MS = 10_000;

/**
 * Loads `peers.list` into the environment registry now and every `intervalMs`.
 * Requests never overlap, and failures (no companion, not the owner) keep the
 * last list. Returns the stop function.
 */
export function startPeersListSync(
  listPeers: () => Promise<PeersListResult>,
  intervalMs: number = PEERS_LIST_REFRESH_MS,
): () => void {
  let stopped = false;
  let inFlight = false;
  const refresh = () => {
    if (stopped || inFlight) return;
    inFlight = true;
    listPeers()
      .then((result) => {
        if (!stopped) applyPeersList(result);
      })
      .catch(() => undefined)
      .finally(() => {
        inFlight = false;
      });
  };
  refresh();
  const timer = setInterval(refresh, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

const listPeersOverLocalServer = () =>
  LOCAL_ENVIRONMENT_API.request<PeersListResult>(WS_METHODS.peersList, {});

/** Loads the peer registry and keeps one shell stream per online peer. Renders nothing. */
export function PeerEnvironmentSubscriptions() {
  useEffect(() => {
    try {
      // Peers matching the local id are filtered out of the registry only once it is known.
      registerLocalEnvironmentFromExecutionContext();
    } catch {
      // A different id is already registered; the window keeps it until reload.
    }
    // After the local id is known, so the local environment is never restored as a peer.
    useStore.getState().restoreCachedPeerEnvironments();
    return startPeersListSync(listPeersOverLocalServer);
  }, []);
  useEffect(() => {
    const manager = getPeerSubscriptionManager();
    manager.syncOnlinePeers(selectOnlinePeerEnvironmentIds(useEnvironmentRegistry.getState()));
    const unsubscribe = useEnvironmentRegistry.subscribe((state) =>
      manager.syncOnlinePeers(selectOnlinePeerEnvironmentIds(state)),
    );
    return () => {
      unsubscribe();
      manager.syncOnlinePeers([]);
    };
  }, []);
  return null;
}

/** Holds the thread stream of an open peer thread. Local threads are left to EventRouter. */
export function usePeerThreadSubscription(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
): void {
  const peerEnvironmentId = resolvePeerEnvironmentId(environmentId);
  useEffect(() => {
    if (!peerEnvironmentId || !threadId) return;
    return getPeerSubscriptionManager().openThread(peerEnvironmentId, threadId);
  }, [peerEnvironmentId, threadId]);
}

/** The chat's retry for an open peer thread: a fresh snapshot from that peer, never the local server. */
export function retryPeerThreadDetailSync(environmentId: EnvironmentId, threadId: ThreadId): void {
  getPeerSubscriptionManager().retryThread(environmentId, threadId);
}
