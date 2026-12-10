import "~/index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectId, ThreadId } from "@synara/contracts";
import type { ProjectAgentOverview } from "@synara/contracts";
import { page } from "vitest/browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const PROJECT_ID = ProjectId.makeUnsafe("project-group-1");
const LINKED_ID = ProjectId.makeUnsafe("project-linked");
const CANDIDATE_ID = ProjectId.makeUnsafe("project-candidate");

const automationHarness = vi.hoisted(() => ({
  navigate: vi.fn(),
  closeDialog: vi.fn(),
  useAutomations: vi.fn(),
  refetch: vi.fn(),
  automations: {
    data: { definitions: [] as Array<Record<string, unknown>> },
    isLoading: false,
    refetch: vi.fn(),
    updateMutation: { isPending: false, mutate: vi.fn() },
    runsByAutomationId: new Map(),
  },
}));

const api = vi.hoisted(() => {
  const readDocumentResult = {
    head: {
      projectId: "project-group-1",
      logicalPath: "instructions.md",
      revision: 1,
      contentHash: "h",
      diskHash: "h",
      conflictPending: false,
      updatedAt: "2026-09-01T00:00:00.000Z",
    },
    document: {
      logicalPath: "instructions.md",
      content: "Be nice.",
      revision: 1,
    },
    history: [],
  };
  return {
    projectAgent: {
      getOverview: vi.fn(),
      listTasks: vi.fn(async () => ({ tasks: [] })),
      listActivity: vi.fn(async () => ({ activity: [], nextCursor: null })),
      listDocuments: vi.fn(async () => ({ documents: [] })),
      listThreadIndex: vi.fn(async () => ({ threads: [] as Array<{ threadId: string }> })),
      subscribe: vi.fn(async () => undefined),
      unsubscribe: vi.fn(async () => undefined),
      onEvent: vi.fn(() => () => undefined),
      configure: vi.fn(),
      readDocument: vi.fn(async () => readDocumentResult),
      writeDocument: vi.fn(async (input: { logicalPath: string; content: string }) => ({
        logicalPath: input.logicalPath,
        content: input.content,
        revision: 2,
      })),
      linkProject: vi.fn(),
      unlinkProject: vi.fn(),
      pauseGroup: vi.fn(),
      resumeGroup: vi.fn(),
      clearGroup: vi.fn(),
      deleteGroup: vi.fn(async () => ({
        deletedProjectId: "project-group-1",
        libraryLeftOnDiskPath: null,
        workspaceLeftOnDiskPath: null,
      })),
    },
    orchestration: { dispatchCommand: vi.fn(async () => ({ sequence: 1 })) },
    server: {
      getConfig: vi.fn(async () => ({ cwd: "/srv" })),
      listMcpConnectors: vi.fn(),
    },
    provider: { listModels: vi.fn(async () => ({ models: [], source: "disabled" })) },
  };
});

vi.mock("~/nativeApi", () => ({
  readNativeApi: () => api,
  ensureNativeApi: () => api,
}));

vi.mock("~/components/PluginLibrary", () => ({
  PluginLibrary: () => <div data-testid="plugin-library-stub">PluginLibrary stub</div>,
}));

vi.mock("~/components/settings/McpConnectorsSettingsPanel", () => ({
  McpConnectorsSettingsPanel: () => <div data-testid="mcp-connectors-settings-stub" />,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...original,
    useNavigate: () => automationHarness.navigate,
    Link: (props: {
      to: string;
      className?: string;
      onClick?: () => void;
      children: React.ReactNode;
    }) => (
      <a
        href={props.to}
        className={props.className}
        onClick={(event) => {
          event.preventDefault();
          props.onClick?.();
        }}
      >
        {props.children}
      </a>
    ),
  };
});

vi.mock("~/routes/-automations.shared", () => ({
  automationQueryKey: ["automations"],
  useAutomations: () => automationHarness.useAutomations(),
}));

vi.mock("~/components/chat/project/GroupOverview", () => ({
  GroupAutomationsSection: (props: {
    definitions: Array<{ id: string; name: string }>;
    onOpenAutomation: (automationId: string) => void;
  }) => (
    <div data-testid="routines-list">
      {props.definitions.map((definition) => (
        <button
          key={definition.id}
          type="button"
          onClick={() => props.onOpenAutomation(definition.id)}
        >
          {definition.name}
        </button>
      ))}
    </div>
  ),
}));

