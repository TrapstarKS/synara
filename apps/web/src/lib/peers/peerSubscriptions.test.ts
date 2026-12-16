import {
  EnvironmentId,
  MessageId,
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationShellStreamItem,
  type OrchestrationThreadStreamItem,
} from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../wsTransport", () => ({
  WsTransport: vi.fn(),
  rawSocketUrl: () => "ws://127.0.0.1:58091/ws?client=test",
}));

import { createThreadRefSelector, selectEnvironmentState, useStore } from "../../store";
import {
  makeDomainEvent,
  makeReadModelThread,
  makeShellSnapshot,
  makeState,
  makeThread,
} from "../../storeTestFixtures";
import { createPeerEnvironmentApi, type EnvironmentTransport } from "./environmentApi";
import { registerLocalEnvironment, resetEnvironmentRegistry } from "./environmentRegistry";
import { appPeerSubscriptionStore } from "./PeerEnvironmentSubscriptions";
import type { WsTransportState } from "../../wsTransportEvents";
import { peerScopedThreadId } from "./peerSidebar";
import { PeerSubscriptionManager } from "./peerSubscriptions";
import { subscribeThreadStatusDismissals } from "../../components/Sidebar.uiState";

const LOCAL = EnvironmentId.makeUnsafe("env-local");
const PEER_A = EnvironmentId.makeUnsafe("env-peer-a");
const PEER_B = EnvironmentId.makeUnsafe("env-peer-b");
const THREAD = ThreadId.makeUnsafe("thread-1");

interface FakeTransport extends EnvironmentTransport {
  readonly requests: Array<{ method: string; params: unknown }>;
  listenerCount(channel: string): number;
  push(channel: string, data: unknown): void;
  setState(state: WsTransportState): void;
  disposed: boolean;
  /** Methods whose next requests reject, as a refused relay call would. */
  readonly rejecting: Set<string>;
}

function createFakeTransport(): FakeTransport {
  const listeners = new Map<string, Set<(message: unknown) => void>>();
  const stateListeners = new Set<(state: WsTransportState) => void>();
  let state: WsTransportState = "connecting";
  const requests: Array<{ method: string; params: unknown }> = [];
  const transport: FakeTransport = {
    requests,
    disposed: false,
    rejecting: new Set(),
    listenerCount: (channel) => listeners.get(channel)?.size ?? 0,
    push: (channel, data) => {
      for (const listener of listeners.get(channel) ?? []) {
        listener({ type: "push", sequence: 1, channel, data });
      }
    },
    request: ((method: string, params: unknown) => {
      requests.push({ method, params });
      if (transport.rejecting.has(method)) return Promise.reject(new Error("refused"));
      return Promise.resolve(undefined);
    }) as EnvironmentTransport["request"],
    subscribe: ((channel: string, listener: (message: unknown) => void) => {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
      return () => set.delete(listener);
    }) as unknown as EnvironmentTransport["subscribe"],
    setState: (next) => {
      state = next;
      for (const listener of stateListeners) listener(next);
    },
    onStateChange: ((
      listener: (next: WsTransportState) => void,
      options?: { readonly replayCurrent?: boolean },
    ) => {
      stateListeners.add(listener);
      if (options?.replayCurrent) listener(state);
      return () => stateListeners.delete(listener);
    }) as EnvironmentTransport["onStateChange"],
    getState: (() => state) as EnvironmentTransport["getState"],
    dispose: async () => {
      transport.disposed = true;
    },
  };
  return transport;
}

const messageSent = (sequence: number, text: string): OrchestrationEvent =>
  makeDomainEvent(
    "thread.message-sent",
    {
      threadId: THREAD,
      messageId: MessageId.makeUnsafe(`message-${sequence}`),
      role: "user",
      text,
      attachments: [],
      startsNewTurn: true,
      turnId: null,
      streaming: false,
      source: "native",
      createdAt: "2026-02-27T00:00:00.000Z",
      updatedAt: "2026-02-27T00:00:00.000Z",
    },
    { sequence },
  );

const threadSnapshot = (
  snapshotSequence: number,
  title = "Peer",
): OrchestrationThreadStreamItem => ({
  kind: "snapshot",
  snapshot: { snapshotSequence, thread: makeReadModelThread({ id: THREAD, title }) },
});

