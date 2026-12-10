// FILE: useSubagentStripSource.peer.test.tsx
// Purpose: A thread of another paired computer lists its subagents from that computer's store
//          partition (status, model, effort) and keeps their streams open through the peer
//          subscription manager, never through this window's own retained subscriptions.
// Layer: Hook test

import { EnvironmentId, ThreadId, TurnId } from "@synara/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { localSubagentThreadId } from "../ChatView.selectors";
import { makeActivity, makeState, makeThread } from "../../storeTestFixtures";
import { useStore } from "../../store";
import {
  getRetainedThreadDetailIdsSnapshot,
  resetRetainedThreadDetailSubscriptionsForTests,
} from "../../threadDetailSubscriptionRetention";
import type { AppState } from "../../storeState";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const hoisted = vi.hoisted(() => ({
  api: { kind: "local", environmentId: null } as { kind: string; environmentId: string | null },
  effects: [] as Array<() => void | (() => void)>,
  openThread: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => hoisted.effects.push(effect),
}));
vi.mock("~/lib/peers/EnvironmentApiProvider", () => ({ useEnvironmentApi: () => hoisted.api }));
vi.mock("~/lib/peers/PeerEnvironmentSubscriptions", () => ({
  getPeerSubscriptionManager: () => ({ openThread: hoisted.openThread }),
}));
// SSR reads Zustand's initial snapshot; read the current store so each render sees the seeded state.
vi.mock("../../store", async (original) => {
  const actual = await original<typeof import("../../store")>();
  return {
    ...actual,
    useStore: Object.assign(
      (selector: (state: AppState) => unknown) => selector(actual.useStore.getState()),
      actual.useStore,
    ),
  };
});

import { useThreadSubagentRoster } from "./useSubagentStripSource";

const initialState = useStore.getState();
const cleanups: Array<() => void> = [];
const session = {
  provider: "claudeAgent" as const,
  status: "ready" as const,
  orchestrationStatus: "running" as const,
  createdAt: "2026-10-10T10:00:00.000Z",
  updatedAt: "2026-10-10T10:00:00.000Z",
};

function mergeStates(states: ReadonlyArray<AppState>): AppState {
  const merged = { ...states[0] } as AppState;
  for (const key of Object.keys(merged) as Array<keyof AppState>) {
    if (key === "threadIds") merged.threadIds = states.flatMap((state) => state.threadIds ?? []);
    else if (key.endsWith("ById") || key.endsWith("ByThreadId")) {
      Object.assign(merged, { [key]: Object.assign({}, ...states.map((state) => state[key])) });
    }
  }
  return merged;
}

const parentId = ThreadId.makeUnsafe("parent-peer-roster");
const runningId = localSubagentThreadId(parentId, "running-child");
const doneId = localSubagentThreadId(parentId, "done-child");

function buildThreadState(): AppState {
  const parent = makeThread({
    id: parentId,
    session,
    activities: ["running-child", "done-child"].map((receiver) =>
      makeActivity({
        id: `launch-${receiver}`,
        kind: "tool.completed",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            toolCallId: `launch-${receiver}`,
            toolName: "spawn_agent",
            receiverThreadId: receiver,
            agentStates: { [receiver]: { status: "running" } },
          },
        },
      }),
    ),
  });
  const running = makeThread({
    id: runningId,
    parentThreadId: parentId,
    modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
    session: { ...session, status: "running" },
  });
  const done = makeThread({
    id: doneId,
    parentThreadId: parentId,
    modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
    session,
    latestTurn: {
      turnId: TurnId.makeUnsafe("done-turn"),
      state: "completed",
      requestedAt: session.createdAt,
      startedAt: session.createdAt,
      completedAt: "2026-10-10T10:01:00.000Z",
      assistantMessageId: null,
    },
  });
  return mergeStates([parent, running, done].map(makeState));
}

function renderRoster() {
  let result: ReturnType<typeof useThreadSubagentRoster> | undefined;
  function Probe() {
    result = useThreadSubagentRoster(parentId);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  for (const effect of hoisted.effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  return result!;
}

describe("useThreadSubagentRoster in a peer chat", () => {
  beforeEach(() => {
    hoisted.api = { kind: "peer", environmentId: PEER };
    hoisted.openThread.mockReset();
    hoisted.openThread.mockReturnValue(() => undefined);
  });
  afterEach(() => {
    cleanups.splice(0).forEach((cleanup) => cleanup());
    hoisted.effects.length = 0;
    resetRetainedThreadDetailSubscriptionsForTests();
    useStore.setState(initialState, true);
    hoisted.api = { kind: "local", environmentId: null };
  });

  it("splits running and done subagents from the peer partition", () => {
    useStore.setState({
      ...initialState,
      peerStateByEnvironmentId: { [PEER]: buildThreadState() },
    } as AppState);

    const { roster } = renderRoster();

    expect(roster.active.map((item) => item.threadId)).toEqual([runningId]);
    expect(roster.active[0]?.statusKind).toBe("running");
    expect(roster.active[0]?.modelLabel).toBeTruthy();
    expect(roster.previous.map((item) => item.threadId)).toEqual([doneId]);
    expect(roster.previous[0]?.isActive).toBe(false);
  });

  it("keeps running subagent streams on the peer manager, not on this window", () => {
    useStore.setState({
      ...initialState,
      peerStateByEnvironmentId: { [PEER]: buildThreadState() },
    } as AppState);

    renderRoster();

    expect(hoisted.openThread).toHaveBeenCalledWith(PEER, runningId);
    expect(getRetainedThreadDetailIdsSnapshot()).toEqual([]);
  });

  it("does not read this computer's threads for a peer chat", () => {
    useStore.setState({ ...initialState, ...buildThreadState() } as AppState);

    const { roster } = renderRoster();

    expect(roster.active).toEqual([]);
    expect(roster.previous.every((item) => item.statusKind !== "running")).toBe(true);
    expect(hoisted.openThread).not.toHaveBeenCalled();
  });

  it("keeps using this window's own store and retention for a local chat", () => {
    hoisted.api = { kind: "local", environmentId: null };
    useStore.setState({ ...initialState, ...buildThreadState() } as AppState);

    const { roster } = renderRoster();

    expect(roster.active.map((item) => item.threadId)).toEqual([runningId]);
    expect(hoisted.openThread).not.toHaveBeenCalled();
    expect(getRetainedThreadDetailIdsSnapshot()).toContain(runningId);
  });
});
