import "../../index.css";

import { EnvironmentId, ProjectId, ThreadId } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import {
  applyPeersList,
  registerLocalEnvironment,
  resetEnvironmentRegistry,
  type PeerEnvironment,
} from "~/lib/peers/environmentRegistry";
import { usePeerConnectionStates } from "~/lib/peers/PeerEnvironmentSubscriptions";
import { EMPTY_ENVIRONMENT_STATE, useStore } from "~/store";
import type { Project, SidebarThreadSummary } from "~/types";
import { DevicesThreadsSection, type DevicesThreadOpenTarget } from "./DevicesThreadsSection";

const LOCAL_ENV = EnvironmentId.makeUnsafe("env-local");
const STUDIO_ENV = EnvironmentId.makeUnsafe("env-studio");
const WEB = ProjectId.makeUnsafe("project-web");
const API = ProjectId.makeUnsafe("project-api");
const DONE_AT = "2026-08-01T10:00:00.000Z";

type Kind = "needsYou" | "working" | "unseenCompleted" | "idle";

function makeProject(id: ProjectId, name: string): Project {
  return {
    id,
    kind: "project",
    name,
    remoteName: name,
    folderName: name,
    localName: null,
    cwd: `/fake/${name}`,
    defaultModelSelection: null,
    expanded: true,
    scripts: [],
  };
}

function makeThread(id: string, kind: Kind, projectId: ProjectId): SidebarThreadSummary {
  return {
    id: ThreadId.makeUnsafe(id),
    projectId,
    title: `Thread ${id}`,
    modelSelection: { provider: "codex", model: "gpt-5" },
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    session: null,
    createdAt: "2026-08-01T09:00:00.000Z",
    updatedAt: DONE_AT,
    archivedAt: null,
    settledAt: null,
    isPinned: false,
    latestTurn: {
      turnId: `turn-${id}`,
      state: "completed",
      requestedAt: DONE_AT,
      startedAt: DONE_AT,
      completedAt: DONE_AT,
    } as SidebarThreadSummary["latestTurn"],
    lastVisitedAt: kind === "unseenCompleted" ? undefined : "2026-08-01T11:00:00.000Z",
    parentThreadId: null,
    latestUserMessageAt: null,
    latestHumanMessageAt: null,
    hasPendingApprovals: kind === "needsYou",
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    hasLiveTailWork: kind === "working",
    pendingBackgroundWorkCount: 0,
  } satisfies SidebarThreadSummary;
}

function byId(threads: SidebarThreadSummary[]) {
  return Object.fromEntries(threads.map((thread) => [thread.id, thread]));
}

// This computer: one waiting on the user, one idle in web, one idle in api.
// Studio (a peer): one working in web, one unseen completion in api.
function seedTwoComputers() {
  registerLocalEnvironment(LOCAL_ENV);
  applyPeersList({
    peers: [
      {
        id: "peer-studio",
        name: "Studio",
        os: "Windows",
        route: "hub",
        environmentId: STUDIO_ENV,
        state: "online",
        lastSeenAt: null,
      },
    ],
  });
  useStore.setState({
    projects: [makeProject(WEB, "web"), makeProject(API, "api")],
    sidebarThreadSummaryById: byId([
      makeThread("local-ask", "needsYou", WEB),
      makeThread("local-idle-web", "idle", WEB),
      makeThread("local-idle-api", "idle", API),
    ]),
    peerStateByEnvironmentId: {
      [STUDIO_ENV]: {
        ...EMPTY_ENVIRONMENT_STATE,
        projects: [makeProject(WEB, "web"), makeProject(API, "api")],
        sidebarThreadSummaryById: byId([
          makeThread("studio-run", "working", WEB),
          makeThread("studio-done", "unseenCompleted", API),
        ]),
      },
    },
  });
}

const openThread = vi.fn<(target: DevicesThreadOpenTarget) => void>();
const removePeer = vi.fn<(peer: PeerEnvironment) => void>();
const renamePeer = vi.fn<(peer: PeerEnvironment) => void>();
let mounted: Awaited<ReturnType<typeof render>> | null = null;