import { makeProject } from "~/storeTestFixtures";
import { useStore } from "~/store";

import { GroupSettingsDialog } from "./GroupSettingsDialog";

let queryClientForDialog: QueryClient | null = null;

function overview(overrides: Partial<ProjectAgentOverview> = {}): ProjectAgentOverview {
  return {
    projectId: PROJECT_ID,
    configured: true,
    config: {
      projectId: PROJECT_ID,
      coordinatorThreadId: ThreadId.makeUnsafe("thread-1"),
      coordinatorName: "alpha Coordinator",
      coordinatorModelSelection: { provider: "codex", model: "gpt-5-codex" },
      limits: {
        maxConcurrentWorkers: 4,
        maxNewWorkersPerTurn: 2,
        maxWorkerCreationsPerGoal: 16,
        maxAutomaticContinuationsPerGoal: 8,
        maxRepairRoundsPerTask: 2,
      },
      captureEnabled: true,
      enabled: true,
      automationId: null,
      revision: 4,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
      disabledAt: null,
      goal: "ship it",
      icon: "🐝",
      autoMemoryEnabled: true,
    },
    goal: null,
    digest: null,
    linkedProjectIds: [],
    blockers: [],
    recentOutcomes: [],
    coordinatorStatus: "idle",
    ...overrides,
  } as ProjectAgentOverview;
}

function renderDialog(props: Partial<Parameters<typeof GroupSettingsDialog>[0]> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClientForDialog = queryClient;
  return render(
    <QueryClientProvider client={queryClient}>
      <GroupSettingsDialog
        open
        mode="edit"
        projectId={PROJECT_ID}
        projectName="alpha"
        workspacePath="/tmp/group"
        defaultModelSelection={{ provider: "codex", model: "gpt-5-codex" }}
        onOpenChange={vi.fn()}
        {...props}
      />
    </QueryClientProvider>,
  );
}

