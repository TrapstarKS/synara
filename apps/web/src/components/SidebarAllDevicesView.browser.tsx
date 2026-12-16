// FILE: SidebarAllDevicesView.browser.tsx
// Purpose: Browser coverage for the sidebar's All devices view: sections across computers,
//          the three-line row, a paired computer's row (opens its route, dimmed while away),
//          the per-computer filter, folding Settled, the visible ids it publishes, and a Hub as
//          one row (running count, or its unseen result) with its members left out.
// Layer: Sidebar UI test

import "../index.css";

import { ProjectId, ThreadId } from "@synara/contracts";
import { page, userEvent } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import type { Project, SidebarThreadSummary } from "../types";
import type { PeerConnectionState } from "../lib/peers/peerConnectionState";
import { resolveThreadStatusPill, type ThreadStatusPill } from "./Sidebar.logic";
import type { ExternalActivityRow } from "./SidebarActivityView";
import { SidebarAllDevicesButton, SidebarAllDevicesView } from "./SidebarAllDevicesView";
import type { AllDevicesHubInput } from "./SidebarAllDevicesView.logic";

const PROJECT = ProjectId.makeUnsafe("all-devices-project");
const PEER_PROJECT = ProjectId.makeUnsafe("peer:[env-studio,project-1]");
const NOW = Date.UTC(2026, 11, 10, 12, 0);

function project(id: ProjectId, name: string): Project {
  return {
    id,
    kind: "project",
    name,
    remoteName: name,
    folderName: name,
    localName: null,
    cwd: `/tmp/${name}`,
    defaultModelSelection: null,
    expanded: true,
    scripts: [],
  };
}

type Kind = "approval" | "working" | "unread" | "read" | "settled";

function thread(
  id: string,
  kind: Kind,
  minutesAgo: number,
  extra: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
  const at = new Date(NOW - minutesAgo * 60_000).toISOString();
  const running = kind === "working";
  return {
    id: ThreadId.makeUnsafe(id),
    projectId: PROJECT,
    title: `Thread ${id}`,
    modelSelection: { provider: "codex", model: "gpt-5" },
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    session: running
      ? ({
          provider: "codex",
          status: "running",
          createdAt: at,
          updatedAt: at,
          orchestrationStatus: "running",
        } as SidebarThreadSummary["session"])
      : kind === "approval"
        ? ({
            provider: "codex",
            status: "ready",
            createdAt: at,
            updatedAt: at,
            orchestrationStatus: "ready",
          } as SidebarThreadSummary["session"])
        : null,
    createdAt: "2026-12-01T09:00:00.000Z",
    archivedAt: null,
    settledAt: kind === "settled" ? at : null,
    latestTurn: {
      turnId: `turn-${id}`,
      state: running ? "running" : "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: running ? null : at,
    } as SidebarThreadSummary["latestTurn"],
    lastVisitedAt: kind === "unread" ? undefined : new Date(NOW + 60_000).toISOString(),
    parentThreadId: null,
    latestUserMessageAt: null,
    latestHumanMessageAt: null,
    hasPendingApprovals: kind === "approval",
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    hasLiveTailWork: running,
    pendingBackgroundWorkCount: 0,
    ...extra,
  } satisfies SidebarThreadSummary;
}

const statusOf = (row: SidebarThreadSummary): ThreadStatusPill | null =>
  resolveThreadStatusPill({
    thread: row,
    hasPendingApprovals: row.hasPendingApprovals,
    hasPendingUserInput: row.hasPendingUserInput,
  });

let mounted: Awaited<ReturnType<typeof render>> | null = null;

function peerRow(connectionState: PeerConnectionState, onOpen: () => void): ExternalActivityRow {
  return {
    hostName: "Studio",
    computerKey: "peer:env-studio",
    connectionState,
    status: null,
    onOpen,
  };
}

