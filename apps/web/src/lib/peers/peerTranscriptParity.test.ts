import {
  EnvironmentId,
  MessageId,
  ORCHESTRATION_WS_CHANNELS,
  ThreadId,
  TurnId,
  type OrchestrationEvent,
  type OrchestrationThreadStreamItem,
} from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../wsTransport", () => ({
  WsTransport: vi.fn(),
  rawSocketUrl: () => "ws://127.0.0.1:58091/ws?client=test",
}));

import { createThreadRefSelector, useStore } from "../../store";
import { deriveWorkLogEntries, hasLiveLatestTurn } from "../../session-logic";
import {
  makeActivity,
  makeDomainEvent,
  makeReadModelThread,
  makeShellSnapshot,
  makeState,
  makeThread,
} from "../../storeTestFixtures";
import { createPeerEnvironmentApi, type EnvironmentTransport } from "./environmentApi";
import { registerLocalEnvironment, resetEnvironmentRegistry } from "./environmentRegistry";
import { appPeerSubscriptionStore } from "./PeerEnvironmentSubscriptions";
import { PeerSubscriptionManager } from "./peerSubscriptions";

const PEER = EnvironmentId.makeUnsafe("env-peer-a");
const THREAD = ThreadId.makeUnsafe("thread-1");
const TURN = TurnId.makeUnsafe("turn-1");

const at = (n: number) => `2026-12-10T12:00:${String(n).padStart(2, "0")}.000Z`;

function activityEvent(
  sequence: number,
  activity: ReturnType<typeof makeActivity>,
): OrchestrationEvent {
  return makeDomainEvent("thread.activity-appended", { threadId: THREAD, activity }, { sequence });
}

// A running Claude turn: a command, Synara MCP tools (one failed), generic tools, an approval.
const activities = [
  makeActivity({
    id: "cmd-1",
    turnId: TURN,
    createdAt: at(1),
    kind: "tool.started",
    summary: "Ran command",
    payload: {
      itemType: "command_execution",
      status: "inProgress",
      title: "Ran command",
      data: { toolCallId: "c1", toolName: "Bash", command: "ls" },
    },
  }),
  makeActivity({
    id: "cmd-1-done",
    turnId: TURN,
    createdAt: at(2),
    kind: "tool.completed",
    summary: "Ran command",
    payload: {
      itemType: "command_execution",
      status: "completed",
      title: "Ran command",
      data: { toolCallId: "c1", toolName: "Bash", command: "ls" },
    },
  }),
  makeActivity({
    id: "mcp-1",
    turnId: TURN,
    createdAt: at(3),
    kind: "tool.started",
    summary: "Synara list projects",
    payload: {
      itemType: "mcp_tool_call",
      status: "inProgress",
      title: "Synara list projects",
      data: { toolCallId: "m1", toolName: "mcp__synara__synara_list_projects" },
    },
  }),
  makeActivity({
    id: "mcp-1-done",
    turnId: TURN,
    createdAt: at(4),
    kind: "tool.completed",
    summary: "Synara list projects",
    payload: {
      itemType: "mcp_tool_call",
      status: "failed",
      title: "Synara list projects",
      data: { toolCallId: "m1", toolName: "mcp__synara__synara_list_projects" },
    },
  }),
  makeActivity({
    id: "appr-req",
    turnId: TURN,
    createdAt: at(5),
    kind: "approval.requested",
    summary: "Command approval requested",
    payload: { requestId: "r1", requestKind: "command", detail: "rm x" },
  }),
  makeActivity({
    id: "appr-res",
    turnId: TURN,
    createdAt: at(6),
    kind: "approval.resolved",
    summary: "Approval resolved",
    payload: { requestId: "r1", requestKind: "command", decision: "accept" },
  }),
];

function makeTransport() {
  const listeners = new Map<string, Set<(m: unknown) => void>>();
  const transport: EnvironmentTransport = {
    request: (() => Promise.resolve(undefined)) as EnvironmentTransport["request"],
    subscribe: ((channel: string, l: (m: unknown) => void) => {
      const set = listeners.get(channel) ?? new Set();
      listeners.set(channel, set);
      set.add(l);
      return () => set.delete(l);
    }) as unknown as EnvironmentTransport["subscribe"],
    onStateChange: (() => () => undefined) as EnvironmentTransport["onStateChange"],
    getState: (() => "open") as EnvironmentTransport["getState"],
    dispose: async () => undefined,
  };
  return {
    transport,
    push: (channel: string, data: unknown) => {
      for (const l of listeners.get(channel) ?? []) l({ type: "push", sequence: 1, channel, data });
    },
  };
}

