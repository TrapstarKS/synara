import "../index.css";

import { ProjectId, ThreadId, type ProjectAgentSummary } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  navigate: vi.fn(),
  lastCreate: null as null | {
    projectId: string;
    title: string;
    workspaceRoot: string;
    createdAt: string;
  },
  summaries: [] as ProjectAgentSummary[],
  api: {
    projectAgent: {
      listSummaries: vi.fn(async () => ({ summaries: [] as ProjectAgentSummary[] })),
      onEvent: vi.fn(() => () => {}),
      pauseGroup: vi.fn(),
      resumeGroup: vi.fn(),
    },
    orchestration: {
      dispatchCommand: vi.fn(async (command: Record<string, unknown>) => {
        if (command.type === "project.create") {
          harness.lastCreate = {
            projectId: String(command.projectId),
            title: String(command.title),
            workspaceRoot: String(command.workspaceRoot),
            createdAt: String(command.createdAt),
          };
        }
        return { sequence: 2 };
      }),
      getShellSnapshot: vi.fn(async () => {
        const created = harness.lastCreate;
        return {
          snapshotSequence: 2,
          spaces: [],
          projects: created
            ? [
                {
                  id: created.projectId,
                  kind: "group" as const,
                  title: created.title,
                  workspaceRoot: created.workspaceRoot,
                  defaultModelSelection: null,
                  scripts: [],
                  additionalFolders: [],
                  createdAt: created.createdAt,
                  updatedAt: created.createdAt,
                },
              ]
            : [],
          threads: [],
          updatedAt: created?.createdAt ?? "2026-11-15T00:00:00.000Z",
        };
      }),
    },
  },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...original,
    useNavigate: () => harness.navigate,
    Link: (props: { to: string; className?: string; children: React.ReactNode }) => (
      <a href={props.to} className={props.className}>
        {props.children}
      </a>
    ),
  };
});

vi.mock("~/nativeApi", () => ({
  readNativeApi: () => harness.api,
  ensureNativeApi: () => harness.api,
}));

vi.mock("~/appSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/appSettings")>()),
  useAppSettings: () => ({
    settings: { hostedWorkspaceUrl: "" },
    updateSettings: vi.fn(),
  }),
}));

vi.mock("~/components/chat/group/GroupSettingsDialog", () => ({
  GroupSettingsDialog: (props: {
    open: boolean;
    mode: "onboarding" | "edit";
    allowDiscard?: boolean;
    projectName: string;
    onOpenChange: (open: boolean) => void;
    onSaved?: (overview: unknown) => void;
  }) =>
    props.open ? (
      <div
        role="dialog"
        aria-label="Bot setup"
        data-testid="group-settings-dialog"
        data-mode={props.mode}
        data-discardable={String(props.allowDiscard === true)}
      >
        <p>{props.mode === "onboarding" ? "Set up your bot" : `Configure ${props.projectName}`}</p>
        <button
          type="button"
          onClick={() => props.onSaved?.({ config: { coordinatorThreadId: "thread-new-bot" } })}
        >
          Save bot setup
        </button>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          Close setup
        </button>
      </div>
    ) : null,
}));

vi.mock("~/components/chat/group/GroupConnectionsSection", () => ({
  GroupConnectionsSection: () => (
    <div data-testid="bot-connections-settings">
      MCP connections are saved on this computer and shared by every bot and new provider session
      here.
    </div>
  ),
}));

import type { CSSProperties } from "react";

import { BotsDashboard } from "./BotsDashboard";
import { useProjectAgentSummariesStore } from "./chat/project/useProjectAgentSummaries";
import { makeProject } from "~/storeTestFixtures";
import { useStore } from "~/store";
import type { SidebarThreadSummary } from "~/types";
import { useWorkspacePathsStore } from "~/workspacePathsStore";
import { Sidebar, SidebarInstanceProvider, SidebarProvider, SidebarRail } from "./ui/sidebar";

const ROOT = "/Users/tester/Groups";
const BOT_ID = ProjectId.makeUnsafe("group-bot-alpha");
const BOT_THREAD_ID = ThreadId.makeUnsafe("thread-bot-alpha");
const NEW_THREAD_ID = ThreadId.makeUnsafe("thread-new-bot");
const PATHS = {
  homeDir: "/Users/tester",
  chatWorkspaceRoot: "/Users/tester/Chats",
  studioWorkspaceRoot: "/Users/tester/Studio",
  groupsWorkspaceRoot: ROOT,
};
const RESIZABLE = { minWidth: 200 };
const originalTheme = document.documentElement.className;

