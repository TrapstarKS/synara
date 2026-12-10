import {
  EnvironmentId,
  MessageId,
  ORCHESTRATION_WS_CHANNELS,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  type OrchestrationEvent,
  type OrchestrationSessionStatus,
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
  makeState,
  makeThread,
} from "../../storeTestFixtures";
import { createPeerEnvironmentApi, type EnvironmentTransport } from "./environmentApi";
import { registerLocalEnvironment, resetEnvironmentRegistry } from "./environmentRegistry";
import { appPeerSubscriptionStore } from "./PeerEnvironmentSubscriptions";
import type { WsTransportState } from "../../wsTransportEvents";
import { PeerSubscriptionManager } from "./peerSubscriptions";
import { PeerConnectionTracker, type PeerConnectionClock } from "./peerConnectionState";
import {
  isPeerThreadPaused,
  selectPausedPeerThreadIds,
  selectPeerThreadSession,
} from "./peerThreadPause";

const LOCAL = EnvironmentId.makeUnsafe("env-local");
const PEER_A = EnvironmentId.makeUnsafe("env-peer-a");
const THREAD = ThreadId.makeUnsafe("thread-1");

interface FakeTransport extends EnvironmentTransport {
  readonly requests: Array<{ method: string; params: unknown }>;
  listenerCount(channel: string): number;
  push(channel: string, data: unknown): void;
  setState(state: WsTransportState): void;
  disposed: boolean;
}

