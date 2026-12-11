// Wires PeerSubscriptionManager to the window: cached peer shells are restored
// at boot (offline computers stay visible), the environment registry is
// loaded from `peers.list` at boot and refreshed periodically, shell streams
// follow its online peers, online peers not yet bound to an environment get
// their first contact (`peerFirstContact.ts`), and `usePeerThreadSubscription`
// holds the open peer thread's stream for as long as the caller stays mounted.
import {
  WS_METHODS,
  type EnvironmentId,
  type PeersListResult,
  type ThreadId,
} from "@synara/contracts";
import { useEffect } from "react";
import { create } from "zustand";
import { applyRemoteThreadStatusDismissal } from "../../components/Sidebar.uiState";
import { resolvePeerEnvironmentId, selectEnvironmentState, useStore } from "../../store";
import {
  LOCAL_ENVIRONMENT_API,
  getSharedPeerEnvironmentApi,
  setPeerTransportHooks,
} from "./environmentApi";
import {
  applyPeersList,
  registerLocalEnvironmentFromExecutionContext,
  useEnvironmentRegistry,
  type EnvironmentRegistryState,
} from "./environmentRegistry";
import { PeerConnectionTracker, type PeerConnectionState } from "./peerConnectionState";
import { PeerFirstContact, openDefaultPeerProbe } from "./peerFirstContact";
import { peerScopedThreadId } from "./peerSidebar";
import { PeerSubscriptionManager, type PeerSubscriptionStore } from "./peerSubscriptions";
import { isPeerThreadPaused, selectPeerThreadSession } from "./peerThreadPause";

export const appPeerSubscriptionStore: PeerSubscriptionStore = {
  syncShellSnapshot: (environmentId, snapshot, options) =>
    useStore.getState().syncEnvironmentShellSnapshot(environmentId, snapshot, options),
  applyShellEvent: (environmentId, event, options) =>
    useStore.getState().applyEnvironmentShellEvent(environmentId, event, options),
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
  markThreadSeen: (environmentId, threadId, seenAt, dismissedStatusKey) => {
    useStore.getState().markEnvironmentThreadVisited({ environmentId, threadId }, seenAt);
    if (dismissedStatusKey) {
      applyRemoteThreadStatusDismissal(
        peerScopedThreadId(environmentId, threadId),
        dismissedStatusKey,
      );
    }
  },
};

export interface PeerConnectionStatesState {
  readonly byEnvironmentId: Readonly<Record<EnvironmentId, PeerConnectionState>>;
}

/** Each known peer's connection state for this window (DEV-44). */
export const usePeerConnectionStates = create<PeerConnectionStatesState>(() => ({
  byEnvironmentId: {},
}));

/** The peer's connection state, or `undefined` for the local environment and unknown ids. */
export function usePeerConnectionState(
  environmentId: EnvironmentId | null | undefined,
): PeerConnectionState | undefined {
  return usePeerConnectionStates((state) =>
    environmentId ? state.byEnvironmentId[environmentId] : undefined,
  );
}

let windowTracker: PeerConnectionTracker | null = null;

export function getPeerConnectionTracker(): PeerConnectionTracker {
  windowTracker ??= new PeerConnectionTracker({
    onChange: (environmentId, state) =>
      usePeerConnectionStates.setState((current) => ({
        byEnvironmentId: { ...current.byEnvironmentId, [environmentId]: state },
      })),
  });
  return windowTracker;
}

let windowManager: PeerSubscriptionManager | null = null;
let removeWindowTransportHooks: (() => void) | null = null;

export function getPeerSubscriptionManager(): PeerSubscriptionManager {
  if (windowManager) return windowManager;
  const manager = new PeerSubscriptionManager({
    getApi: getSharedPeerEnvironmentApi,
    store: appPeerSubscriptionStore,
    onTransportState: (environmentId, state) =>
      getPeerConnectionTracker().observeTransport(environmentId, state),
  });
  windowManager = manager;
  // Peer transports rebuild thread streams from this peer's cursors, never the local ones.
  removeWindowTransportHooks = setPeerTransportHooks({
    buildThreadSubscribeInput: (environmentId, threadId) =>
      manager.buildThreadSubscribeInput(environmentId, threadId),
    clearThreadCursor: (environmentId, threadId) =>
      manager.clearThreadCursor(environmentId, threadId),
    onGenerationChanged: (environmentId) => manager.resetPeerCursors(environmentId),
  });
  return manager;
}

/** Disposes the window's manager and tracker. For tests and window teardown. */
export function resetPeerSubscriptionManager(): void {
  removeWindowTransportHooks?.();
  removeWindowTransportHooks = null;
  windowManager?.dispose();
  windowManager = null;
  windowTracker?.dispose();
  windowTracker = null;
  usePeerConnectionStates.setState(usePeerConnectionStates.getInitialState(), true);
}

function syncPeerConnectionTracker(state: EnvironmentRegistryState): void {
  getPeerConnectionTracker().syncPeers(
    state.peers.map((peer) => ({ environmentId: peer.ref.environmentId, link: peer.state })),
  );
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
    // A newly paired computer becomes addressable once this server first relays to it.
    const firstContact = new PeerFirstContact({
      openProbe: openDefaultPeerProbe,
      onSettled: () => void listPeersOverLocalServer().then(applyPeersList, () => undefined),
    });
    const sync = (state: EnvironmentRegistryState) => {
      syncPeerConnectionTracker(state);
      manager.syncOnlinePeers(selectOnlinePeerEnvironmentIds(state));
      firstContact.sync(state.unboundPeerIds);
    };
    sync(useEnvironmentRegistry.getState());
    const unsubscribe = useEnvironmentRegistry.subscribe(sync);
    // Background tabs throttle timers and streams; resume open peer threads when the window returns.
    const catchUpOnReturn = () => {
      if (document.visibilityState !== "hidden") manager.catchUpOpenThreads();
    };
    window.addEventListener("focus", catchUpOnReturn);
    document.addEventListener("visibilitychange", catchUpOnReturn);
    return () => {
      window.removeEventListener("focus", catchUpOnReturn);
      document.removeEventListener("visibilitychange", catchUpOnReturn);
      unsubscribe();
      firstContact.dispose();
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

/**
 * True while the open peer thread shows as paused (#431): its computer is offline
 * and the thread was working. Derived only; nothing is resent when the peer returns.
 */
export function usePeerThreadPaused(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | null | undefined,
): boolean {
  const peerEnvironmentId = resolvePeerEnvironmentId(environmentId);
  const peerState = usePeerConnectionState(peerEnvironmentId);
  return useStore((state) =>
    peerEnvironmentId && threadId
      ? isPeerThreadPaused(
          peerState,
          selectPeerThreadSession(selectEnvironmentState(state, peerEnvironmentId), threadId),
        )
      : false,
  );
}
