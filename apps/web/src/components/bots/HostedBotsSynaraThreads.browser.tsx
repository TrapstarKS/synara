import "../../index.css";

import { ProjectId, ThreadId, type HostedBotsReadResult } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ readHostedBots: vi.fn(), navigate: vi.fn() }));

vi.mock("~/nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/nativeApi")>()),
  ensureNativeApi: () => ({ server: { readHostedBots: harness.readHostedBots } }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => harness.navigate }));

import { useStore } from "~/store";
import { DEFAULT_INTERACTION_MODE, type SidebarThreadSummary } from "~/types";
import { HostedBotsSynaraThreads } from "./HostedBotsSynaraThreads";

function summary(id: string, title: string): SidebarThreadSummary {
  return {
    id: ThreadId.makeUnsafe(id),
    projectId: ProjectId.makeUnsafe("project-granted"),
    title,
    modelSelection: { provider: "codex", model: "gpt-5.4" },
    interactionMode: DEFAULT_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    session: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    latestTurn: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    hasLiveTailWork: false,
    pendingBackgroundWorkCount: 0,
  };
}

const result: HostedBotsReadResult = {
  view: "synaraThreads",
  data: {
    threads: [
      {
        threadId: "thread-created",
        integrationId: "integration-1",
        integrationName: "agentes.chat",
        origin: "created",
        lastActivityAt: "2026-12-09T05:00:00.000Z",
      },
      {
        threadId: "thread-continued",
        integrationId: "integration-1",
        integrationName: "agentes.chat",
        origin: "continued",
        lastActivityAt: "2026-12-09T04:00:00.000Z",
      },
      {
        // Not in this client's thread state: never rendered.
        threadId: "thread-unknown",
        integrationId: "integration-1",
        integrationName: "agentes.chat",
        origin: "created",
        lastActivityAt: "2026-12-09T03:00:00.000Z",
      },
    ],
  },
};

let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={queryClient}>
      <HostedBotsSynaraThreads connectorId="bots" />
    </QueryClientProvider>,
  );
}

describe("HostedBotsSynaraThreads", () => {
  beforeEach(() => {
    harness.readHostedBots.mockReset();
    harness.readHostedBots.mockResolvedValue(result);
    harness.navigate.mockReset();
    harness.navigate.mockResolvedValue(undefined);
    useStore.setState({
      sidebarThreadSummaryById: {
        "thread-created": summary("thread-created", "Ship the release"),
        "thread-continued": summary("thread-continued", "Fix the flaky test"),
      },
    });
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    useStore.setState(useStore.getInitialState(), true);
    vi.restoreAllMocks();
  });

  it("lists integration threads with the sidebar row and opens one on click", async () => {
    await mount();
    await expect
      .element(page.getByRole("button", { name: "Open Ship the release" }))
      .toHaveTextContent("Created by agentes.chat");
    await expect
      .element(page.getByRole("button", { name: "Open Fix the flaky test" }))
      .toHaveTextContent("Continued by agentes.chat");
    expect(harness.readHostedBots).toHaveBeenCalledWith({
      view: "synaraThreads",
      connectorId: "bots",
    });
    expect(document.querySelector("[data-thread-id='thread-unknown']")).toBeNull();

    await page.getByRole("button", { name: "Open Ship the release" }).click();
    expect(harness.navigate).toHaveBeenCalledWith({
      to: "/$threadId",
      params: { threadId: "thread-created" },
    });
  });

  it("says so when no integration thread is visible", async () => {
    harness.readHostedBots.mockResolvedValue({ view: "synaraThreads", data: { threads: [] } });
    await mount();
    await expect
      .element(page.getByText("No threads created or continued by integrations yet."))
      .toBeVisible();
  });
});