describe("peer transcript parity", () => {
  let transport: ReturnType<typeof makeTransport>;
  let manager: PeerSubscriptionManager;

  beforeEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    registerLocalEnvironment(EnvironmentId.makeUnsafe("env-local"));
    useStore.setState(makeState(makeThread({ id: THREAD })));
    transport = makeTransport();
    const api = createPeerEnvironmentApi(PEER, () => transport.transport);
    manager = new PeerSubscriptionManager({ getApi: () => api, store: appPeerSubscriptionStore });
  });
  afterEach(() => {
    manager.dispose();
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
  });

  it("shows the same work log as the owner for snapshot + live activity events", () => {
    manager.syncOnlinePeers([PEER]);
    manager.openThread(PEER, THREAD);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 10,
        thread: makeReadModelThread({ id: THREAD, activities: activities.slice(0, 2) }),
      },
    } satisfies OrchestrationThreadStreamItem);
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "replay",
      events: activities.slice(2).map((a, i) => activityEvent(11 + i, a)),
    } satisfies OrchestrationThreadStreamItem);

    const peerThread = createThreadRefSelector({ environmentId: PEER, threadId: THREAD })(
      useStore.getState(),
    )!;
    const entries = deriveWorkLogEntries(peerThread.activities, TURN, {
      visibleTurnIds: new Set([TURN]),
    });
    const local = deriveWorkLogEntries(activities, TURN, { visibleTurnIds: new Set([TURN]) });
    expect(peerThread.activities.map((a) => a.id)).toEqual(activities.map((a) => a.id));
    expect(entries.map((e) => e.label)).toEqual(local.map((e) => e.label));
  });
});

// A turn the owner started before this window opened the thread: the detail snapshot already
// carries it running, with tool activities but no assistant text yet.
const OLD_TURN = TurnId.makeUnsafe("turn-0");
const at2 = (n: number) => `2026-12-10T12:01:${String(n).padStart(2, "0")}.000Z`;
const previousTurn = {
  turnId: OLD_TURN,
  state: "completed" as const,
  requestedAt: at(0),
  startedAt: at(0),
  completedAt: at(1),
  assistantMessageId: MessageId.makeUnsafe("assistant-0"),
};
const runningTurn = {
  turnId: TURN,
  state: "running" as const,
  requestedAt: at2(0),
  startedAt: at2(1),
  completedAt: null,
  assistantMessageId: null,
};
const session = (status: "ready" | "running" | "interrupted", updatedAt: string) => ({
  threadId: THREAD,
  status,
  providerName: "claudeAgent",
  runtimeMode: "full-access" as const,
  activeTurnId: status === "running" ? TURN : null,
  lastError: null,
  updatedAt,
});
const assistantZero = {
  id: MessageId.makeUnsafe("assistant-0"),
  role: "assistant" as const,
  text: "done",
  turnId: OLD_TURN,
  streaming: false,
  source: "native" as const,
  createdAt: at(1),
  updatedAt: at(1),
};
const userOne = {
  id: MessageId.makeUnsafe("user-1"),
  role: "user" as const,
  text: "go",
  turnId: null,
  streaming: false,
  source: "native" as const,
  createdAt: at2(0),
  updatedAt: at2(0),
};