describe("PeerSubscriptionManager", () => {
  let transports: Map<EnvironmentId, FakeTransport[]>;
  let manager: PeerSubscriptionManager;
  let transportStates: Array<[EnvironmentId, WsTransportState | null]>;

  const latest = (environmentId: EnvironmentId): FakeTransport => {
    const list = transports.get(environmentId);
    const transport = list?.[list.length - 1];
    if (!transport) throw new Error(`no transport for ${environmentId}`);
    return transport;
  };
  const methods = (environmentId: EnvironmentId) =>
    latest(environmentId).requests.map((request) => request.method);
  const peerThreadMessages = (environmentId: EnvironmentId) =>
    createThreadRefSelector({ environmentId, threadId: THREAD })(useStore.getState())?.messages.map(
      (message) => message.text,
    );

  beforeEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    registerLocalEnvironment(LOCAL);
    useStore.setState(makeState(makeThread({ id: THREAD, title: "Local" })));
    transports = new Map();
    transportStates = [];
    const apis = new Map<EnvironmentId, ReturnType<typeof createPeerEnvironmentApi>>();
    manager = new PeerSubscriptionManager({
      getApi: (environmentId) => {
        let api = apis.get(environmentId);
        if (!api) {
          api = createPeerEnvironmentApi(environmentId, () => {
            const transport = createFakeTransport();
            transports.set(environmentId, [...(transports.get(environmentId) ?? []), transport]);
            return transport;
          });
          apis.set(environmentId, api);
        }
        return api;
      },
      store: appPeerSubscriptionStore,
      pendingEventLimit: 3,
      onTransportState: (environmentId, state) => transportStates.push([environmentId, state]),
    });
  });

  afterEach(() => {
    manager.dispose();
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("asks for the peer's read signals and marks its threads read in that partition only", () => {
    manager.syncOnlinePeers([PEER_A]);
    expect(latest(PEER_A).requests[0]).toEqual({
      method: ORCHESTRATION_WS_METHODS.subscribeShell,
      params: { includeThreadSeen: true },
    });
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "snapshot",
      snapshot: makeShellSnapshot(makeReadModelThread({ id: THREAD, title: "On A" })),
    } satisfies OrchestrationShellStreamItem);
    const seenAt = "2026-12-10T12:00:00.000Z";
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "thread-seen",
      threadId: THREAD,
      seenAt,
    } satisfies OrchestrationShellStreamItem);
    const state = useStore.getState();
    expect(
      createThreadRefSelector({ environmentId: PEER_A, threadId: THREAD })(state)?.lastVisitedAt,
    ).toBe(seenAt);
    // The local thread with the same id is untouched.
    expect(
      createThreadRefSelector({ environmentId: LOCAL, threadId: THREAD })(state)?.lastVisitedAt,
    ).not.toBe(seenAt);
  });

  it("clears on this computer a notification cleared on the peer, under the peer's scoped id", () => {
    manager.syncOnlinePeers([PEER_A]);
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "snapshot",
      snapshot: makeShellSnapshot(makeReadModelThread({ id: THREAD, title: "On A" })),
    } satisfies OrchestrationShellStreamItem);
    const dismissed: Array<[string, string]> = [];
    const unsubscribe = subscribeThreadStatusDismissals((threadKey, statusKey) => {
      dismissed.push([threadKey, statusKey]);
    });
    try {
      latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
        kind: "thread-seen",
        threadId: THREAD,
        seenAt: "2026-12-10T12:00:00.000Z",
        dismissedStatusKey: "Error:turn-1:boom",
      } satisfies OrchestrationShellStreamItem);
      // A plain read clears nothing else.
      latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
        kind: "thread-seen",
        threadId: THREAD,
        seenAt: "2026-12-10T12:01:00.000Z",
      } satisfies OrchestrationShellStreamItem);
    } finally {
      unsubscribe();
    }
    expect(dismissed).toEqual([[peerScopedThreadId(PEER_A, THREAD), "Error:turn-1:boom"]]);
    expect(
      createThreadRefSelector({ environmentId: PEER_A, threadId: THREAD })(useStore.getState())
        ?.lastVisitedAt,
    ).toBe("2026-12-10T12:01:00.000Z");
  });

  it("opens one shell stream per online peer and routes it to that peer's partition", () => {
    manager.syncOnlinePeers([PEER_A, PEER_B]);
    manager.syncOnlinePeers([PEER_A, PEER_B]);
    expect(transports.get(PEER_A)).toHaveLength(1);
    expect(methods(PEER_A)).toEqual([ORCHESTRATION_WS_METHODS.subscribeShell]);
    expect(methods(PEER_B)).toEqual([ORCHESTRATION_WS_METHODS.subscribeShell]);

    const shellThread = makeShellSnapshot(makeReadModelThread({ id: THREAD, title: "On A" }));
    const upserted = (sequence: number, title: string): OrchestrationShellStreamItem => ({
      kind: "thread-upserted",
      sequence,
      thread: { ...shellThread.threads[0]!, title },
    });
    // Events before the snapshot wait for it; stale ones are dropped.
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, upserted(1, "stale"));
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, upserted(3, "Renamed on A"));
    expect(selectEnvironmentState(useStore.getState(), PEER_A).threadShellById?.[THREAD]).toBe(
      undefined,
    );
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "snapshot",
      snapshot: shellThread,
    } satisfies OrchestrationShellStreamItem);

    const state = useStore.getState();
    expect(selectEnvironmentState(state, PEER_A).threadShellById?.[THREAD]?.title).toBe(
      "Renamed on A",
    );
    expect(selectEnvironmentState(state, PEER_B).threadShellById?.[THREAD]).toBeUndefined();
    expect(state.threadShellById?.[THREAD]?.title).toBe("Local");
  });

  it("keeps peer replay fences separate from local state and ignores partial previews", () => {
    manager.syncOnlinePeers([PEER_A]);
    const transport = latest(PEER_A);
    const snapshot = makeShellSnapshot(makeReadModelThread({ id: THREAD, title: "On A" }));
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, { kind: "snapshot", snapshot });
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "replay",
      events: [
        {
          kind: "thread-upserted",
          sequence: 4,
          thread: { ...snapshot.threads[0]!, title: "Replayed" },
        },
      ],
      highWaterSequence: 6,
    } satisfies OrchestrationShellStreamItem);
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "thread-upserted",
      sequence: 5,
      thread: snapshot.threads[0]!,
    } satisfies OrchestrationShellStreamItem);
    expect(
      selectEnvironmentState(useStore.getState(), PEER_A).threadShellById?.[THREAD]?.title,
    ).toBe("Replayed");
    expect(useStore.getState().threadShellById?.[THREAD]?.title).toBe("Local");
    const close = manager.openThread(PEER_A, THREAD);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      ...threadSnapshot(7),
      kind: "preview",
    });
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(6, "held"),
    });
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(5));
    expect(peerThreadMessages(PEER_A)).toEqual(["held"]);
    close();
  });

  it("subscribes the open thread, applies its stream, and resumes from the cursor", () => {
    manager.syncOnlinePeers([PEER_A]);
    const close = manager.openThread(PEER_A, THREAD);
    expect(latest(PEER_A).requests.at(-1)).toEqual({
      method: ORCHESTRATION_WS_METHODS.subscribeThread,
      params: { threadId: THREAD },
    });

    const transport = latest(PEER_A);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(6, "early"),
    } satisfies OrchestrationThreadStreamItem);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(5));
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "replay",
      events: [messageSent(6, "duplicate"), messageSent(7, "late")],
    } satisfies OrchestrationThreadStreamItem);
    expect(peerThreadMessages(PEER_A)).toEqual(["early", "late"]);
    expect(createThreadRefSelector({ threadId: THREAD })(useStore.getState())?.messages).toEqual(
      [],
    );

    close();
    expect(manager.isThreadSubscribed(PEER_A, THREAD)).toBe(false);
    expect(transport.requests.at(-1)).toEqual({
      method: ORCHESTRATION_WS_METHODS.unsubscribeThread,
      params: { threadId: THREAD },
    });
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(8, "after close"),
    } satisfies OrchestrationThreadStreamItem);
    expect(peerThreadMessages(PEER_A)).toEqual(["early", "late"]);

    manager.openThread(PEER_A, THREAD);
    expect(transport.requests.at(-1)).toEqual({
      method: ORCHESTRATION_WS_METHODS.subscribeThread,
      params: { threadId: THREAD, afterSequence: 7, batchReplay: true },
    });
  });

  it("drops a cursor whose detail left the store", () => {
    manager.syncOnlinePeers([PEER_A]);
    const close = manager.openThread(PEER_A, THREAD);
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(5));
    close();
    useStore.getState().evictEnvironmentThreadDetail({ environmentId: PEER_A, threadId: THREAD });

    manager.openThread(PEER_A, THREAD);
    expect(latest(PEER_A).requests.at(-1)).toEqual({
      method: ORCHESTRATION_WS_METHODS.subscribeThread,
      params: { threadId: THREAD },
    });
  });

  it("cancels streams when a peer goes offline and resumes the open thread on return", () => {
    manager.syncOnlinePeers([PEER_A]);
    manager.openThread(PEER_A, THREAD);
    const first = latest(PEER_A);
    first.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(4));

    manager.syncOnlinePeers([]);
    expect(manager.isPeerSubscribed(PEER_A)).toBe(false);
    expect(first.requests.map((request) => request.method).slice(-2)).toEqual([
      ORCHESTRATION_WS_METHODS.unsubscribeThread,
      ORCHESTRATION_WS_METHODS.unsubscribeShell,
    ]);
    expect(first.listenerCount(ORCHESTRATION_WS_CHANNELS.shellEvent)).toBe(0);
    expect(first.listenerCount(ORCHESTRATION_WS_CHANNELS.threadEvent)).toBe(0);
    expect(first.disposed).toBe(true);

    manager.syncOnlinePeers([PEER_A]);
    const second = latest(PEER_A);
    expect(second).not.toBe(first);
    expect(second.requests).toEqual([
      { method: ORCHESTRATION_WS_METHODS.subscribeShell, params: { includeThreadSeen: true } },
      {
        method: ORCHESTRATION_WS_METHODS.subscribeThread,
        params: { threadId: THREAD, afterSequence: 4, batchReplay: true },
      },
    ]);
    second.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "replay",
      events: [messageSent(5, "missed while offline")],
    } satisfies OrchestrationThreadStreamItem);
    expect(peerThreadMessages(PEER_A)).toEqual(["missed while offline"]);
  });

  it("asks for a fresh snapshot when events overflow before the first one", () => {
    manager.syncOnlinePeers([PEER_A]);
    manager.openThread(PEER_A, THREAD);
    const transport = latest(PEER_A);
    for (let sequence = 1; sequence <= 4; sequence++) {
      transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
        kind: "event",
        event: messageSent(sequence, `m${sequence}`),
      } satisfies OrchestrationThreadStreamItem);
    }
    expect(transport.requests.at(-1)).toEqual({
      method: ORCHESTRATION_WS_METHODS.subscribeThread,
      params: { threadId: THREAD },
    });
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(4));
    expect(peerThreadMessages(PEER_A)).toEqual([]);
  });

  it("marks a refused thread stream failed and retries it from a fresh snapshot", async () => {
    const detailState = () =>
      selectEnvironmentState(useStore.getState(), PEER_A).threadDetailSyncById?.[THREAD];
    manager.syncOnlinePeers([PEER_A]);
    const transport = latest(PEER_A);
    // A resumable cursor first, so the retry has one to drop.
    const close = manager.openThread(PEER_A, THREAD);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(5));
    close();

    transport.rejecting.add(ORCHESTRATION_WS_METHODS.subscribeThread);
    manager.openThread(PEER_A, THREAD);
    await vi.waitFor(() => expect(detailState()).toBe("failed"));
    // Only the peer partition reports the failure.
    expect(useStore.getState().threadDetailSyncById?.[THREAD]).not.toBe("failed");

    transport.rejecting.clear();
    manager.retryThread(PEER_A, THREAD);
    expect(detailState()).toBeUndefined();
    expect(transport.requests.at(-1)).toEqual({
      method: ORCHESTRATION_WS_METHODS.subscribeThread,
      params: { threadId: THREAD },
    });
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(9, "Fresh"));
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(10, "live"),
    } satisfies OrchestrationThreadStreamItem);
    expect(detailState()).toBe("synced");
    expect(peerThreadMessages(PEER_A)).toEqual(["live"]);
  });

  it("ignores a refusal that arrives after the thread closed", async () => {
    manager.syncOnlinePeers([PEER_A]);
    const transport = latest(PEER_A);
    transport.rejecting.add(ORCHESTRATION_WS_METHODS.subscribeThread);
    const close = manager.openThread(PEER_A, THREAD);
    close();
    // Let the rejection settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      selectEnvironmentState(useStore.getState(), PEER_A).threadDetailSyncById?.[THREAD],
    ).toBeUndefined();
    // Retrying a thread that is no longer open sends nothing.
    const sent = transport.requests.length;
    manager.retryThread(PEER_A, THREAD);
    expect(transport.requests).toHaveLength(sent);
  });

  it("rebuilds a reconnect from the peer's cursor and never resends commands", () => {
    manager.syncOnlinePeers([PEER_A]);
    manager.openThread(PEER_A, THREAD);
    const transport = latest(PEER_A);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(4));
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(5, "before the drop"),
    } satisfies OrchestrationThreadStreamItem);
    const sentBefore = transport.requests.length;

    // The relay drops and comes back: the transport restarts its own streams.
    transport.setState("closed");
    transport.setState("connecting");
    expect(manager.buildThreadSubscribeInput(PEER_A, THREAD)).toEqual({
      threadId: THREAD,
      afterSequence: 5,
      batchReplay: true,
    });
    transport.setState("open");
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "replay",
      events: [messageSent(5, "before the drop"), messageSent(6, "while away")],
    } satisfies OrchestrationThreadStreamItem);

    expect(peerThreadMessages(PEER_A)).toEqual(["before the drop", "while away"]);
    // Building the input is not a request: nothing was sent, let alone a command.
    expect(transport.requests).toHaveLength(sentBefore);
    expect(transportStates.filter(([id]) => id === PEER_A).map(([, state]) => state)).toEqual([
      "connecting",
      "closed",
      "connecting",
      "open",
    ]);
  });

  it("asks for a full snapshot of a thread it does not hold", () => {
    expect(manager.buildThreadSubscribeInput(PEER_A, THREAD)).toEqual({ threadId: THREAD });
  });

  it("keeps the cached thread, approvals included, while the peer is away", () => {
    manager.syncOnlinePeers([PEER_A]);
    manager.openThread(PEER_A, THREAD);
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(4));
    latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(5, "kept"),
    } satisfies OrchestrationThreadStreamItem);
    const detailBefore = createThreadRefSelector({ environmentId: PEER_A, threadId: THREAD })(
      useStore.getState(),
    );

    manager.syncOnlinePeers([]);
    expect(transportStates.at(-1)).toEqual([PEER_A, null]);
    expect(
      createThreadRefSelector({ environmentId: PEER_A, threadId: THREAD })(useStore.getState()),
    ).toBe(detailBefore);
    expect(peerThreadMessages(PEER_A)).toEqual(["kept"]);
  });

  it("buffers new sidebar updates after a peer restarts with a lower sequence", () => {
    manager.syncOnlinePeers([PEER_A]);
    const transport = latest(PEER_A);
    const snapshot = makeShellSnapshot(makeReadModelThread({ id: THREAD, title: "Previous" }));
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "snapshot",
      snapshot: { ...snapshot, snapshotSequence: 50 },
    });
    const restarted = makeShellSnapshot(makeReadModelThread({ id: THREAD, title: "Restarted" }));
    const first = {
      kind: "snapshot",
      snapshot: { ...restarted, snapshotSequence: 1 },
    } satisfies OrchestrationShellStreamItem;
    const state = () => selectEnvironmentState(useStore.getState(), PEER_A);
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, first);
    expect(state().threadShellById?.[THREAD]?.title).toBe("Previous");
    manager.resetPeerCursors(PEER_A);
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "thread-upserted",
      sequence: 2,
      thread: { ...snapshot.threads[0]!, title: "After restart" },
    } satisfies OrchestrationShellStreamItem);
    expect(state().threadShellById?.[THREAD]?.title).toBe("Previous");
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, first);
    expect(state().shellSnapshotSequence).toBe(1);
    expect(state().threadShellById?.[THREAD]?.title).toBe("After restart");
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, first);
    expect(state().threadShellById?.[THREAD]?.title).toBe("After restart");
  });

  it("drops the peer's cursors when its server instance changes", () => {
    manager.syncOnlinePeers([PEER_A]);
    manager.openThread(PEER_A, THREAD);
    const transport = latest(PEER_A);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(9));

    manager.resetPeerCursors(PEER_A);
    expect(manager.buildThreadSubscribeInput(PEER_A, THREAD)).toEqual({ threadId: THREAD });
    // The new journal's events wait for its snapshot instead of landing on the old detail.
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(2, "new journal"),
    } satisfies OrchestrationThreadStreamItem);
    expect(peerThreadMessages(PEER_A)).toEqual([]);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(1));
    expect(peerThreadMessages(PEER_A)).toEqual(["new journal"]);
  });

  it("leaves no listeners or transports behind after dispose", () => {
    manager.syncOnlinePeers([PEER_A, PEER_B]);
    manager.openThread(PEER_A, THREAD);
    manager.openThread(PEER_A, THREAD);
    manager.dispose();
    for (const environmentId of [PEER_A, PEER_B]) {
      const transport = latest(environmentId);
      expect(transport.listenerCount(ORCHESTRATION_WS_CHANNELS.shellEvent)).toBe(0);
      expect(transport.listenerCount(ORCHESTRATION_WS_CHANNELS.threadEvent)).toBe(0);
      expect(transport.disposed).toBe(true);
    }
    manager.syncOnlinePeers([PEER_A]);
    expect(transports.get(PEER_A)).toHaveLength(1);
  });
  describe("catch-up watchdog", () => {
    const GRACE_MS = 3_000;
    const subscribeThreadRequests = () =>
      latest(PEER_A).requests.filter(
        (request) => request.method === ORCHESTRATION_WS_METHODS.subscribeThread,
      );
    const shellUpsert = (sequence: number): OrchestrationShellStreamItem => ({
      kind: "thread-upserted",
      sequence,
      thread: makeShellSnapshot(makeReadModelThread({ id: THREAD })).threads[0]!,
    });

    function openAt(detailSequence: number): () => void {
      vi.useFakeTimers();
      manager.syncOnlinePeers([PEER_A]);
      const release = manager.openThread(PEER_A, THREAD);
      const transport = latest(PEER_A);
      transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
        kind: "snapshot",
        snapshot: {
          ...makeShellSnapshot(makeReadModelThread({ id: THREAD })),
          snapshotSequence: 5,
        },
      } satisfies OrchestrationShellStreamItem);
      transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(detailSequence));
      return release;
    }

    it("resumes the thread from its cursor once shell sequences stay ahead of its detail", async () => {
      openAt(10);
      expect(subscribeThreadRequests()).toHaveLength(1);

      latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, shellUpsert(14));
      await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
      expect(subscribeThreadRequests()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(subscribeThreadRequests()).toHaveLength(2);
      expect(subscribeThreadRequests()[1]?.params).toEqual({
        threadId: THREAD,
        afterSequence: 10,
        batchReplay: true,
      });

      // The gap arrives as one replay and the thread is current again.
      latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
        kind: "replay",
        events: [messageSent(14, "missed")],
      } satisfies OrchestrationThreadStreamItem);
      expect(peerThreadMessages(PEER_A)).toEqual(["missed"]);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(subscribeThreadRequests()).toHaveLength(2);
    });

    it("sends nothing extra while the detail stream keeps up", async () => {
      openAt(10);
      const transport = latest(PEER_A);

      for (const sequence of [11, 12, 13]) {
        transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, shellUpsert(sequence));
        await vi.advanceTimersByTimeAsync(500);
        transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
          kind: "event",
          event: messageSent(sequence, `m${sequence}`),
        } satisfies OrchestrationThreadStreamItem);
      }
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(subscribeThreadRequests()).toHaveLength(1);
    });

    it("asks once for events no detail stream carries instead of polling", async () => {
      openAt(10);
      latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, shellUpsert(14));

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(subscribeThreadRequests()).toHaveLength(2);
    });

    it("grows the wait between catch-ups that change nothing as new shell events arrive", async () => {
      openAt(10);
      const transport = latest(PEER_A);
      const firings: number[] = [];
      let sequence = 10;
      for (let elapsed = 0; elapsed < 5 * 60_000; elapsed += 1_000) {
        sequence += 1;
        transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, shellUpsert(sequence));
        const before = subscribeThreadRequests().length;
        await vi.advanceTimersByTimeAsync(1_000);
        if (subscribeThreadRequests().length > before) firings.push(elapsed);
      }

      const gaps = firings.slice(1).map((at, index) => at - firings[index]!);
      expect(gaps.length).toBeGreaterThan(2);
      for (let index = 1; index < gaps.length; index += 1) {
        expect(gaps[index]!).toBeGreaterThanOrEqual(gaps[index - 1]!);
      }
      expect(subscribeThreadRequests().length).toBeLessThan(15);
    });

    it("cancels a pending catch-up when the thread closes", async () => {
      const release = openAt(10);
      latest(PEER_A).push(ORCHESTRATION_WS_CHANNELS.shellEvent, shellUpsert(14));
      release();

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(subscribeThreadRequests()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("resumes open threads when asked, at most once in a short while", async () => {
      openAt(10);

      manager.catchUpOpenThreads();
      manager.catchUpOpenThreads();
      expect(subscribeThreadRequests()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(6_000);
      manager.catchUpOpenThreads();
      expect(subscribeThreadRequests()).toHaveLength(3);
    });
  });
});