function createFakeTransport(): FakeTransport {
  const listeners = new Map<string, Set<(message: unknown) => void>>();
  const stateListeners = new Set<(state: WsTransportState) => void>();
  let state: WsTransportState = "connecting";
  const requests: Array<{ method: string; params: unknown }> = [];
  const transport: FakeTransport = {
    requests,
    disposed: false,
    listenerCount: (channel) => listeners.get(channel)?.size ?? 0,
    push: (channel, data) => {
      for (const listener of listeners.get(channel) ?? []) {
        listener({ type: "push", sequence: 1, channel, data });
      }
    },
    request: ((method: string, params: unknown) => {
      requests.push({ method, params });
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
  status: OrchestrationSessionStatus,
): OrchestrationThreadStreamItem => ({
  kind: "snapshot",
  snapshot: {
    snapshotSequence,
    thread: makeReadModelThread({
      id: THREAD,
      session: {
        threadId: THREAD,
        status,
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: "2026-02-27T00:00:00.000Z",
      },
    }),
  },
});

/** A clock the test moves by hand. */
function createControlledClock() {
  let now = 1_000;
  const timers = new Map<number, { at: number; callback: () => void }>();
  let nextId = 1;
  const clock: PeerConnectionClock & { advance(ms: number): void } = {
    now: () => now,
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { at: now + delayMs, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .toSorted((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
  };
  return clock;
}

describe("peer thread pause (#431)", () => {
  let transports: FakeTransport[];
  let manager: PeerSubscriptionManager;
  let tracker: PeerConnectionTracker;
  let clock: ReturnType<typeof createControlledClock>;

  const latest = (): FakeTransport => {
    const transport = transports.at(-1);
    if (!transport) throw new Error("no transport");
    return transport;
  };
  const peerPartition = () => selectEnvironmentState(useStore.getState(), PEER_A);
  const paused = () =>
    isPeerThreadPaused(tracker.get(PEER_A), selectPeerThreadSession(peerPartition(), THREAD));
  const peerThreadMessages = () =>
    createThreadRefSelector({ environmentId: PEER_A, threadId: THREAD })(
      useStore.getState(),
    )?.messages.map((message) => message.text);
  const allRequests = () => transports.flatMap((transport) => transport.requests);

  beforeEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    registerLocalEnvironment(LOCAL);
    useStore.setState(makeState(makeThread({ id: THREAD, title: "Local" })));
    transports = [];
    clock = createControlledClock();
    tracker = new PeerConnectionTracker({ clock });
    const api = createPeerEnvironmentApi(PEER_A, () => {
      const transport = createFakeTransport();
      transports.push(transport);
      return transport;
    });
    manager = new PeerSubscriptionManager({
      getApi: () => api,
      store: appPeerSubscriptionStore,
      onTransportState: (environmentId, state) => tracker.observeTransport(environmentId, state),
    });
  });

  afterEach(() => {
    manager.dispose();
    tracker.dispose();
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    vi.restoreAllMocks();
  });

  /** Peer online with the open thread running at sequence 5. */
  const startRunningThread = () => {
    tracker.syncPeers([{ environmentId: PEER_A, link: "online" }]);
    manager.syncOnlinePeers([PEER_A]);
    manager.openThread(PEER_A, THREAD);
    latest().setState("open");
    latest().push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(4, "running"));
    latest().push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: messageSent(5, "before sleep"),
    } satisfies OrchestrationThreadStreamItem);
  };

  /** The heartbeat loses the peer and the stream goes with it. */
  const peerSleeps = () => {
    tracker.syncPeers([{ environmentId: PEER_A, link: "offline" }]);
    manager.syncOnlinePeers([]);
  };

  it("peer offline marks running threads paused", () => {
    startRunningThread();
    expect(tracker.get(PEER_A)).toBe("online");
    expect(paused()).toBe(false);

    peerSleeps();
    // Within the heartbeat deadline the peer is only reconnecting: not paused yet.
    expect(tracker.get(PEER_A)).toBe("reconnecting");
    expect(paused()).toBe(false);

    clock.advance(15_000);
    expect(tracker.get(PEER_A)).toBe("offline");
    expect(paused()).toBe(true);
    expect(selectPausedPeerThreadIds(peerPartition(), tracker.get(PEER_A))).toEqual([THREAD]);
    // The cached thread stays as it was; the pause is only derived.
    expect(peerThreadMessages()).toEqual(["before sleep"]);
  });

  it("does not pause an idle thread or an online peer", () => {
    expect(isPeerThreadPaused("offline", null)).toBe(false);
    startRunningThread();
    latest().push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(6, "ready"));
    peerSleeps();
    clock.advance(15_000);
    expect(paused()).toBe(false);
    expect(selectPausedPeerThreadIds(peerPartition(), "offline")).toEqual([]);
    expect(selectPausedPeerThreadIds(peerPartition(), "online")).toEqual([]);
  });

  it("resume does not resend", () => {
    startRunningThread();
    peerSleeps();
    clock.advance(15_000);
    expect(paused()).toBe(true);
    const sleeping = transports.length;

    // The computer wakes: the link comes back and the peer stream is re-subscribed.
    tracker.syncPeers([{ environmentId: PEER_A, link: "online" }]);
    manager.syncOnlinePeers([PEER_A]);
    expect(transports).toHaveLength(sleeping + 1);
    latest().setState("open");
    expect(tracker.get(PEER_A)).toBe("online");
    expect(paused()).toBe(false);

    // Only subscriptions go out, from the peer's cursor; no command is dispatched.
    expect(latest().requests).toEqual([
      { method: ORCHESTRATION_WS_METHODS.subscribeShell, params: { includeThreadSeen: true } },
      {
        method: ORCHESTRATION_WS_METHODS.subscribeThread,
        params: { threadId: THREAD, afterSequence: 5, batchReplay: true },
      },
    ]);
    expect(allRequests().map((request) => request.method)).not.toContain(
      ORCHESTRATION_WS_METHODS.dispatchCommand,
    );

    // The real state replaces the pause, and replayed messages are not duplicated.
    latest().push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "replay",
      events: [messageSent(5, "before sleep"), messageSent(6, "after wake")],
    } satisfies OrchestrationThreadStreamItem);
    expect(peerThreadMessages()).toEqual(["before sleep", "after wake"]);
    latest().push(ORCHESTRATION_WS_CHANNELS.threadEvent, threadSnapshot(7, "ready"));
    expect(selectPeerThreadSession(peerPartition(), THREAD)?.orchestrationStatus).toBe("ready");
    expect(paused()).toBe(false);
  });
});
