// Orchestration subscriptions for peer computers. Each online peer gets one
// shell stream; a peer thread gets a thread stream only while it is open,
// resuming from the last applied sequence (`afterSequence` + `batchReplay`)
// when its cached detail is still in the store. Going offline or leaving the
// thread cancels the stream and removes the channel listeners.
//
// The local environment never goes through here: EventRouter keeps owning it.
// Peer streams arrive through the relay (`/peers/<environmentId>/ws`) and only
// write into that peer's store partition. Their content is untrusted data.
import {
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  type EnvironmentId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamEvent,
  type OrchestrationShellStreamItem,
  type OrchestrationSubscribeThreadInput,
  type OrchestrationThreadStreamItem,
  type ThreadId,
} from "@synara/contracts";
import type { WsTransportState } from "../../wsTransportEvents";
import type { PeerEnvironmentApi } from "./environmentApi";

type ReadModelThread = OrchestrationReadModel["threads"][number];

/** Peer shells include that computer's live "thread read" signals. */
const PEER_SHELL_SUBSCRIBE_INPUT = { includeThreadSeen: true } as const;

/** Store writes for one peer partition. */
export interface PeerSubscriptionStore {
  syncShellSnapshot(
    environmentId: EnvironmentId,
    snapshot: OrchestrationShellSnapshot,
    options?: {
      readonly firstPeerSnapshot: boolean;
      readonly keepDetailTurnStateThreadIds?: ReadonlySet<ThreadId>;
    },
  ): void;
  applyShellEvent(
    environmentId: EnvironmentId,
    event: OrchestrationShellStreamEvent,
    options?: { readonly keepDetailTurnState?: boolean },
  ): void;
  syncThreadDetail(environmentId: EnvironmentId, thread: ReadModelThread): void;
  applyThreadEvents(environmentId: EnvironmentId, events: ReadonlyArray<OrchestrationEvent>): void;
  /** True while the partition still holds the thread's synced detail (a cursor is only valid then). */
  hasSyncedThreadDetail(environmentId: EnvironmentId, threadId: ThreadId): boolean;
  /** The thread stream was refused; the chat shows its failed transcript state. */
  markThreadDetailFailed(environmentId: EnvironmentId, threadId: ThreadId): void;
  /** A retry is under way; the chat goes back to its loading state. */
  clearThreadDetailFailure(environmentId: EnvironmentId, threadId: ThreadId): void;
  /**
   * Another client of that computer read the thread: it reads as read here too. A
   * `dismissedStatusKey` is a notification cleared there, cleared here as well.
   */
  markThreadSeen(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    seenAt: string,
    dismissedStatusKey?: string,
  ): void;
}

export interface PeerSubscriptionManagerOptions {
  readonly getApi: (environmentId: EnvironmentId) => PeerEnvironmentApi;
  readonly store: PeerSubscriptionStore;
  /** Events held before the first snapshot. Overflow asks for a fresh snapshot. */
  readonly pendingEventLimit?: number;
  /** How long shell sequences may run ahead of a thread's detail fence before it catches up. */
  readonly catchUpGraceMs?: number;
  /** Ceiling of the growing wait between catch-ups that did not move the fence. */
  readonly catchUpMaxBackoffMs?: number;
  /** Relay transport state of each subscribed peer; `null` once its streams stop. */
  readonly onTransportState?: (
    environmentId: EnvironmentId,
    state: WsTransportState | null,
  ) => void;
}

interface ThreadSubscription {
  leases: number;
  /** Highest applied sequence; undefined until a snapshot (or a valid cursor) fences it. */
  fence: number | undefined;
  pending: OrchestrationEvent[];
  active: boolean;
  /** Bumped on every subscribe, so a late rejection of an older request is ignored. */
  attempt: number;
  /** Catch-up watchdog state; see `PeerSubscriptionManager.noteShellAhead`. */
  catchUp: CatchUpState;
}

interface CatchUpState {
  timer: ReturnType<typeof setTimeout> | null;
  /** Highest shell sequence seen for the thread beyond its fence. */
  target: number;
  /** Target the last catch-up was requested for; a repeat for it would change nothing. */
  requestedTarget: number;
  /** Catch-ups in a row that did not move the fence; grows the wait. */
  streak: number;
  inFlight: boolean;
  lastRequestAt: number;
}