function makeSummary(overrides: Partial<ProjectAgentSummary> = {}): ProjectAgentSummary {
  return {
    projectId: BOT_ID,
    configured: true,
    coordinatorName: "Aster",
    coordinatorThreadId: BOT_THREAD_ID,
    coordinatorIcon: "brain",
    coordinatorColor: "violet",
    coordinatorStatus: "idle",
    pausedAt: null,
    archivedAt: null,
    revision: 2,
    memberThreadIds: [BOT_THREAD_ID],
    linkedProjectIds: [],
    hasGoal: true,
    ...overrides,
  };
}

function makeBotProject(id = BOT_ID, name = "Atlas Workspace") {
  return makeProject({
    id,
    kind: "group",
    name,
    remoteName: name,
    folderName: name,
    cwd: `${ROOT}/${name.toLowerCase().replaceAll(" ", "-")}`,
    defaultModelSelection: { provider: "codex", model: "gpt-5-codex" },
  });
}

function makeThreadSummary(id: ThreadId, projectId: ProjectId): SidebarThreadSummary {
  return {
    id,
    projectId,
    title: "Coordinator",
    createdAt: "2026-11-15T00:00:00.000Z",
    updatedAt: "2026-11-15T00:00:00.000Z",
    latestUserMessageAt: null,
    lastVisitedAt: null,
    archivedAt: null,
    sidechatSourceThreadId: null,
  } as unknown as SidebarThreadSummary;
}

function AppShell() {
  return (
    <SidebarProvider
      defaultOpen
      data-sidebar-side="left"
      data-sidebar-layout="rail"
      style={{ "--app-top-strip-height": "44px" } as CSSProperties}
    >
      <Sidebar side="left" collapsible="offcanvas" resizable={RESIZABLE}>
        <span>Bots</span>
      </Sidebar>
      <div className="relative flex h-svh min-h-0 min-w-0 flex-1">
        <SidebarInstanceProvider side="left" resizable={RESIZABLE}>
          <SidebarRail placement="content-seam" />
        </SidebarInstanceProvider>
        <BotsDashboard />
      </div>
    </SidebarProvider>
  );
}

let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount() {
  const screen = await render(<AppShell />);
  mounted = screen;
  return screen;
}

