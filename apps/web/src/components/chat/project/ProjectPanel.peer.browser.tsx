// FILE: ProjectPanel.peer.browser.tsx
// Purpose: A paired computer's Hub opens in the same Hub panel as this computer's own, with its
//          data read through that computer's relay and every write control left out.
// Layer: Chat UI browser tests

import "~/index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  EnvironmentId,
  ProjectAgentConfig,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type ProjectAgentOverview,
} from "@synara/contracts";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { EnvironmentApiProvider } from "~/lib/peers/EnvironmentApiProvider";
import type { EnvironmentTransport } from "~/lib/peers/environmentApi";
import { useStore } from "~/store";
import { EMPTY_ENVIRONMENT_STATE } from "~/storeState";
import { makeProject } from "~/storeTestFixtures";
import type { SidebarThreadSummary } from "~/types";

const local = vi.hoisted(() => ({
  projectAgent: {
    getOverview: vi.fn(),
    listSummaries: vi.fn(async () => ({ summaries: [] })),
    listTasks: vi.fn(),
    listActivity: vi.fn(),
    listDocuments: vi.fn(),
    listThreadIndex: vi.fn(),
    subscribe: vi.fn(async () => undefined),
    unsubscribe: vi.fn(async () => undefined),
    onEvent: vi.fn(() => () => undefined),
  },
  automation: {
    list: vi.fn(async () => ({ definitions: [], runs: [] })),
    onEvent: vi.fn(() => () => undefined),
  },
}));

vi.mock("~/nativeApi", () => ({
  readNativeApi: () => local,
  ensureNativeApi: () => local,
}));

import { ProjectPanel } from "./ProjectPanel";

const PEER = EnvironmentId.makeUnsafe("env-mac");
const HUB = ProjectId.makeUnsafe("hub-mac");
const COORDINATOR = ThreadId.makeUnsafe("mac-coordinator");
const WORKER = ThreadId.makeUnsafe("mac-worker");

function summary(id: ThreadId, title: string): SidebarThreadSummary {
  return {
    id,
    projectId: HUB,
    title,
    createdAt: "2026-12-10T08:00:00.000Z",
    updatedAt: "2026-12-10T08:05:00.000Z",
    latestUserMessageAt: null,
    archivedAt: null,
    session: null,
    latestTurn: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasLiveTailWork: false,
  } as unknown as SidebarThreadSummary;
}

const overview = {
  projectId: HUB,
  configured: true,
  config: ProjectAgentConfig.makeUnsafe({
    projectId: HUB,
    coordinatorThreadId: COORDINATOR,
    coordinatorName: "Growth",
    coordinatorModelSelection: { provider: "codex", model: "gpt-5-codex" },
    limits: {
      maxConcurrentWorkers: 4,
      maxNewWorkersPerTurn: 2,
      maxWorkerCreationsPerGoal: 12,
      maxAutomaticContinuationsPerGoal: 2,
      maxRepairRoundsPerTask: 2,
    },
    captureEnabled: true,
    enabled: true,
    automationId: null,
    revision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    disabledAt: null,
  }),
  goal: { status: "active" },
  digest: null,
  linkedProjectIds: [],
  blockers: [],
  recentOutcomes: [],
  coordinatorStatus: "idle",
} as unknown as ProjectAgentOverview;

function peerTransport() {
  const request = vi.fn(async (method: string, _input?: unknown) => {
    switch (method) {
      case WS_METHODS.projectAgentGetOverview:
        return overview;
      case WS_METHODS.projectAgentListTasks:
        return { tasks: [] };
      case WS_METHODS.projectAgentListActivity:
        return { activity: [], nextCursor: null };
      case WS_METHODS.projectAgentListDocuments:
        return { documents: [] };
      case WS_METHODS.projectAgentListThreadIndex:
        return {
          threads: [
            {
              projectId: HUB,
              threadId: WORKER,
              title: "Worker on the Mac",
              excluded: false,
              archived: false,
            },
          ],
        };
      case WS_METHODS.projectAgentListSummaries:
        return {
          summaries: [
            {
              projectId: HUB,
              configured: true,
              coordinatorName: "Growth",
              coordinatorThreadId: COORDINATOR,
              coordinatorStatus: "idle",
              revision: 1,
              memberThreadIds: [WORKER],
            },
          ],
        };
      default:
        return {};
    }
  });
  const transport: EnvironmentTransport = {
    request: request as unknown as EnvironmentTransport["request"],
    subscribe: (() => () => undefined) as unknown as EnvironmentTransport["subscribe"],
    onStateChange: (() => () => undefined) as unknown as EnvironmentTransport["onStateChange"],
    getState: (() => "open") as unknown as EnvironmentTransport["getState"],
    dispose: async () => undefined,
  };
  return { transport, request };
}

let mounted: { unmount(): void | Promise<void> } | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  useStore.setState({
    projects: [],
    sidebarThreadSummaryById: {},
    threadIds: [],
    peerStateByEnvironmentId: {
      [PEER]: {
        ...EMPTY_ENVIRONMENT_STATE,
        projects: [
          makeProject({ id: HUB, kind: "group", name: "Growth", cwd: "/Users/o/hubs/growth" }),
        ],
        threadIds: [COORDINATOR, WORKER],
        sidebarThreadSummaryById: {
          [COORDINATOR]: summary(COORDINATOR, "Growth coordinator"),
          [WORKER]: summary(WORKER, "Worker on the Mac"),
        },
      },
    },
  });
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  useStore.setState({ peerStateByEnvironmentId: {} });
});

describe("ProjectPanel for a paired computer's Hub", () => {
  it("reads the Hub through that computer, opens its threads there and hides every write", async () => {
    const { transport, request } = peerTransport();
    const onOpenThread = vi.fn();
    mounted = await render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <EnvironmentApiProvider environmentId={PEER} createTransport={() => transport}>
          <ProjectPanel
            open
            variant="docked"
            projectId={HUB}
            projectName="Growth"
            workspacePath=""
            defaultModelSelection={null}
            onOpenCoordinator={vi.fn()}
            onOpenThread={onOpenThread}
            onOpenThreadSplit={vi.fn()}
            onOpenAutomation={vi.fn()}
            onClose={vi.fn()}
          />
        </EnvironmentApiProvider>
      </QueryClientProvider>,
    );

    // The coordinator row and the member thread come from that computer's data.
    await expect.element(page.getByRole("button", { name: "Open Growth" })).toBeInTheDocument();
    await expect.element(page.getByText("Worker on the Mac")).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith(WS_METHODS.projectAgentGetOverview, { projectId: HUB });
    expect(local.projectAgent.getOverview).not.toHaveBeenCalled();

    // Settings, goal control, row actions and this computer's own sections stay out.
    expect(page.getByRole("button", { name: "Hub settings" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Pause goal" }).elements()).toHaveLength(0);
    expect(page.getByText("Pull requests", { exact: true }).elements()).toHaveLength(0);
    expect(page.getByText("Automations", { exact: true }).elements()).toHaveLength(0);
    await expect.element(page.getByText("Context", { exact: true })).toBeInTheDocument();

    await page.getByText("Worker on the Mac").click();
    expect(onOpenThread).toHaveBeenCalledWith(WORKER);
    // No write was ever sent to that computer.
    const writes = request.mock.calls.filter(
      ([method]) =>
        method === WS_METHODS.projectAgentConfigure || method === WS_METHODS.projectAgentUpdateTask,
    );
    expect(writes).toEqual([]);
  });
});