describe("peer transcript parity with the shell stream", () => {
  let transport: ReturnType<typeof makeTransport>;
  let manager: PeerSubscriptionManager;

  const shellThread = (overrides: Parameters<typeof makeReadModelThread>[0]) =>
    makeReadModelThread({ id: THREAD, ...overrides });
  const pushShellUpsert = (
    sequence: number,
    overrides: Parameters<typeof makeReadModelThread>[0],
  ) =>
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "thread-upserted",
      sequence,
      thread: shellThread(overrides),
    });
  const peerThread = () =>
    createThreadRefSelector({ environmentId: PEER, threadId: THREAD })(useStore.getState())!;
  // The same inputs `useChatWorkLog` feeds the derivation: message turn ids plus the latest turn.
  const deriveLabels = () => {
    const thread = peerThread();
    const visibleTurnIds = new Set<TurnId>();
    for (const message of thread.messages) if (message.turnId) visibleTurnIds.add(message.turnId);
    if (thread.latestTurn) visibleTurnIds.add(thread.latestTurn.turnId);
    return deriveWorkLogEntries(thread.activities, thread.latestTurn?.turnId, {
      visibleTurnIds,
      session: thread.session,
    }).map((entry) => entry.label);
  };

  beforeEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    registerLocalEnvironment(EnvironmentId.makeUnsafe("env-local"));
    transport = makeTransport();
    const api = createPeerEnvironmentApi(PEER, () => transport.transport);
    manager = new PeerSubscriptionManager({ getApi: () => api, store: appPeerSubscriptionStore });
    manager.syncOnlinePeers([PEER]);
    manager.openThread(PEER, THREAD);
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "snapshot",
      snapshot: {
        ...makeShellSnapshot(
          shellThread({
            latestTurn: runningTurn,
            session: session("running", at2(1)),
          }),
        ),
        snapshotSequence: 20,
      },
    });
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 40,
        thread: shellThread({
          latestTurn: runningTurn,
          session: session("running", at2(1)),
          messages: [assistantZero, userOne],
          activities: activities.slice(0, 4),
        }),
      },
    } satisfies OrchestrationThreadStreamItem);
  });
  afterEach(() => {
    manager.dispose();
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
  });

  it("keeps the running turn's work log when an older shell upsert arrives after the detail", () => {
    const before = deriveLabels();
    expect(before).toEqual(["Ran command", "Synara list projects"]);

    // Triggered by an event the detail stream has already applied, but delivered later.
    pushShellUpsert(35, {
      latestTurn: previousTurn,
      session: session("running", at2(1)),
      messages: [],
    });

    expect(peerThread().latestTurn).toEqual(runningTurn);
    expect(deriveLabels()).toEqual(before);
  });

  it("stops the live turn when the owner's stop arrives before an older shell upsert", () => {
    transport.push(ORCHESTRATION_WS_CHANNELS.threadEvent, {
      kind: "event",
      event: makeDomainEvent(
        "thread.session-set",
        { threadId: THREAD, session: session("interrupted", at2(30)) },
        { sequence: 41 },
      ),
    } satisfies OrchestrationThreadStreamItem);
    expect(hasLiveLatestTurn(peerThread().latestTurn, peerThread().session)).toBe(false);

    pushShellUpsert(38, { latestTurn: runningTurn, session: session("running", at2(1)) });

    expect(peerThread().session?.orchestrationStatus).toBe("interrupted");
    expect(hasLiveLatestTurn(peerThread().latestTurn, peerThread().session)).toBe(false);
  });

  it("still applies a shell upsert the detail stream has not reached", () => {
    pushShellUpsert(45, { latestTurn: previousTurn, session: session("interrupted", at2(40)) });

    expect(peerThread().session?.orchestrationStatus).toBe("interrupted");
    expect(peerThread().latestTurn?.turnId).toBe(OLD_TURN);
  });

  it("keeps the detail's session and turn through a shell snapshot older than the detail", () => {
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "snapshot",
      snapshot: {
        ...makeShellSnapshot(
          shellThread({ latestTurn: previousTurn, session: session("ready", at(1)) }),
        ),
        snapshotSequence: 30,
      },
    });
    // A snapshot at or below the applied shell sequence is dropped as stale before it reaches the
    // partition, so the next one must be newer than the first but still older than the detail.
    transport.push(ORCHESTRATION_WS_CHANNELS.shellEvent, {
      kind: "snapshot",
      snapshot: {
        ...makeShellSnapshot(
          shellThread({ latestTurn: previousTurn, session: session("ready", at(1)) }),
        ),
        snapshotSequence: 39,
      },
    });

    expect(peerThread().latestTurn).toEqual(runningTurn);
    expect(peerThread().session?.orchestrationStatus).toBe("running");
  });
});