const createCatchUpState = (): CatchUpState => ({
  timer: null,
  target: 0,
  requestedTarget: 0,
  streak: 0,
  inFlight: false,
  lastRequestAt: 0,
});

interface PeerSubscription {
  readonly api: PeerEnvironmentApi;
  readonly release: () => void;
  readonly removeListeners: () => void;
  readonly removeStateListener: () => void;
  shellFence: number | undefined;
  shellPending: OrchestrationShellStreamEvent[];
}

const DEFAULT_PENDING_EVENT_LIMIT = 1_000;
const DEFAULT_CATCH_UP_GRACE_MS = 3_000;
const DEFAULT_CATCH_UP_MAX_BACKOFF_MS = 30_000;
/** Least time between two catch-ups of one thread, whatever asks for them. */
const MIN_CATCH_UP_INTERVAL_MS = 5_000;
const ignoreFailure = () => undefined;

export class PeerSubscriptionManager {
  private readonly peers = new Map<EnvironmentId, PeerSubscription>();
  private readonly threads = new Map<EnvironmentId, Map<ThreadId, ThreadSubscription>>();
  /** Last applied sequence per peer thread; survives close so a reopen resumes. */
  private readonly cursors = new Map<EnvironmentId, Map<ThreadId, number>>();
  private readonly pendingEventLimit: number;
  private readonly catchUpGraceMs: number;
  private readonly catchUpMaxBackoffMs: number;
  private disposed = false;

  constructor(private readonly options: PeerSubscriptionManagerOptions) {
    this.pendingEventLimit = options.pendingEventLimit ?? DEFAULT_PENDING_EVENT_LIMIT;
    this.catchUpGraceMs = options.catchUpGraceMs ?? DEFAULT_CATCH_UP_GRACE_MS;
    this.catchUpMaxBackoffMs = options.catchUpMaxBackoffMs ?? DEFAULT_CATCH_UP_MAX_BACKOFF_MS;
  }

  /** Starts a shell stream for each newly online peer and stops it for the rest. */
  syncOnlinePeers(environmentIds: Iterable<EnvironmentId>): void {
    if (this.disposed) return;
    const online = new Set(environmentIds);
    for (const environmentId of this.peers.keys()) {
      if (!online.has(environmentId)) this.stopPeer(environmentId);
    }
    for (const environmentId of online) {
      if (!this.peers.has(environmentId)) this.startPeer(environmentId);
    }
  }

  /**
   * Holds a thread stream while the returned release is not called. Opening a
   * thread of an offline peer waits for it to come online. Repeated opens of
   * the same thread share one stream.
   */
  openThread(environmentId: EnvironmentId, threadId: ThreadId): () => void {
    if (this.disposed) return () => undefined;
    let byThread = this.threads.get(environmentId);
    if (!byThread) {
      byThread = new Map();
      this.threads.set(environmentId, byThread);
    }
    let subscription = byThread.get(threadId);
    if (!subscription) {
      subscription = {
        leases: 0,
        fence: undefined,
        pending: [],
        active: false,
        attempt: 0,
        catchUp: createCatchUpState(),
      };
      byThread.set(threadId, subscription);
    }
    subscription.leases++;
    const peer = this.peers.get(environmentId);
    if (peer && !subscription.active) this.startThread(environmentId, threadId, subscription, peer);

    let released = false;
    const owned = subscription;
    return () => {
      if (released) return;
      released = true;
      owned.leases--;
      if (owned.leases > 0 || this.threads.get(environmentId)?.get(threadId) !== owned) return;
      this.stopThread(environmentId, threadId, owned);
      byThread.delete(threadId);
      if (byThread.size === 0) this.threads.delete(environmentId);
    };
  }

  /**
   * Re-subscribes an open thread from a full snapshot (D9), dropping its cursor.
   * Used by the chat's retry after a failed or stalled load. An offline peer's
   * thread resumes on its own when the peer returns, so nothing is sent then.
   */
  retryThread(environmentId: EnvironmentId, threadId: ThreadId): void {
    if (this.disposed) return;
    const subscription = this.threads.get(environmentId)?.get(threadId);
    const peer = this.peers.get(environmentId);
    if (!subscription || !peer) return;
    this.cursors.get(environmentId)?.delete(threadId);
    this.options.store.clearThreadDetailFailure(environmentId, threadId);
    this.startThread(environmentId, threadId, subscription, peer);
  }