describe("GroupSettingsDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    automationHarness.useAutomations.mockReturnValue(automationHarness.automations);
    automationHarness.automations.data.definitions = [];
    automationHarness.automations.isLoading = false;
    api.projectAgent.getOverview.mockResolvedValue(overview());
    api.projectAgent.configure.mockResolvedValue(overview());
    api.projectAgent.clearGroup.mockResolvedValue(overview());
    api.server.listMcpConnectors.mockResolvedValue([]);
    useStore.setState({ projects: [], sidebarThreadSummaryById: {} });
  });

  it("switches between nav sections", async () => {
    await renderDialog();

    await expect.element(page.getByLabelText("Hub name")).toBeInTheDocument();

    await page.getByRole("button", { name: "Memory" }).click();
    await expect.element(page.getByLabelText("Hub instructions")).toBeInTheDocument();

    await page.getByRole("button", { name: "Environment" }).click();
    expect(document.body.textContent).toContain("Linked repositories");

    await page.getByRole("button", { name: "Plugins" }).click();
    await expect.element(page.getByTestId("plugin-library-stub")).toBeInTheDocument();

    await page.getByRole("button", { name: "Connections" }).click();
    await expect.element(page.getByTestId("mcp-connectors-settings-stub")).toBeInTheDocument();
    await expect
      .element(page.getByText(/MCP connectors are saved on this computer/i))
      .toBeInTheDocument();

    await page.getByRole("button", { name: "Routines" }).click();
    await expect
      .element(page.getByRole("link", { name: "Create or manage routines" }))
      .toBeInTheDocument();
  });

  it("edits the bot connector allowlist and includes disconnected saved connectors", async () => {
    const initial = overview();
    api.projectAgent.getOverview.mockResolvedValue({
      ...initial,
      config: { ...initial.config!, connectorIds: ["connector-github"] },
    });
    api.server.listMcpConnectors.mockResolvedValue([
      {
        connectorId: "connector-github",
        presetId: "github",
        name: "GitHub",
        serverName: "github_connector",
        authKind: "oauth",
        status: "connected",
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
        transport: "remote-http",
        url: "https://mcp.github.com/mcp",
      },
      {
        connectorId: "connector-local",
        presetId: null,
        name: "Local tools",
        serverName: "local_tools",
        authKind: "none",
        status: "unreachable",
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
        transport: "stdio",
        command: "local-mcp",
        args: [],
        envKeys: [],
      },
    ]);
    await renderDialog({ initialSection: "connections" });

    await expect.element(page.getByRole("switch", { name: "Allow GitHub" })).toBeChecked();
    await expect.element(page.getByText("Not running")).toBeInTheDocument();
    await expect.element(page.getByRole("switch", { name: "Allow Local tools" })).not.toBeChecked();
    await expect.element(page.getByTestId("mcp-connectors-settings-stub")).toBeInTheDocument();

    await page.getByRole("switch", { name: "Allow GitHub" }).click();
    await expect
      .element(page.getByText("No connectors are allowed for this bot."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.connectorIds).toEqual([]);
  });

  it("scopes routines to the bot and coordinator threads, then opens the selected routine", async () => {
    const coordinatorId = ThreadId.makeUnsafe("thread-1");
    automationHarness.automations.data.definitions = [
      {
        id: "automation-project",
        name: "Project routine",
        projectId: PROJECT_ID,
        sourceThreadId: null,
        targetThreadId: null,
        archivedAt: null,
      },
      {
        id: "automation-coordinator",
        name: "Coordinator routine",
        projectId: ProjectId.makeUnsafe("other-project"),
        sourceThreadId: coordinatorId,
        targetThreadId: null,
        archivedAt: null,
      },
      {
        id: "automation-unrelated",
        name: "Unrelated routine",
        projectId: ProjectId.makeUnsafe("other-project"),
        sourceThreadId: null,
        targetThreadId: null,
        archivedAt: null,
      },
    ];
    const screen = await renderDialog({ onOpenChange: automationHarness.closeDialog });

    await page.getByRole("button", { name: "Routines" }).click();
    await expect.element(page.getByRole("button", { name: "Project routine" })).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Coordinator routine" }))
      .toBeInTheDocument();
    await expect.element(page.getByText("Unrelated routine")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Project routine" }).click();
    expect(automationHarness.closeDialog).toHaveBeenCalledWith(false);
    expect(automationHarness.navigate).toHaveBeenCalledWith({
      to: "/automations/$automationId",
      params: { automationId: "automation-project" },
    });
    await screen.unmount();
  });

  it("shows setup guidance without loading routines for an unconfigured bot", async () => {
    api.projectAgent.getOverview.mockResolvedValue(overview({ configured: false, config: null }));
    await renderDialog({ mode: "onboarding" });
    automationHarness.useAutomations.mockClear();

    await page.getByRole("button", { name: "Routines" }).click();

    await expect
      .element(page.getByText("Save this bot before viewing or creating its routines."))
      .toBeInTheDocument();
    expect(automationHarness.useAutomations).not.toHaveBeenCalled();
  });

  it("shows a retry state when routines fail to load", async () => {
    await renderDialog();
    await queryClientForDialog!
      .fetchQuery({
        queryKey: ["automations"],
        queryFn: async () => {
          throw new Error("unavailable");
        },
      })
      .catch(() => undefined);

    await page.getByRole("button", { name: "Routines" }).click();
    await expect
      .element(page.getByRole("alert").getByText("Could not load routines. Try again."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Try again" }).click();
    expect(automationHarness.automations.refetch).toHaveBeenCalledOnce();
  });

  it("opens at initialSection when provided", async () => {
    await renderDialog({ initialSection: "memory" });
    await expect.element(page.getByLabelText("Hub instructions")).toBeInTheDocument();
  });

  it("saves General edits through projectAgent.configure", async () => {
    await renderDialog();

    await page.getByLabelText("Hub goal").fill("grow the library");
    await page.getByRole("combobox", { name: "Parallel threads" }).click();
    await page.getByRole("option", { name: "3", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.projectId).toBe(PROJECT_ID);
    expect(payload.goal).toBe("grow the library");
    expect(payload.expectedRevision).toBe(4);
    expect(payload.captureEnabled).toBe(true);
    expect(payload.autoMemoryEnabled).toBe(true);
    expect(payload.limits).toMatchObject({ maxConcurrentWorkers: 3 });
    expect(payload.coordinatorModelSelection).toEqual({
      provider: "codex",
      model: "gpt-5-codex",
    });
    expect(payload.workerRouting).toMatchObject({
      modelSelection: { provider: "codex", model: "gpt-5-codex" },
      environment: "local",
    });
    expect(typeof payload.requestId).toBe("string");
    // Name unchanged: no rename command dispatched.
    expect(api.orchestration.dispatchCommand).not.toHaveBeenCalled();
  });

  it("saves per-role auto-compact windows", async () => {
    const base = overview();
    const claude = { provider: "claudeAgent", model: "claude-opus-4-7" } as const;
    api.projectAgent.getOverview.mockResolvedValue(
      overview({
        config: {
          ...base.config!,
          coordinatorModelSelection: claude,
          workerRouting: { modelSelection: claude, autoCompactWindow: "400k" },
        },
      }),
    );
    await renderDialog();

    const workerWindow = page.getByRole("combobox", { name: "Thread auto-compact window" });
    await expect.element(workerWindow).toHaveTextContent("400k");
    await page.getByRole("combobox", { name: "Coordinator auto-compact window" }).click();
    await page.getByRole("option", { name: "1M", exact: true }).click();
    await workerWindow.click();
    await page.getByRole("option", { name: "Default (global)", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as {
      coordinatorModelSelection: { options?: unknown };
      workerRouting: Record<string, unknown>;
    };
    expect(payload.coordinatorModelSelection.options).toEqual({ autoCompactWindow: "1m" });
    expect(payload.workerRouting).not.toHaveProperty("autoCompactWindow");
  });

  it("keeps the thread auto-compact window visible and editable for non-Claude models", async () => {
    const base = overview();
    api.projectAgent.getOverview.mockResolvedValue(
      overview({
        config: {
          ...base.config!,
          workerRouting: { ...base.config!.workerRouting!, autoCompactWindow: "400k" },
        },
      }),
    );
    await renderDialog();
    await expect.element(page.getByText("Thread model", { exact: true })).toBeVisible();
    // The coordinator row stays Claude-only; the thread row always renders.
    expect(
      page.getByRole("combobox", { name: "Coordinator auto-compact window" }).query(),
    ).toBeNull();
    const workerWindow = page.getByRole("combobox", { name: "Thread auto-compact window" });
    await expect.element(workerWindow).toHaveTextContent("400k");
    await expect
      .element(page.getByText("Applies only when threads run on Claude.", { exact: false }))
      .toBeVisible();

    await workerWindow.click();
    await page.getByRole("option", { name: "1M", exact: true }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as {
      workerRouting: Record<string, unknown>;
    };
    expect(payload.workerRouting).toMatchObject({
      modelSelection: { provider: "codex", model: "gpt-5-codex" },
      autoCompactWindow: "1m",
    });
  });

  it("shows the effective ceiling for a legacy limit while preserving the saved value until explicitly changed", async () => {
    const existing = overview();
    const legacy = overview({
      config: {
        ...existing.config!,
        limits: { ...existing.config!.limits, maxConcurrentWorkers: 16 },
      },
    });
    api.projectAgent.getOverview.mockResolvedValue(legacy);
    api.projectAgent.configure.mockResolvedValue(legacy);
    const screen = await renderDialog();
    try {
      await vi.waitFor(
        () =>
          expect(
            document.querySelector('[role="combobox"][aria-label="Parallel threads"]')?.textContent,
          ).toBe("8"),
        { timeout: 1_000 },
      );
      await page.getByLabelText("Hub goal").fill("keep existing limits");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
      const unchanged = api.projectAgent.configure.mock.calls[0]?.[0] as {
        limits: { maxConcurrentWorkers: number };
      };
      expect(unchanged.limits.maxConcurrentWorkers).toBe(16);

      await page.getByRole("combobox", { name: "Parallel threads" }).click();
      await page.getByRole("option", { name: "8", exact: true }).click();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledTimes(2));
      const explicitlyChanged = api.projectAgent.configure.mock.calls[1]?.[0] as {
        limits: { maxConcurrentWorkers: number };
      };
      expect(explicitlyChanged.limits.maxConcurrentWorkers).toBe(8);
    } finally {
      await screen.unmount();
    }
  });

  it("clears the footer save error when the draft changes", async () => {
    api.projectAgent.configure.mockRejectedValue(new Error("invalid remote URL"));
    await renderDialog();

    await page.getByLabelText("Hub goal").fill("first attempt");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("invalid remote URL");
    });

    await page.getByLabelText("Hub goal").fill("corrected value");
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain("invalid remote URL");
    });
  });

  it("saves coordinator icon and color through configure", async () => {
    await renderDialog();

    const brainButton = page.getByRole("button", { name: "Hub icon Brain" });
    await brainButton.click();
    await expect.element(brainButton).toHaveAttribute("aria-pressed", "true");

    const violetSwatch = page.getByRole("button", { name: "Hub icon color Violet" });
    await violetSwatch.click();
    await expect.element(violetSwatch).toHaveAttribute("aria-pressed", "true");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.coordinatorIcon).toBe("brain");
    expect(payload.coordinatorColor).toBe("violet");
  });

  it("clears stored appearance with Use default", async () => {
    api.projectAgent.getOverview.mockResolvedValue(
      overview({
        config: {
          ...(overview().config as object),
          coordinatorIcon: "brain",
          coordinatorColor: "violet",
        } as never,
      }),
    );
    await renderDialog();

    await expect
      .element(page.getByRole("button", { name: "Hub icon Brain" }))
      .toHaveAttribute("aria-pressed", "true");

    await page.getByRole("button", { name: "Use the default hub icon" }).click();
    await expect
      .element(page.getByRole("button", { name: "Hub icon Brain" }))
      .toHaveAttribute("aria-pressed", "false");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.coordinatorIcon).toBeNull();
    expect(payload.coordinatorColor).toBeNull();
  });

  it("dispatches project.meta.update when the hub is renamed", async () => {
    await renderDialog();

    await page.getByLabelText("Hub name").fill("beta");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    expect(api.orchestration.dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "project.meta.update", title: "beta" }),
    );
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.coordinatorName).toBe("beta");
  });

  it("clears the hub by archiving its threads by default", async () => {
    const fresh = ThreadId.makeUnsafe("thread-fresh");
    const clearedOverview = overview({
      config: { ...overview().config!, coordinatorThreadId: fresh, revision: 5 },
    });
    api.projectAgent.clearGroup.mockResolvedValue(clearedOverview);
    const onOpenChange = vi.fn();
    await renderDialog({ onOpenChange });

    await expect.element(page.getByText("Clear hub", { exact: true })).toBeInTheDocument();
    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await expect.element(page.getByText("Clear this hub?")).toBeInTheDocument();
    await expect
      .element(page.getByText("The threads are archived and can be restored later."))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Clear hub", exact: true }).click();

    await vi.waitFor(() =>
      expect(api.projectAgent.clearGroup).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID, mode: "archive" }),
      ),
    );
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(automationHarness.navigate).toHaveBeenCalledWith({
      to: "/$threadId",
      params: { threadId: fresh },
    });
  });

  it("warns that deleting the threads is permanent before clearing", async () => {
    api.projectAgent.clearGroup.mockResolvedValue(overview());
    await renderDialog();

    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await page.getByRole("checkbox").click();
    await expect
      .element(page.getByText(/Permanent: sessions, transcripts and attachments are removed/))
      .toBeInTheDocument();
    await page.getByRole("button", { name: "Clear and delete threads" }).click();

    await vi.waitFor(() =>
      expect(api.projectAgent.clearGroup).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID, mode: "delete" }),
      ),
    );
  });

  it("keeps the hub untouched when the clear confirmation is cancelled", async () => {
    await renderDialog();

    await page.getByRole("button", { name: "Clear", exact: true }).click();
    await page.getByRole("button", { name: "Cancel" }).last().click();
    expect(api.projectAgent.clearGroup).not.toHaveBeenCalled();
  });

  it("saves a rename after Pause and Resume in the same dialog", async () => {
    await renderDialog();
    await expect.element(page.getByLabelText("Hub name")).toBeInTheDocument();

    const lifecycle = (revision: number, pausedAt: string | null) =>
      overview({ config: { ...overview().config!, revision, pausedAt } });
    api.projectAgent.pauseGroup.mockResolvedValue(lifecycle(5, "2026-09-02T00:00:00.000Z"));
    api.projectAgent.getOverview.mockResolvedValue(lifecycle(5, "2026-09-02T00:00:00.000Z"));
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    api.projectAgent.resumeGroup.mockResolvedValue(lifecycle(6, null));
    api.projectAgent.getOverview.mockResolvedValue(lifecycle(6, null));
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Pause", exact: true }))
      .toBeInTheDocument();

    await page.getByLabelText("Hub name").fill("beta");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.expectedRevision).toBe(6);
  });

  it("keeps the opened revision when a newer config also changed a setting", async () => {
    await renderDialog();
    await expect.element(page.getByLabelText("Hub name")).toBeInTheDocument();

    // Another writer's save landed before this pause. Save must still report the conflict.
    const config = overview().config!;
    const pausedAfterOtherSave = overview({
      config: {
        ...config,
        revision: 6,
        pausedAt: "2026-09-02T00:00:00.000Z",
        limits: { ...config.limits, maxConcurrentWorkers: 2 },
      },
    });
    api.projectAgent.pauseGroup.mockResolvedValue(pausedAfterOtherSave);
    api.projectAgent.getOverview.mockResolvedValue(pausedAfterOtherSave);
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Resume", exact: true }))
      .toBeInTheDocument();

    await page.getByLabelText("Hub name").fill("beta");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await vi.waitFor(() => expect(api.projectAgent.configure).toHaveBeenCalledOnce());
    const payload = api.projectAgent.configure.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.expectedRevision).toBe(4);
  });

  it("autosaves Memory instructions to instructions.md", async () => {
    await renderDialog();

    await page.getByRole("button", { name: "Memory" }).click();
    const textarea = page.getByLabelText("Hub instructions");
    await textarea.fill("Always write tests first.");
    // Flush the debounced autosave by blurring.
    await page.getByRole("button", { name: "General" }).click();

    await vi.waitFor(() => expect(api.projectAgent.writeDocument).toHaveBeenCalled());
    const write = api.projectAgent.writeDocument.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(write.logicalPath).toBe("instructions.md");
    expect(write.content).toBe("Always write tests first.");
  });

  it("links and unlinks repositories from Environment", async () => {
    useStore.setState({
      projects: [
        makeProject({ id: PROJECT_ID, kind: "group", name: "alpha", cwd: "/tmp/group" }),
        makeProject({ id: LINKED_ID, name: "linked-repo", cwd: "/tmp/linked" }),
        makeProject({ id: CANDIDATE_ID, name: "candidate-repo", cwd: "/tmp/candidate" }),
      ],
    });
    api.projectAgent.getOverview.mockResolvedValue(overview({ linkedProjectIds: [LINKED_ID] }));
    api.projectAgent.linkProject.mockResolvedValue(overview());
    api.projectAgent.unlinkProject.mockResolvedValue(overview());

    await renderDialog();
    await page.getByRole("button", { name: "Environment" }).click();
    expect(document.body.textContent).toContain("linked-repo");

    await page.getByRole("button", { name: "Remove" }).click();
    await vi.waitFor(() =>
      expect(api.projectAgent.unlinkProject).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID, linkedProjectId: LINKED_ID }),
      ),
    );

    await page.getByRole("button", { name: "Add repository" }).click();
    await page.getByRole("button", { name: /candidate-repo/ }).click();
    await vi.waitFor(() =>
      expect(api.projectAgent.linkProject).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID, linkedProjectId: CANDIDATE_ID }),
      ),
    );
  });

  it("keeps the hub and closes onboarding when discard is declined", async () => {
    api.projectAgent.getOverview.mockResolvedValue(
      overview({ configured: false, config: null, coordinatorStatus: "unconfigured" }),
    );
    const onOpenChange = vi.fn();
    await renderDialog({ mode: "onboarding", allowDiscard: true, onOpenChange });

    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.element(page.getByRole("button", { name: "Keep hub" })).toBeInTheDocument();

    await page.getByRole("button", { name: "Keep hub" }).click();
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    // The setup dialog itself must close too — a re-open would re-prompt.
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("Discard this hub?"));
    expect(api.projectAgent.deleteGroup).not.toHaveBeenCalled();
  });

  it("discards a still-empty onboarding hub with requireEmpty", async () => {
    api.projectAgent.getOverview.mockResolvedValue(
      overview({ configured: false, config: null, coordinatorStatus: "unconfigured" }),
    );
    const onOpenChange = vi.fn();
    await renderDialog({ mode: "onboarding", allowDiscard: true, onOpenChange });

    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Discard hub" }).click();

    await vi.waitFor(() =>
      expect(api.projectAgent.deleteGroup).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: PROJECT_ID,
          confirmName: "alpha",
          requireEmpty: true,
        }),
      ),
    );
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("never offers discard for a hub that already has threads", async () => {
    api.projectAgent.getOverview.mockResolvedValue(
      overview({ configured: false, config: null, coordinatorStatus: "unconfigured" }),
    );
    api.projectAgent.listThreadIndex.mockResolvedValue({
      threads: [{ threadId: "worker-1" }],
    });
    const onOpenChange = vi.fn();
    await renderDialog({ mode: "onboarding", allowDiscard: true, onOpenChange });

    await page.getByRole("button", { name: "Cancel" }).click();

    await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(document.body.textContent).not.toContain("Discard this hub?");
    expect(api.projectAgent.deleteGroup).not.toHaveBeenCalled();
  });
});