async function renderView(input: {
  threads: readonly SidebarThreadSummary[];
  externalRows?: ReadonlyMap<ThreadId, ExternalActivityRow>;
  onOpenThread?: (threadId: ThreadId) => void;
  onVisibleThreadIdsChange?: (threadIds: readonly ThreadId[]) => void;
  hubs?: readonly AllDevicesHubInput[];
}) {
  mounted = await render(
    <SidebarAllDevicesView
      threads={input.threads}
      {...(input.hubs ? { hubs: input.hubs } : {})}
      projectById={
        new Map([
          [PROJECT, project(PROJECT, "synara")],
          [PEER_PROJECT, project(PEER_PROJECT, "website")],
        ])
      }
      externalRows={input.externalRows}
      localHostName="MacBook"
      activeThreadId={null}
      pinnedThreadIdSet={new Set()}
      settledOverrideByThreadId={new Map()}
      threadsHydrated
      resolveThreadStatus={statusOf}
      prByThreadId={new Map()}
      threadJumpLabelByThreadId={new Map()}
      onOpenThread={input.onOpenThread ?? (() => {})}
      onOpenThreadPullRequest={() => {}}
      onRenameThread={() => {}}
      onThreadRenamePointerUp={() => {}}
      onThreadContextMenu={() => {}}
      renderThreadHoverCard={() => null}
      onVisibleThreadIdsChange={input.onVisibleThreadIdsChange ?? (() => {})}
    />,
  );
}

/** Section labels ("# Label") and row ids in document order, folded rows excluded. */
function layout(): string[] {
  return [
    ...document.querySelectorAll(
      '[data-slot="activity-section-label"], [data-slot="section-toggle"], [data-testid^="all-devices-thread-"], [data-testid^="all-devices-hub-"]',
    ),
  ]
    .filter((element) => !element.closest('[aria-hidden="true"], [inert]'))
    .map((element) => {
      const testId = element.getAttribute("data-testid");
      if (testId?.startsWith("all-devices-hub-"))
        return `hub:${testId.replace("all-devices-hub-", "")}`;
      if (testId) return testId.replace("all-devices-thread-", "");
      return `# ${element.textContent}`;
    });
}