  /**
   * Input for a transport-managed restart (reconnect, stream retry) of a peer
   * thread stream: this peer's cursor when its detail is still cached, else a
   * full snapshot. Only subscriptions are rebuilt; commands are never resent.
   */
  buildThreadSubscribeInput(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): OrchestrationSubscribeThreadInput {
    const subscription = this.activeThread(environmentId, threadId);
    const cursor = this.readCursor(environmentId, threadId);
    if (subscription) {
      // The fence follows the input: without a cursor, events wait for the snapshot.
      if (cursor === undefined) subscription.fence = undefined;
      subscription.pending = [];
    }
    return cursor === undefined
      ? { threadId }
      : { threadId, afterSequence: cursor, batchReplay: true };
  }

  /** Drops one thread's cursor so its next restart asks for a full snapshot. */
  clearThreadCursor(environmentId: EnvironmentId, threadId: ThreadId): void {
    this.cursors.get(environmentId)?.delete(threadId);
  }

  /**
   * The peer now answers from a different server instance, whose journal may
   * number events differently: every cursor of that peer is dropped. Cached
   * details (and their pending approvals) stay until the new snapshots land.
   */
  resetPeerCursors(environmentId: EnvironmentId): void {
    this.cursors.delete(environmentId);
    const peer = this.peers.get(environmentId);
    if (peer) {
      peer.shellFence = undefined;
      peer.shellPending = [];
    }
    for (const subscription of this.threads.get(environmentId)?.values() ?? []) {
      if (!subscription.active) continue;
      subscription.fence = undefined;
      subscription.pending = [];
      this.resetCatchUp(subscription);
    }
  }

  isPeerSubscribed(environmentId: EnvironmentId): boolean {
    return this.peers.has(environmentId);
  }

  isThreadSubscribed(environmentId: EnvironmentId, threadId: ThreadId): boolean {
    return this.threads.get(environmentId)?.get(threadId)?.active === true;
  }

  /** Stops every stream and drops every listener. The manager is unusable afterwards. */
  dispose(): void {
    if (this.disposed) return;
    for (const environmentId of this.peers.keys()) this.stopPeer(environmentId);
    for (const byThread of this.threads.values()) {
      for (const subscription of byThread.values()) this.resetCatchUp(subscription);
    }
    this.threads.clear();
    this.cursors.clear();
    this.disposed = true;
  }

  private startPeer(environmentId: EnvironmentId): void {
    const api = this.options.getApi(environmentId);
    const release = api.retain();
    const removeShell = api.subscribe(ORCHESTRATION_WS_CHANNELS.shellEvent, (message) =>
      this.handleShellItem(environmentId, message.data),
    );
    const removeThread = api.subscribe(ORCHESTRATION_WS_CHANNELS.threadEvent, (message) =>
      this.handleThreadItem(environmentId, message.data),
    );
    const onTransportState = this.options.onTransportState;
    const removeStateListener = onTransportState
      ? api.onStateChange((state) => onTransportState(environmentId, state), {
          replayCurrent: true,
        })
      : () => undefined;
    const peer: PeerSubscription = {
      api,
      release,
      removeListeners: () => {
        removeShell();
        removeThread();
      },
      removeStateListener,
      shellFence: undefined,
      shellPending: [],
    };
    this.peers.set(environmentId, peer);
    void api
      .request(ORCHESTRATION_WS_METHODS.subscribeShell, PEER_SHELL_SUBSCRIBE_INPUT)
      .catch(ignoreFailure);
    for (const [threadId, subscription] of this.threads.get(environmentId) ?? []) {
      this.startThread(environmentId, threadId, subscription, peer);
    }
  }

