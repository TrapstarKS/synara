// Wires PeerSubscriptionManager to the window: shell streams follow the online
// peers in the environment registry, and `usePeerThreadSubscription` holds the
// open peer thread's stream for as long as the caller stays mounted.
import type { EnvironmentId, ThreadId } from "@synara/contracts";
import { useEffect } from "react";
import { resolvePeerEnvironmentId, selectEnvironmentState, useStore } from "../../store";
import { getSharedPeerEnvironmentApi } from "./environmentApi";
import { useEnvironmentRegistry, type EnvironmentRegistryState } from "./environmentRegistry";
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

/** Keeps one shell stream per online peer. Renders nothing. */
export function PeerEnvironmentSubscriptions() {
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