function hubInput(
  key: string,
  members: readonly SidebarThreadSummary[],
  onOpen: () => void,
): AllDevicesHubInput {
  return {
    key,
    name: `Hub ${key}`,
    computerKey: "computer:local",
    hostName: null,
    coordinatorThreadId: members[0]!.id,
    statusThreads: members,
    summary: null,
    onOpen,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  localStorage.clear();
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("SidebarAllDevicesView", () => {
  it("lists every computer's threads in Needs you, Working, Recent and Settled", async () => {
    const peerWorking = thread("peer:[env-studio,t1]", "working", 22, {
      projectId: PEER_PROJECT,
    });
    await renderView({
      threads: [
        thread("ask", "approval", 5),
        thread("local-work", "working", 3),
        peerWorking,
        thread("unread", "unread", 40),
        thread("done", "settled", 2),
      ],
      externalRows: new Map([[peerWorking.id, peerRow("online", () => {})]]),
    });

    await expect.element(page.getByTestId("all-devices-thread-ask")).toBeVisible();
    expect(layout()).toEqual([
      "# Needs you1",
      "ask",
      "# Working2",
      "local-work",
      "peer:[env-studio,t1]",
      "# Recent",
      "unread",
      "# Settled1",
    ]);
  });

  it("marks a finished unseen thread with the unread dot and age, and drops it once seen", async () => {
    const peerUnseen = thread("peer:[env-studio,t2]", "unread", 22, { projectId: PEER_PROJECT });
    await renderView({
      threads: [thread("local-unseen", "unread", 7), thread("local-seen", "read", 8), peerUnseen],
      externalRows: new Map([[peerUnseen.id, peerRow("online", () => {})]]),
    });
    const statusOfRow = (id: string) =>
      page
        .getByTestId(`all-devices-thread-${id}`)
        .element()
        .parentElement!.querySelector('[data-slot="all-devices-status"]')!;

    for (const [id, age] of [
      ["local-unseen", "7m"],
      ["peer:[env-studio,t2]", "22m"],
    ] as const) {
      const status = statusOfRow(id);
      expect(status.getAttribute("data-status")).toBe("Completed");
      expect(status.querySelector('[role="img"]')).not.toBeNull();
      expect(status.textContent).toBe(age);
    }
    // Seen rows keep the plain age, with no marker.
    const seen = statusOfRow("local-seen");
    expect(seen.getAttribute("data-status")).toBeNull();
    expect(seen.querySelector('[role="img"]')).toBeNull();
    expect(seen.textContent).toBe("8m");
    // Unseen rows lead Recent.
    expect(layout().slice(-3)).toEqual(["local-unseen", "peer:[env-studio,t2]", "local-seen"]);
  });

  it("reads project and status, then title, then computer and provider", async () => {
    const peerWorking = thread("peer:[env-studio,t1]", "working", 22, {
      projectId: PEER_PROJECT,
    });
    await renderView({
      threads: [thread("ask", "approval", 5), peerWorking],
      externalRows: new Map([[peerWorking.id, peerRow("online", () => {})]]),
    });

    const local = page.getByTestId("all-devices-thread-ask").element().parentElement!;
    expect(local.textContent).toContain("synara");
    expect(local.querySelector('[data-slot="all-devices-status"]')?.textContent).toBe(
      "Pending approval",
    );
    expect(local.querySelector('[data-slot="all-devices-title"]')?.textContent).toBe("Thread ask");
    expect(local.querySelector('[data-slot="all-devices-computer"]')?.textContent).toBe("MacBook");

    const peer = page
      .getByTestId("all-devices-thread-peer:[env-studio,t1]")
      .element().parentElement!;
    expect(peer.textContent).toContain("website");
    expect(peer.querySelector('[data-slot="all-devices-status"]')?.textContent).toBe("Working 22m");
    expect(peer.querySelector('[data-slot="all-devices-computer"]')?.textContent).toBe("Studio");
  });

  it("opens a paired computer's row through its route and dims it with its last state while away", async () => {
    const openPeer = vi.fn();
    const openLocal = vi.fn();
    const peerWorking = thread("peer:[env-studio,t1]", "working", 22, {
      projectId: PEER_PROJECT,
    });
    await renderView({
      threads: [thread("local", "read", 1), peerWorking],
      externalRows: new Map([[peerWorking.id, peerRow("offline", openPeer)]]),
      onOpenThread: openLocal,
    });

    const peerButton = page.getByTestId("all-devices-thread-peer:[env-studio,t1]");
    const peerRowElement = peerButton.element().parentElement!;
    // Away, the row keeps its place in Working with its last state, dimmed.
    expect(peerRowElement.getAttribute("data-away")).toBe("true");
    expect(
      peerRowElement.querySelector('[data-slot="all-devices-computer-state"]')?.textContent,
    ).toBe("· Offline");
    expect(layout()).toContain("# Working1");

    await peerButton.click();
    expect(openPeer).toHaveBeenCalledTimes(1);
    expect(openLocal).not.toHaveBeenCalled();

    await page.getByTestId("all-devices-thread-local").click();
    expect(openLocal).toHaveBeenCalledWith("local");
  });

  it("filters to one computer and keeps the choice across a remount", async () => {
    const peerRead = thread("peer:[env-studio,t2]", "read", 10, { projectId: PEER_PROJECT });
    const input = {
      threads: [thread("local", "read", 1), peerRead],
      externalRows: new Map([[peerRead.id, peerRow("online", () => {})]]),
    };
    await renderView(input);

    const devices = page.getByRole("combobox", { name: "Filter by computer" });
    await expect.element(devices).toHaveTextContent("All devices");
    await devices.click();
    await expect
      .element(page.getByRole("option", { name: /All devices/ }))
      .toHaveTextContent(/All devices\s*2/);
    await page.getByRole("option", { name: /Studio/ }).click();
    await expect.element(page.getByTestId("all-devices-thread-local")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("all-devices-thread-peer:[env-studio,t2]")).toBeVisible();

    await mounted!.unmount();
    await renderView(input);
    await expect.element(devices).toHaveTextContent("Studio");
    await expect.element(page.getByTestId("all-devices-thread-local")).not.toBeInTheDocument();
  });

  it("finds an older remote chat by title, project and computer without changing folded sections", async () => {
    const visible = vi.fn();
    const older = thread("older", "settled", 90, {
      title: "Revisão da navegação",
      projectId: PEER_PROJECT,
    });
    await renderView({
      threads: [thread("local", "read", 1), older],
      externalRows: new Map([[older.id, peerRow("offline", vi.fn())]]),
      onVisibleThreadIdsChange: visible,
    });
    const search = page.getByRole("searchbox");
    await search.fill("STUDIO  revisao website");
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith(["older"]));
    expect(layout()).toEqual(["# Results1", "older"]);
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith(["local"]));
    expect(layout()).toEqual(["# Recent", "local", "# Settled1"]);
  });

  it("keeps older Hubs searchable and lets a computer with only Hubs be selected", async () => {
    const members = Array.from({ length: 10 }, (_, i) => thread("member" + i, "read", i + 1));
    const hubs = members.map((member, i) => ({
      ...hubInput("design" + i, [member], vi.fn()),
      hostName: "Studio",
      computerKey: "computer:peer:env-studio",
    }));
    await renderView({ threads: [thread("local", "read", 1), ...members], hubs });
    expect(layout()).not.toContain("hub:design9");
    await page.getByRole("combobox", { name: "Filter by computer" }).click();
    await page.getByRole("option", { name: /Studio/ }).click();
    await page.getByRole("combobox", { name: "Filter by activity" }).click();
    await page.getByRole("option", { name: "Hubs" }).click();
    await expect.element(page.getByTestId("all-devices-hub-design9")).toBeVisible();
    await page.getByRole("searchbox").fill("design9");
    expect(layout()).toEqual(["# Results1", "hub:design9"]);
    await page.getByRole("searchbox").fill("missing");
    await expect.element(page.getByText("No results")).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect.element(page.getByTestId("all-devices-thread-local")).toBeVisible();
    await expect.element(page.getByRole("searchbox")).toHaveValue("");
  });

  it("limits the rendered results and keeps shortcuts aligned with the current page", async () => {
    const visible = vi.fn();
    const threads = Array.from({ length: 24 }, (_, i) => thread("chat" + i, "settled", i + 1));
    await renderView({ threads, onVisibleThreadIdsChange: visible });
    await page.getByRole("searchbox").fill("synara");
    await vi.waitFor(() =>
      expect(visible).toHaveBeenLastCalledWith(threads.slice(0, 20).map((t) => t.id)),
    );
    await page.getByRole("button", { name: /Show more/i }).click();
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith(threads.map((t) => t.id)));
    await page.getByRole("button", { name: "Clear search" }).click();
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith([]));
  });

  it("folds Settled by default and publishes only the rows it shows", async () => {
    const visible = vi.fn();
    await renderView({
      threads: [thread("recent", "read", 1), thread("done", "settled", 2)],
      onVisibleThreadIdsChange: visible,
    });
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith(["recent"]));

    await page.getByRole("button", { name: /Settled/ }).click();
    await vi.waitFor(() => expect(visible).toHaveBeenLastCalledWith(["recent", "done"]));
  });

  it("lists a working Hub as one row with its running count and without its members", async () => {
    const openHub = vi.fn();
    const coordinator = thread("hub-coord", "read", 9);
    const runningA = thread("hub-run-a", "working", 4);
    const runningB = thread("hub-run-b", "working", 2);
    await renderView({
      threads: [coordinator, runningA, runningB, thread("local-work", "working", 3)],
      hubs: [hubInput("live", [coordinator, runningA, runningB], openHub)],
    });

    await expect.element(page.getByTestId("all-devices-hub-live")).toBeVisible();
    expect(layout()).toEqual(["# Working2", "hub:live", "local-work"]);
    const hubRow = page.getByTestId("all-devices-hub-live").element();
    expect(hubRow.textContent).toContain("Hub live");
    expect(hubRow.querySelector('[data-slot="all-devices-status"]')?.textContent).toBe("2 running");
    expect(hubRow.querySelector('[data-slot="all-devices-computer"]')?.textContent).toBe("MacBook");
    await expect.element(page.getByTestId("all-devices-thread-hub-run-a")).not.toBeInTheDocument();

    await page.getByTestId("all-devices-hub-live").getByRole("button").click();
    expect(openHub).toHaveBeenCalledTimes(1);
  });

  it("shows a finished Hub in Recent with the unread dot and its age", async () => {
    const coordinator = thread("hub-done-coord", "unread", 7);
    await renderView({
      threads: [coordinator, thread("recent-read", "read", 2)],
      hubs: [hubInput("finished", [coordinator], () => {})],
    });

    expect(layout()).toEqual(["# Recent", "hub:finished", "recent-read"]);
    const status = page
      .getByTestId("all-devices-hub-finished")
      .element()
      .querySelector('[data-slot="all-devices-status"]')!;
    expect(status.getAttribute("data-status")).toBe("Completed");
    expect(status.querySelector('[role="img"]')).not.toBeNull();
    expect(status.textContent).toBe("7m");
  });

  it("says when there is nothing yet", async () => {
    await renderView({ threads: [] });
    await expect.element(page.getByText("No activity yet")).toBeVisible();
  });
});

describe("SidebarAllDevicesButton", () => {
  it("names the switch and reports whether the view is on", async () => {
    const onClick = vi.fn();
    mounted = await render(<SidebarAllDevicesButton active={false} onClick={onClick} />);
    const button = page.getByRole("button", { name: "Show threads from all devices" });
    await expect.element(button).toHaveAttribute("aria-pressed", "false");
    await button.click();
    expect(onClick).toHaveBeenCalledTimes(1);

    await mounted.rerender(<SidebarAllDevicesButton active onClick={onClick} />);
    await expect
      .element(page.getByRole("button", { name: "Back to projects" }))
      .toHaveAttribute("aria-pressed", "true");
  });
});
