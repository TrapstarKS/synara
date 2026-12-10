// FILE: SidebarPeerHubs.browser.tsx
// Purpose: Verifies a paired computer's Hub in the Hubs surface: the owner's name beside the Hub,
//          its member threads under the chevron, the activity indicator, and thread actions.
// Layer: Browser UI test

import "../index.css";

import { EnvironmentId, ProjectId, ThreadId, type ProjectAgentSummary } from "@synara/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) =>
    select({ pathname: "/" }),
}));

import type { PeerHubView } from "../lib/peers/peerHubs";
import { peerScopedThreadId } from "../lib/peers/peerSidebar";
import type { SidebarThreadSummary } from "../types";
import type { ThreadStatusPill } from "./Sidebar.logic";
import { SidebarPeerHubItem } from "./SidebarPeerHubs";
import { SidebarMenu, SidebarProvider } from "./ui/sidebar";

const ENV = EnvironmentId.makeUnsafe("env-mac");
const HUB = ProjectId.makeUnsafe("hub-1");

function thread(id: string, title: string): SidebarThreadSummary {
  return {
    id: peerScopedThreadId(ENV, id),
    projectId: HUB,
    title,
    modelSelection: { provider: "codex", model: "gpt-5" },
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    session: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    latestTurn: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    hasLiveTailWork: false,
    pendingBackgroundWorkCount: 0,
  } satisfies SidebarThreadSummary;
}

function makeHub(memberCount: number): PeerHubView {
  const members = Array.from({ length: memberCount }, (_, index) =>
    thread(`worker-${index}`, `Worker ${index}`),
  );
  return {
    // A fresh key per test: open and paging state lives in module stores.
    key: `peer-hub:${crypto.randomUUID()}`,
    environmentId: ENV,
    hostName: "Studio Mac",
    project: {
      id: HUB,
      kind: "group",
      name: "Growth Hub",
      remoteName: "Growth Hub",
      folderName: "growth",
      localName: null,
      cwd: "/hubs/growth",
      defaultModelSelection: null,
      expanded: true,
      scripts: [],
    },
    summary: {
      projectId: HUB,
      configured: true,
      coordinatorName: "Growth",
      coordinatorThreadId: ThreadId.makeUnsafe("coordinator"),
      coordinatorIcon: null,
      coordinatorColor: null,
      coordinatorStatus: "idle",
      revision: 1,
    } as ProjectAgentSummary,
    coordinatorThread: thread("coordinator", "Growth coordinator"),
    memberThreads: members,
    statusThreads: members,
  };
}

let mounted: { unmount(): void | Promise<void> } | null = null;

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
});

async function mount(input: {
  hub: PeerHubView;
  activity?: ThreadStatusPill | null;
  onOpenThread?: (thread: SidebarThreadSummary) => void;
  onThreadContextMenu?: (threadId: ThreadId, position: { x: number; y: number }) => void;
}) {
  mounted = await render(
    <SidebarProvider>
      <SidebarMenu>
        <SidebarPeerHubItem
          hub={input.hub}
          activity={input.activity ?? null}
          needsAttention={false}
          previewLimit={5}
          pageSize={5}
          handlers={{
            statusOf: () => null,
            onOpenThread: input.onOpenThread ?? (() => {}),
            onRenameThread: () => {},
            onThreadRenamePointerUp: () => {},
            onThreadContextMenu: input.onThreadContextMenu ?? (() => {}),
          }}
        />
      </SidebarMenu>
    </SidebarProvider>,
  );
}

describe("SidebarPeerHubItem", () => {
  it("names the owner beside the Hub and opens the coordinator on click", async () => {
    const onOpenThread = vi.fn();
    await mount({ hub: makeHub(2), onOpenThread });
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLButtonElement>('button[aria-label^="Growth"]');
      expect(row?.textContent).toContain("Studio Mac");
      row?.click();
    });
    expect(onOpenThread).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Growth coordinator" }),
    );
  });

  it("lists member threads once opened, a preview page at a time", async () => {
    const onOpenThread = vi.fn();
    const onThreadContextMenu = vi.fn();
    await mount({ hub: makeHub(7), onOpenThread, onThreadContextMenu });
    await vi.waitFor(() => {
      const toggle = document.querySelector<HTMLButtonElement>("button[aria-expanded=false]");
      expect(toggle).not.toBeNull();
      toggle?.click();
    });
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid^="peer-hub-thread-"]')).toHaveLength(5);
    });
    const first = document.querySelector<HTMLElement>('[data-testid^="peer-hub-thread-"]')!;
    first.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 20 }),
    );
    expect(onThreadContextMenu).toHaveBeenCalledWith(expect.stringContaining("worker-0"), {
      x: 10,
      y: 20,
    });
    first.click();
    expect(onOpenThread).toHaveBeenCalledWith(expect.objectContaining({ title: "Worker 0" }));
    const showMore = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Show more",
    );
    showMore?.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid^="peer-hub-thread-"]')).toHaveLength(7);
    });
  });

  it("shows the Hub's activity on its row", async () => {
    await mount({
      hub: makeHub(1),
      activity: {
        label: "Working",
        colorClass: "text-sky-600",
        dotClass: "bg-sky-500",
        pulse: true,
        dismissible: false,
      },
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-slot="hub-activity"][data-status="Working"]'),
      ).not.toBeNull();
    });
  });
});