async function mount() {
  mounted = await render(
    <DevicesThreadsSection
      onOpenThread={openThread}
      onRemovePeer={removePeer}
      onRenamePeer={renamePeer}
    />,
  );
  return mounted;
}

async function expectTotals(expected: Record<Kind | "waiting", number>) {
  for (const [state, count] of Object.entries(expected)) {
    await expect
      .element(page.getByTestId(`devices-total-${state}`).getByText(String(count), { exact: true }))
      .toBeVisible();
  }
}

async function chooseFilter(submenu: "Computer" | "Project", option: string) {
  await page.getByRole("button", { name: "Filter" }).click();
  await page.getByRole("menuitem", { name: new RegExp(`^${submenu}`) }).hover();
  await page.getByRole("menuitemradio", { name: new RegExp(`^${option}`) }).click();
}

describe("DevicesThreadsSection", () => {
  beforeEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    openThread.mockReset();
    removePeer.mockReset();
    renamePeer.mockReset();
    usePeerConnectionStates.setState(usePeerConnectionStates.getInitialState(), true);
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    useStore.setState(useStore.getInitialState(), true);
    resetEnvironmentRegistry();
    usePeerConnectionStates.setState(usePeerConnectionStates.getInitialState(), true);
    vi.restoreAllMocks();
  });

  it("shows one block per computer with state groups and totals", async () => {
    seedTwoComputers();
    await mount();

    const local = page.getByTestId("devices-computer-computer:local");
    const studio = page.getByTestId("devices-computer-computer:Studio");
    await expect.element(local.getByRole("heading")).toHaveTextContent("This computer3");
    await expect.element(studio.getByRole("heading")).toHaveTextContent("Studio2");
    await expectTotals({ needsYou: 1, working: 1, waiting: 0, unseenCompleted: 1, idle: 2 });

    await expect.element(local.getByText("Thread local-ask")).toBeVisible();
    await expect.element(studio.getByText("Thread studio-run")).toBeVisible();
    await expect.element(studio.getByText("Thread studio-done")).toBeVisible();

    // Idle threads start folded and open with the section toggle.
    const idleToggle = local.getByRole("button", { name: /^Idle/ });
    await expect.element(idleToggle).toHaveAttribute("aria-expanded", "false");
    await idleToggle.click();
    await expect.element(idleToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(local.getByText("Thread local-idle-web")).toBeVisible();
  });

  it("asks to pair again in the header of a computer whose bridge is not ready", async () => {
    seedTwoComputers();
    applyPeersList({
      peers: [
        {
          id: "peer-studio",
          name: "Studio",
          os: "Windows",
          route: "hub",
          environmentId: STUDIO_ENV,
          state: "online",
          lastSeenAt: null,
          bridgeReady: false,
        },
      ],
    });
    const pairAgain = vi.fn();
    mounted = await render(
      <DevicesThreadsSection onOpenThread={openThread} onPairAgain={pairAgain} />,
    );

    const local = page.getByTestId("devices-computer-computer:local");
    const studio = page.getByTestId("devices-computer-computer:Studio");
    await expect
      .element(studio.getByText("Pair again to see this computer's chats here"))
      .toBeVisible();
    expect(local.getByText("Pair again to see this computer's chats here").elements()).toHaveLength(
      0,
    );
    await studio.getByRole("button", { name: "Pair again", exact: true }).click();
    expect(pairAgain).toHaveBeenCalledTimes(1);
    expect(pairAgain).toHaveBeenCalledWith(expect.objectContaining({ peerId: "peer-studio" }));
  });

  it("heads each computer with its status, counters and actions", async () => {
    seedTwoComputers();
    await mount();

    const local = page.getByTestId("devices-computer-computer:local");
    const studio = page.getByTestId("devices-computer-computer:Studio");
    await expect.element(local.getByText("Online", { exact: true })).toBeVisible();
    await expect.element(studio.getByText("Online · Hub · Windows")).toBeVisible();
    // Counters match the shell: one working, one unseen completion on Studio.
    await expect
      .element(studio.getByTestId("devices-computer-count-working"))
      .toHaveTextContent("Working 1");
    await expect
      .element(studio.getByTestId("devices-computer-count-unseenCompleted"))
      .toHaveTextContent("Done, not seen 1");
    await expect.element(studio.getByTestId("devices-computer-count-idle")).not.toBeInTheDocument();
    await expect
      .element(local.getByTestId("devices-computer-count-idle"))
      .toHaveTextContent("Idle 2");
    // This computer has no actions.
    await expect
      .element(local.getByRole("button", { name: /^More actions for/ }))
      .not.toBeInTheDocument();

    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await page.getByRole("button", { name: "More actions for Studio" }).click();
    await page.getByRole("menuitem", { name: "Copy ID" }).click();
    await expect.poll(() => writeText.mock.calls).toEqual([["peer-studio"]]);

    await page.getByRole("button", { name: "More actions for Studio" }).click();
    await page.getByRole("menuitem", { name: "Remove" }).click();
    expect(removePeer.mock.calls.map(([peer]) => peer.peerId)).toEqual(["peer-studio"]);

    await page.getByRole("button", { name: "More actions for Studio" }).click();
    await page.getByRole("menuitem", { name: "Rename" }).click();
    expect(renamePeer.mock.calls.map(([peer]) => peer.peerId)).toEqual(["peer-studio"]);
  });

  it("shows the tracked connection state and when the peer was last seen", async () => {
    seedTwoComputers();
    applyPeersList({
      peers: [
        {
          id: "peer-studio",
          name: "Studio",
          os: null,
          route: "tailnet",
          environmentId: STUDIO_ENV,
          state: "offline",
          lastSeenAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        },
      ],
    });
    usePeerConnectionStates.setState({ byEnvironmentId: { [STUDIO_ENV]: "reconnecting" } });
    await mount();

    await expect
      .element(page.getByTestId("devices-computer-computer:Studio").getByText(/^Reconnecting…/))
      .toHaveTextContent(/^Reconnecting… · Tailnet · Seen .+/);
  });

  it("filters by computer and by project", async () => {
    seedTwoComputers();
    await mount();

    await chooseFilter("Computer", "Studio");
    await expect
      .element(page.getByTestId("devices-computer-computer:local"))
      .not.toBeInTheDocument();
    await expectTotals({ needsYou: 0, working: 1, waiting: 0, unseenCompleted: 1, idle: 0 });

    await chooseFilter("Project", "api");
    await expect.element(page.getByText("Thread studio-done")).toBeVisible();
    await expect.element(page.getByText("Thread studio-run")).not.toBeInTheDocument();
    await expectTotals({ needsYou: 0, working: 0, waiting: 0, unseenCompleted: 1, idle: 0 });

    await chooseFilter("Computer", "All computers");
    await expect
      .element(page.getByTestId("devices-computer-computer:local").getByRole("heading"))
      .toHaveTextContent("This computer1");
    await expectTotals({ needsYou: 0, working: 0, waiting: 0, unseenCompleted: 1, idle: 1 });
  });

  it("opens a local thread locally and a peer thread through its environment", async () => {
    seedTwoComputers();
    await mount();

    await page.getByRole("button", { name: "Thread local-ask" }).click();
    await page.getByRole("button", { name: /^Thread studio-run, Studio/ }).click();
    expect(openThread.mock.calls).toEqual([
      [{ environmentId: null, threadId: ThreadId.makeUnsafe("local-ask") }],
      [{ environmentId: STUDIO_ENV, threadId: ThreadId.makeUnsafe("studio-run") }],
    ]);
  });

  it("says when there are no threads", async () => {
    await mount();
    await expect.element(page.getByText("No threads yet.")).toBeVisible();
  });
});
