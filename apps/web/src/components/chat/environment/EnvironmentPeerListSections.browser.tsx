// FILE: EnvironmentPeerListSections.browser.tsx
// Purpose: Browser tests for the Environment panel lists of a thread on another paired
//          computer: the same Subagents rows the owner shows (status, model, tool, tokens)
//          from the peer's store partition, read-only, opening a subagent on that computer.
// Layer: Vitest browser tests

import "../../../index.css";

import { EnvironmentId, ThreadId, TurnId } from "@synara/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render } from "vitest-browser-react";

import { useStore } from "../../../store";
import type { AppState } from "../../../storeState";
import { makeActivity, makeState, makeThread } from "../../../storeTestFixtures";
import { localSubagentThreadId } from "../../ChatView.selectors";

const PEER = EnvironmentId.makeUnsafe("env-peer");
vi.mock("~/lib/peers/EnvironmentApiProvider", () => ({
  useEnvironmentApi: () => ({ kind: "peer", environmentId: "env-peer" }),
}));
vi.mock("~/lib/peers/PeerEnvironmentSubscriptions", () => ({
  getPeerSubscriptionManager: () => ({ openThread: () => () => undefined }),
}));

import { EnvironmentPeerSubagentsSection } from "./EnvironmentPeerListSections";

const parentId = ThreadId.makeUnsafe("peer-parent");
const runningId = localSubagentThreadId(parentId, "scout");
const doneId = localSubagentThreadId(parentId, "icons");
const session = {
  provider: "claudeAgent" as const,
  status: "ready" as const,
  orchestrationStatus: "running" as const,
  createdAt: "2026-10-10T10:00:00.000Z",
  updatedAt: "2026-10-10T10:00:00.000Z",
};

function seedPeerPartition() {
  const parent = makeThread({
    id: parentId,
    session,
    activities: ["scout", "icons"].map((receiver) =>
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
    title: "Scout the repo",
    modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
    session: { ...session, status: "running" },
  });
  const done = makeThread({
    id: doneId,
    parentThreadId: parentId,
    title: "Draw icons",
    modelSelection: { provider: "claudeAgent", model: "claude-sonnet-4-6" },
    session,
    latestTurn: {
      turnId: TurnId.makeUnsafe("icons-turn"),
      state: "completed",
      requestedAt: session.createdAt,
      startedAt: session.createdAt,
      completedAt: "2026-10-10T10:01:00.000Z",
      assistantMessageId: null,
    },
  });
  const states = [parent, running, done].map(makeState);
  const merged = { ...states[0] } as AppState;
  for (const key of Object.keys(merged) as Array<keyof AppState>) {
    if (key === "threadIds") merged.threadIds = states.flatMap((state) => state.threadIds ?? []);
    else if (key.endsWith("ById") || key.endsWith("ByThreadId")) {
      Object.assign(merged, { [key]: Object.assign({}, ...states.map((state) => state[key])) });
    }
  }
  useStore.setState({ peerStateByEnvironmentId: { [PEER]: merged } } as Partial<AppState>);
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState(), true);
});

afterEach(async () => {
  await cleanup();
  useStore.setState(useStore.getInitialState(), true);
  vi.restoreAllMocks();
});

it("renders nothing while the peer thread has no subagents", async () => {
  const screen = await render(
    <EnvironmentPeerSubagentsSection threadId={parentId} onOpenThread={vi.fn()} />,
  );
  expect(
    screen.container.querySelector('[data-testid="environment-peer-subagents-section"]'),
  ).toBeNull();
});

it("lists running and done subagents read-only and opens one", async () => {
  seedPeerPartition();
  const onOpenThread = vi.fn();
  const screen = await render(
    <div className="w-72">
      <EnvironmentPeerSubagentsSection threadId={parentId} onOpenThread={onOpenThread} />
    </div>,
  );

  const section = screen.getByTestId("environment-peer-subagents-section");
  await expect.element(section).toBeVisible();
  await expect.element(section).toHaveTextContent("1 running");
  await expect.element(section).toHaveTextContent("Active · 1");
  await expect.element(section).toHaveTextContent("Done · 1");
  await expect.element(section).toHaveTextContent("Running");
  expect(section.element().querySelector("[aria-label^='Stop subagent']")).toBeNull();
  expect(section.element().querySelector("[aria-label*='in background']")).toBeNull();

  await screen.getByTestId("subagents-pane-active-row").click();
  expect(onOpenThread).toHaveBeenCalledWith(runningId);
});