  private stopPeer(environmentId: EnvironmentId): void {
    const peer = this.peers.get(environmentId);
    if (!peer) return;
    this.peers.delete(environmentId);
    peer.removeListeners();
    // The handle can be shared with the open thread's provider, so stop the
    // streams explicitly instead of relying on the transport being disposed.
    for (const [threadId, subscription] of this.threads.get(environmentId) ?? []) {
      if (!subscription.active) continue;
      subscription.active = false;
      subscription.fence = undefined;
      subscription.pending = [];
      this.resetCatchUp(subscription);
      void peer.api
        .request(ORCHESTRATION_WS_METHODS.unsubscribeThread, { threadId })
        .catch(ignoreFailure);
    }
    void peer.api.request(ORCHESTRATION_WS_METHODS.unsubscribeShell, {}).catch(ignoreFailure);
    peer.removeStateListener();
    this.options.onTransportState?.(environmentId, null);
    peer.release();
  }

  private startThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    subscription: ThreadSubscription,
    peer: PeerSubscription,
  ): void {
    const cursor = this.readCursor(environmentId, threadId);
    subscription.active = true;
    subscription.pending = [];
    this.resetCatchUp(subscription);
    // With a valid cursor the server replays only the gap, so events past it apply directly.
    subscription.fence = cursor;
    const attempt = ++subscription.attempt;
    const input: OrchestrationSubscribeThreadInput =
      cursor === undefined ? { threadId } : { threadId, afterSequence: cursor, batchReplay: true };
    void peer.api.request(ORCHESTRATION_WS_METHODS.subscribeThread, input).catch(() => {
      // Only the latest request of a still-open thread on a still-online peer reports.
      if (
        this.disposed ||
        !subscription.active ||
        subscription.attempt !== attempt ||
        this.peers.get(environmentId) !== peer ||
        this.threads.get(environmentId)?.get(threadId) !== subscription
      ) {
        return;
      }
      this.options.store.markThreadDetailFailed(environmentId, threadId);
    });
  }

  private stopThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    subscription: ThreadSubscription,
  ): void {
    if (!subscription.active) return;
    subscription.active = false;
    subscription.fence = undefined;
    subscription.pending = [];
    this.resetCatchUp(subscription);
    const peer = this.peers.get(environmentId);
    if (!peer) return;
    void peer.api
      .request(ORCHESTRATION_WS_METHODS.unsubscribeThread, { threadId })
      .catch(ignoreFailure);
  }

  private readCursor(environmentId: EnvironmentId, threadId: ThreadId): number | undefined {
    const byThread = this.cursors.get(environmentId);
    const cursor = byThread?.get(threadId);
    if (cursor === undefined) return undefined;
    if (this.options.store.hasSyncedThreadDetail(environmentId, threadId)) return cursor;
    // The detail behind the cursor is gone; resuming on top of it would skip history.
    byThread?.delete(threadId);
    return undefined;
  }

  private writeCursor(environmentId: EnvironmentId, threadId: ThreadId, sequence: number): void {
    let byThread = this.cursors.get(environmentId);
    if (!byThread) {
      byThread = new Map();
      this.cursors.set(environmentId, byThread);
    }
    byThread.set(threadId, sequence);
  }

  private handleShellItem(environmentId: EnvironmentId, item: OrchestrationShellStreamItem): void {
    const peer = this.peers.get(environmentId);
    if (!peer) return;
    // A read on that computer (or on another window of it) clears the unread mark here too.
    if (item.kind === "thread-seen") {
      this.options.store.markThreadSeen(
        environmentId,
        item.threadId,
        item.seenAt,
        item.dismissedStatusKey,
      );
      return;
    }
    if (item.kind === "replay") {
      // Keep the same per-peer snapshot fence and pre-snapshot buffer as live events.
      for (const event of item.events) this.handleShellItem(environmentId, event);
      if (peer.shellFence !== undefined) {
        peer.shellFence = Math.max(peer.shellFence, item.highWaterSequence);
      }
      return;
    }
    if (item.kind === "snapshot") {
      const sequence = item.snapshot.snapshotSequence;
      if (peer.shellFence !== undefined && sequence < peer.shellFence) return;
      const detailAhead = this.threadsWithDetailPast(environmentId, sequence);
      this.options.store.syncShellSnapshot(environmentId, item.snapshot, {
        firstPeerSnapshot: peer.shellFence === undefined,
        keepDetailTurnStateThreadIds: detailAhead,
      });
      peer.shellFence = sequence;
      const pending = peer.shellPending;
      peer.shellPending = [];
      for (const event of pending) this.applyShellEvent(environmentId, peer, event);
      return;
    }
    if (peer.shellFence === undefined) {
      peer.shellPending.push(item);
      if (peer.shellPending.length > this.pendingEventLimit) {
        peer.shellPending = [];
        void peer.api
          .request(ORCHESTRATION_WS_METHODS.subscribeShell, PEER_SHELL_SUBSCRIBE_INPUT)
          .catch(ignoreFailure);
      }
      return;
    }
    this.applyShellEvent(environmentId, peer, item);
  }

  private applyShellEvent(
    environmentId: EnvironmentId,
    peer: PeerSubscription,
    event: OrchestrationShellStreamEvent,
  ): void {
    if (peer.shellFence === undefined || event.sequence <= peer.shellFence) return;
    peer.shellFence = event.sequence;
    // The shell and thread streams are not ordered against each other: an upsert queued behind
    // a busy relay can land after the detail events past it. Those already set the thread's
    // session and latest turn, so the older shell values must not replace them.
    const detailAhead =
      event.kind === "thread-upserted" &&
      this.threadsWithDetailPast(environmentId, event.sequence).has(event.thread.id);
    this.options.store.applyShellEvent(
      environmentId,
      event,
      detailAhead ? { keepDetailTurnState: true } : undefined,
    );
    if (event.kind === "thread-upserted") {
      this.noteShellAhead(environmentId, event.thread.id, event.sequence);
    }
  }

  /**
   * Catch-up watchdog. The shell stream names every event that touched a thread, so a shell
   * sequence beyond the thread's detail fence means the detail stream owes events. Usually they
   * are a moment behind; when they are still missing after a grace (a stalled or overflowed relay
   * stream), the thread resumes from its cursor, which replays the gap in one batch. Each target
   * sequence is requested once, requests never overlap, and the wait grows while they change
   * nothing, so events no detail stream carries cannot make this loop.
   */
  private noteShellAhead(environmentId: EnvironmentId, threadId: ThreadId, sequence: number): void {
    const subscription = this.activeThread(environmentId, threadId);
    if (!subscription || subscription.fence === undefined || sequence <= subscription.fence) return;
    const state = subscription.catchUp;
    state.target = Math.max(state.target, sequence);
    if (state.timer === null) this.armCatchUp(environmentId, threadId, subscription);
  }

  private armCatchUp(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    subscription: ThreadSubscription,
  ): void {
    const state = subscription.catchUp;
    const delay = Math.min(this.catchUpGraceMs * 2 ** state.streak, this.catchUpMaxBackoffMs);
    state.timer = setTimeout(() => {
      state.timer = null;
      this.checkCatchUp(environmentId, threadId, subscription);
    }, delay);
  }

  private checkCatchUp(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    subscription: ThreadSubscription,
  ): void {
    const state = subscription.catchUp;
    if (this.disposed || !subscription.active || subscription.fence === undefined) return;
    // Caught up, or already asked for this target: what remains is not detail the stream owes.
    if (subscription.fence >= state.target || state.requestedTarget >= state.target) return;
    if (state.inFlight) {
      this.armCatchUp(environmentId, threadId, subscription);
      return;
    }
    this.requestCatchUp(environmentId, threadId, subscription, state.target);
    this.armCatchUp(environmentId, threadId, subscription);
  }

  private requestCatchUp(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    subscription: ThreadSubscription,
    target: number,
  ): void {
    const peer = this.peers.get(environmentId);
    const state = subscription.catchUp;
    if (!peer || state.inFlight) return;
    state.inFlight = true;
    state.requestedTarget = Math.max(state.requestedTarget, target);
    state.streak += 1;
    state.lastRequestAt = Date.now();
    void peer.api
      .request(
        ORCHESTRATION_WS_METHODS.subscribeThread,
        this.buildThreadSubscribeInput(environmentId, threadId),
      )
      .catch(ignoreFailure)
      .finally(() => {
        state.inFlight = false;
      });
  }

  /**
   * Resumes every open thread of `environmentId` (all peers when omitted) from its cursor, for a
   * window that just regained focus or a relay that just came back. Rate limited per thread.
   */
  catchUpOpenThreads(environmentId?: EnvironmentId): void {
    if (this.disposed) return;
    const now = Date.now();
    for (const [peerId, byThread] of this.threads) {
      if (environmentId !== undefined && peerId !== environmentId) continue;
      for (const [threadId, subscription] of byThread) {
        const state = subscription.catchUp;
        if (
          !subscription.active ||
          subscription.fence === undefined ||
          state.inFlight ||
          now - state.lastRequestAt < MIN_CATCH_UP_INTERVAL_MS
        ) {
          continue;
        }
        this.requestCatchUp(peerId, threadId, subscription, subscription.fence);
      }
    }
  }

  private resetCatchUp(subscription: ThreadSubscription): void {
    const state = subscription.catchUp;
    if (state.timer !== null) clearTimeout(state.timer);
    subscription.catchUp = createCatchUpState();
  }

  /** Open threads whose detail stream has applied every event up to `sequence`. */
  private threadsWithDetailPast(
    environmentId: EnvironmentId,
    sequence: number,
  ): ReadonlySet<ThreadId> {
    const ahead = new Set<ThreadId>();
    for (const [threadId, subscription] of this.threads.get(environmentId) ?? []) {
      if (subscription.active && subscription.fence !== undefined && subscription.fence >= sequence)
        ahead.add(threadId);
    }
    return ahead;
  }

  private handleThreadItem(
    environmentId: EnvironmentId,
    item: OrchestrationThreadStreamItem,
  ): void {
    const peer = this.peers.get(environmentId);
    if (!peer) return;
    // A tail preview cannot stand in for the full detail behind a resume cursor.
    if (item.kind === "preview") return;
    if (item.kind === "snapshot") {
      const threadId = item.snapshot.thread.id;
      const subscription = this.activeThread(environmentId, threadId);
      if (!subscription) return;
      // A snapshot replaces the cached detail wholesale, so its fence wins even when lower.
      const sequence = item.snapshot.snapshotSequence;
      this.options.store.syncThreadDetail(environmentId, item.snapshot.thread);
      subscription.fence = sequence;
      subscription.catchUp.streak = 0;
      this.writeCursor(environmentId, threadId, sequence);
      const pending = subscription.pending;
      subscription.pending = [];
      this.applyThreadEvents(environmentId, threadId, subscription, pending);
      return;
    }
    const events = item.kind === "replay" ? item.events : [item.event];
    const byThread = new Map<ThreadId, OrchestrationEvent[]>();
    for (const event of events) {
      if (event.aggregateKind !== "thread") continue;
      const threadId = event.aggregateId as ThreadId;
      const list = byThread.get(threadId);
      if (list) list.push(event);
      else byThread.set(threadId, [event]);
    }
    for (const [threadId, threadEvents] of byThread) {
      const subscription = this.activeThread(environmentId, threadId);
      if (!subscription) continue;
      if (subscription.fence === undefined) {
        subscription.pending.push(...threadEvents);
        if (subscription.pending.length > this.pendingEventLimit) {
          subscription.pending = [];
          void peer.api
            .request(ORCHESTRATION_WS_METHODS.subscribeThread, { threadId })
            .catch(ignoreFailure);
        }
        continue;
      }
      this.applyThreadEvents(environmentId, threadId, subscription, threadEvents);
    }
  }

  /** Applies the events past the fence as one store update and advances the cursor. */
  private applyThreadEvents(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    subscription: ThreadSubscription,
    events: ReadonlyArray<OrchestrationEvent>,
  ): void {
    let fence = subscription.fence;
    if (fence === undefined) return;
    const fresh: OrchestrationEvent[] = [];
    for (const event of events) {
      if (event.sequence <= fence) continue;
      fence = event.sequence;
      fresh.push(event);
    }
    if (fresh.length === 0) return;
    this.options.store.applyThreadEvents(environmentId, fresh);
    subscription.fence = fence;
    subscription.catchUp.streak = 0;
    this.writeCursor(environmentId, threadId, fence);
  }

  private activeThread(
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): ThreadSubscription | undefined {
    const subscription = this.threads.get(environmentId)?.get(threadId);
    return subscription?.active ? subscription : undefined;
  }
}