describe("BotsDashboard", () => {
  beforeEach(() => {
    document.documentElement.classList.add("dark");
    harness.navigate.mockReset();
    harness.lastCreate = null;
    harness.summaries = [];
    harness.api.orchestration.dispatchCommand.mockClear();
    harness.api.orchestration.getShellSnapshot.mockClear();
    harness.api.projectAgent.listSummaries.mockReset();
    harness.api.projectAgent.listSummaries.mockImplementation(async () => ({
      summaries: harness.summaries,
    }));
    useStore.setState({
      projects: [],
      threadsHydrated: true,
      sidebarThreadSummaryById: {},
    });
    useWorkspacePathsStore.setState(PATHS);
    useProjectAgentSummariesStore.setState({
      summariesByProjectId: new Map(),
      loaded: false,
      membersLoaded: false,
    });
  });

  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    document.documentElement.className = originalTheme;
    await page.viewport(1280, 800);
  });

  it("lists configured Hub coordinators, opens their thread, and opens configuration", async () => {
    await page.viewport(1280, 900);
    const project = makeBotProject();
    harness.summaries = [makeSummary()];
    useStore.setState({ projects: [project] });
    useProjectAgentSummariesStore.setState({
      summariesByProjectId: new Map([[BOT_ID, makeSummary()]]),
      loaded: true,
      membersLoaded: true,
    });
    await mount();

    await expect.element(page.getByRole("heading", { name: "Aster" })).toBeInTheDocument();
    await expect.element(page.getByText("Ready", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("Goal configured", { exact: true })).toBeInTheDocument();
    await page.screenshot({ path: "node_modules/.cache/bots-dashboard.png" });

    await page.getByRole("button", { name: "Open bot" }).click();
    expect(harness.navigate).toHaveBeenCalledWith({
      to: "/$threadId",
      params: { threadId: BOT_THREAD_ID },
    });

    await page.getByRole("button", { name: "Configure" }).click();
    await expect
      .element(page.getByTestId("group-settings-dialog"))
      .toHaveAttribute("data-mode", "edit");
  });

  it("creates a Hub, opens onboarding, and navigates to the saved coordinator", async () => {
    await mount();
    await page.getByRole("button", { name: "Create bot" }).first().click();
    await page.getByRole("textbox", { name: "Create bot" }).fill("Routine Keeper");
    await page.getByRole("button", { name: "Continue to setup" }).click();

    await vi.waitFor(() =>
      expect(harness.api.orchestration.dispatchCommand).toHaveBeenCalledOnce(),
    );
    expect(harness.api.orchestration.dispatchCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "project.create", title: "Routine Keeper", kind: "group" }),
    );
    await expect
      .element(page.getByTestId("group-settings-dialog"))
      .toHaveAttribute("data-mode", "onboarding");
    await expect
      .element(page.getByTestId("group-settings-dialog"))
      .toHaveAttribute("data-discardable", "true");

    useStore.setState((state) => ({
      sidebarThreadSummaryById: {
        ...state.sidebarThreadSummaryById,
        [NEW_THREAD_ID]: makeThreadSummary(
          NEW_THREAD_ID,
          harness.lastCreate?.projectId as ProjectId,
        ),
      },
    }));
    await page.getByRole("button", { name: "Save bot setup" }).click();
    await vi.waitFor(() =>
      expect(harness.navigate).toHaveBeenCalledWith({
        to: "/$threadId",
        params: { threadId: NEW_THREAD_ID },
      }),
    );
  });

  it("opens shared connector settings from the dashboard and shows starter task examples", async () => {
    await mount();

    await expect.element(page.getByRole("heading", { name: "Starter tasks" })).toBeInTheDocument();
    await expect.element(page.getByText("Summarize unread email")).toBeInTheDocument();
    await expect.element(page.getByText("Prepare today's agenda")).toBeInTheDocument();
    await expect.element(page.getByText("Find a document")).toBeInTheDocument();

    await page.getByRole("button", { name: "Connections", exact: true }).click();
    await expect
      .element(page.getByRole("dialog").getByTestId("bot-connections-settings"))
      .toBeInTheDocument();
    await expect
      .element(
        page.getByText("Manage the services bots can connect to from this computer.", {
          exact: true,
        }),
      )
      .toBeInTheDocument();
  });

  it("keeps the bot card within a 320px viewport", async () => {
    await page.viewport(320, 800);
    const project = makeBotProject(BOT_ID, "A very long workspace name that should wrap safely");
    harness.summaries = [
      makeSummary({ coordinatorName: "A coordinator with a long display name" }),
    ];
    useStore.setState({ projects: [project] });
    useProjectAgentSummariesStore.setState({
      summariesByProjectId: new Map([[BOT_ID, harness.summaries[0]!]]),
      loaded: true,
      membersLoaded: true,
    });
    const screen = await mount();
    const main = screen.container.querySelector("main");
    expect(main).not.toBeNull();
    await expect.element(page.getByRole("button", { name: "Open bot" })).toBeInTheDocument();
    expect(main!.scrollWidth).toBeLessThanOrEqual(320);
    await page.screenshot({ path: "node_modules/.cache/bots-dashboard-mobile.png" });
  });

  it("pauses and resumes through the existing lifecycle API", async () => {
    const project = makeBotProject();
    const current = makeSummary();
    const asOverview = (paused: boolean) => ({
      projectId: BOT_ID,
      configured: true,
      config: {
        projectId: BOT_ID,
        coordinatorName: "Aster",
        coordinatorThreadId: BOT_THREAD_ID,
        pausedAt: paused ? "2026-11-15T00:00:00.000Z" : null,
        archivedAt: null,
        revision: paused ? 3 : 4,
      },
      coordinatorStatus: paused ? "paused" : "idle",
      linkedProjectIds: [],
      goal: null,
      workers: [],
    });
    harness.api.projectAgent.pauseGroup.mockResolvedValue(asOverview(true));
    harness.api.projectAgent.resumeGroup.mockResolvedValue(asOverview(false));
    harness.summaries = [current];
    useStore.setState({ projects: [project] });
    useProjectAgentSummariesStore.setState({
      summariesByProjectId: new Map([[BOT_ID, current]]),
      loaded: true,
      membersLoaded: true,
    });
    await mount();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
    expect(harness.api.projectAgent.pauseGroup).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: BOT_ID }),
    );
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
    expect(harness.api.projectAgent.resumeGroup).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: BOT_ID }),
    );
  });
});
