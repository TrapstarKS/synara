import { EnvironmentId, ORCHESTRATION_WS_METHODS, ThreadId } from "@synara/contracts";
import { page } from "vitest/browser";
import { beforeEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { useSubagentRunControls } from "./useSubagentRunControls";

const PEER_STATE = { marker: "peer-partition" };
const state = vi.hoisted(() => ({
  provider: "devin",
  nested: false,
  peer: false,
  dispatch: vi.fn(async (_command: unknown) => {}),
  request: vi.fn(async (_method: string, _params?: unknown) => ({ sequence: 1 })),
  readThreadFrom: vi.fn(),
}));
vi.mock("~/lib/peers/EnvironmentApiProvider", () => ({
  useEnvironmentApi: () =>
    state.peer
      ? { kind: "peer", environmentId: "env-peer", request: state.request }
      : {
          kind: "local",
          environmentId: null,
          readNativeApi: () => ({ orchestration: { dispatchCommand: state.dispatch } }),
        },
}));
vi.mock("../../store", () => ({ useStore: { getState: () => ({ marker: "local-state" }) } }));
vi.mock("../../storeState", () => ({
  selectEnvironmentState: (snapshot: unknown, environmentId: string | null) =>
    environmentId === null ? snapshot : { ...PEER_STATE, environmentId },
}));
vi.mock("../../threadDerivation", () => ({
  getThreadFromState: (snapshot: unknown, id: string) => {
    state.readThreadFrom(snapshot);
    return id === "outer-child"
      ? { id, parentThreadId: "parent", session: null, latestTurn: null }
      : {
          id: "parent",
          parentThreadId: null,
          session: { provider: state.provider, status: "ready" },
          latestTurn: null,
        };
  },
}));
vi.mock("../ChatView.selectors", () => ({
  localSubagentThreadId: (parent: string, child: string) => `subagent:${parent}:${child}`,
}));
function Controls() {
  const { stopSubagent, backgroundSubagent } = useSubagentRunControls(
    ThreadId.makeUnsafe(state.nested ? "outer-child" : "parent"),
  );
  return (
    <>
      <button onClick={() => void stopSubagent({ providerThreadId: "child-agent" })}>
        Stop child
      </button>
      <button onClick={() => void backgroundSubagent({ providerThreadId: "child-agent" })}>
        Background child
      </button>
    </>
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  state.peer = false;
  state.nested = false;
});
it.each([
  ["devin", false],
  ["devin", true],
  ["claudeAgent", false],
  ["claudeAgent", true],
] as const)(
  "stops %s children with a nested source=%s while the parent is ready",
  async (provider, nested) => {
    state.nested = nested;
    state.provider = provider;
    await render(<Controls />);
    await page.getByRole("button", { name: "Stop child" }).click();
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(
        provider === "devin"
          ? { type: "thread.task.stop", threadId: "parent", taskId: "child-agent" }
          : {
              type: "thread.turn.interrupt",
              threadId: `subagent:${nested ? "outer-child" : "parent"}:child-agent`,
            },
      ),
    );
    expect(state.request).not.toHaveBeenCalled();
  },
);

it.each([
  ["devin", { type: "thread.task.stop", threadId: "parent", taskId: "child-agent" }],
  [
    "claudeAgent",
    { type: "thread.turn.interrupt", threadId: "subagent:parent:child-agent", requestedBy: "user" },
  ],
] as const)(
  "stops a %s child of a thread on a paired computer through the relay, reading that computer's partition",
  async (provider, expected) => {
    state.peer = true;
    state.provider = provider;
    await render(<Controls />);
    await page.getByRole("button", { name: "Stop child" }).click();
    expect(state.request).toHaveBeenCalledExactlyOnceWith(
      ORCHESTRATION_WS_METHODS.dispatchCommand,
      { command: expect.objectContaining(expected) },
    );
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.readThreadFrom).toHaveBeenCalledWith(
      expect.objectContaining({ environmentId: EnvironmentId.makeUnsafe("env-peer") }),
    );
  },
);

it("sends a child of a thread on a paired computer to the background through the relay", async () => {
  state.peer = true;
  await render(<Controls />);
  await page.getByRole("button", { name: "Background child" }).click();
  expect(state.request).toHaveBeenCalledExactlyOnceWith(ORCHESTRATION_WS_METHODS.dispatchCommand, {
    command: expect.objectContaining({
      type: "thread.task.background",
      threadId: "parent",
      toolUseId: "child-agent",
    }),
  });
  expect(state.dispatch).not.toHaveBeenCalled();
});
