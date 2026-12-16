import "../../../index.css";

import { EnvironmentId, ProjectId, ThreadId } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { appHistory } from "~/appNavigation";
import type { MateComputer } from "~/mates/remoteMates.logic";
import type { WorkspaceMateSummary } from "~/lib/hosts/workspaceFrame";
import type { WorkspaceSession } from "~/lib/hosts/workspaceSessions";
import { useMatesSidebarView } from "~/mates/matesSidebarView";
import { EMPTY_MATES_DATA } from "~/mates/matesState.logic";
import { useMatesStore } from "~/mates/matesStore";
import { makeMate } from "~/mates/matesTestFixtures";

import { useMateEditor } from "../editor/mateEditorStore";
import { MatesSidebar } from "./MatesSidebar";

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useLocation: (options?: { select?: (location: unknown) => unknown }) => {
    const location = { pathname: "/mates", searchStr: "" };
    return options?.select ? options.select(location) : location;
  },
  useSearch: () => ({}),
  useNavigate: () => vi.fn(),
}));

const NO_MATES_YET = "No mates yet. Create one, or start with a ready-made team of mates.";
const WORKS_ALONE =
  "SynMate works alone for now. Add mates it can hand work to, or start with a ready-made team.";

const synMate = makeMate({ id: ProjectId.makeUnsafe("main"), kind: "main", name: "SynMate" });
const pinnedMate = makeMate({ id: ProjectId.makeUnsafe("bot"), name: "SynaraBot", pinned: true });

const summary = (overrides: Partial<WorkspaceMateSummary>): WorkspaceMateSummary => ({
  id: ProjectId.makeUnsafe("remote-mate"),
  kind: "mate",
  name: "Builder",
  role: "Builds",
  mascot: { shape: "clover", color: "#2fb36b" },
  pinned: false,
  threadId: ThreadId.makeUnsafe("remote-thread"),
  status: "idle",
  unread: false,
  preview: null,
  ...overrides,
});

const computer = (
  hostId: string,
  hostName: string,
  mates: readonly WorkspaceMateSummary[],
): WorkspaceSession =>
  ({
    host: { hostId, hostName, executionScope: { environmentId: `env-${hostId}` } },
    summary: { mates },
  }) as unknown as WorkspaceSession;

async function renderSidebar(
  mates: Parameters<typeof makeMate>[0][],
  sessions: MateComputer[] = [],
) {
  useMatesStore.setState({
    status: "ready",
    data: { ...EMPTY_MATES_DATA, mates: mates.map(makeMate) },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const screen = await render(
    <QueryClientProvider client={client}>
      <div style={{ width: 340, height: 640, overflow: "auto" }}>
        <MatesSidebar sessions={sessions} />
      </div>
    </QueryClientProvider>,
  );
  return { screen, client };
}

describe("MatesSidebar across computers", () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await cleanup?.();
    cleanup = null;
    vi.restoreAllMocks();
    useMatesStore.setState(useMatesStore.getInitialState(), true);
    useMatesSidebarView.setState(useMatesSidebarView.getInitialState(), true);
    useMateEditor.setState(useMateEditor.getInitialState(), true);
  });

  const track = ({ screen, client }: Awaited<ReturnType<typeof renderSidebar>>) => {
    cleanup = async () => {
      await screen.unmount();
      client.clear();
    };
    return screen;
  };

  it("shows notification settings in the installed Mates app", async () => {
    const manifest = document.createElement("link");
    manifest.rel = "manifest";
    manifest.href = "/mates/manifest.webmanifest";
    document.head.append(manifest);
    try {
      const screen = track(await renderSidebar([synMate]));
      await expect.element(screen.getByRole("button", { name: "Notifications" })).toBeVisible();
    } finally {
      manifest.remove();
    }
  });

  it("does not say No mates yet over a pinned mate", async () => {
    const screen = track(await renderSidebar([synMate, pinnedMate]));
    await expect
      .element(screen.getByRole("button", { name: "SynaraBot", exact: true }))
      .toBeVisible();
    expect(screen.getByText(NO_MATES_YET).query()).toBeNull();
    expect(screen.getByText(WORKS_ALONE).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Notifications" }).query()).toBeNull();
    // One computer: no filter to offer.
    expect(screen.getByRole("group", { name: "Computers" }).query()).toBeNull();
  });

  it("offers the first mate beside a SynMate that works alone", async () => {
    const screen = track(await renderSidebar([synMate]));
    await expect.element(screen.getByText(WORKS_ALONE)).toBeVisible();
    expect(screen.getByText(NO_MATES_YET).query()).toBeNull();
    const pinned = screen.getByRole("group", { name: "Pinned mates" });
    await pinned.getByRole("button", { name: "New mate", exact: true }).click();
    expect(useMateEditor.getState()).toMatchObject({
      open: true,
      target: { mode: "create", template: null },
    });
  });

  it("opens the paired computer's chat even when a local mate has the same id", async () => {
    const push = vi.spyOn(appHistory, "push").mockImplementation(() => {});
    const screen = track(
      await renderSidebar(
        [synMate],
        [
          {
            peerEnvironmentId: EnvironmentId.makeUnsafe("peer-1"),
            host: { hostId: "peer:peer-1", hostName: "Paired Mac" },
            summary: {
              mates: [summary({ id: synMate.id, name: "Paired builder", status: "waiting" })],
            },
          },
        ],
      ),
    );
    await expect
      .element(screen.getByRole("button", { name: /Paired builder Paired Mac/ }))
      .toBeVisible();
    await screen.getByText("Paired builder").click();
    expect(push).toHaveBeenCalledWith("/computers/peer-1/remote-thread?surface=mates");
  });

  it("shows each origin in All and lets the reader isolate either computer", async () => {
    const activityAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const screen = track(
      await renderSidebar(
        [synMate, pinnedMate],
        [
          computer("mini", "Mac mini", [
            summary({ id: ProjectId.makeUnsafe("r-main"), kind: "main", name: "SynMate" }),
            summary({ preview: "Tests pass.", activityAt }),
          ]),
        ],
      ),
    );
    const filter = screen.getByRole("group", { name: "Computers" });
    await expect
      .element(filter.getByRole("button", { name: "All", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: "SynMate, Mac mini", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "SynMate, This computer", exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("Tests pass.")).toBeVisible();
    await filter.getByRole("button", { name: "This computer", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "SynaraBot", exact: true }))
      .toBeVisible();
    expect(screen.getByRole("group", { name: "Pinned mates" }).elements()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "SynMate", exact: true }).elements()).toHaveLength(1);
    expect(screen.getByText("Tests pass.").query()).toBeNull();
    expect(screen.getByText(NO_MATES_YET).query()).toBeNull();

    // The filter swaps the list for that computer's: its SynMate is the one SynMate tile.
    await filter.getByRole("button", { name: "Mac mini", exact: true }).click();
    await expect
      .element(filter.getByRole("button", { name: "Mac mini", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(filter.getByRole("button", { name: "This computer", exact: true }))
      .toHaveAttribute("aria-pressed", "false");
    await expect.element(screen.getByText("Tests pass.")).toBeVisible();
    expect(screen.getByRole("button", { name: "SynaraBot", exact: true }).query()).toBeNull();
    expect(screen.getByRole("group", { name: "Pinned mates" }).elements()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "SynMate", exact: true }).elements()).toHaveLength(1);
    // A row from another computer shows when its mate last did something.
    expect(document.querySelector(`time[datetime="${activityAt}"]`)).not.toBeNull();
    expect(screen.getByText(NO_MATES_YET).query()).toBeNull();
  });

  it("marks a computer that needs you in the filter, and lists its waiting mate once picked", async () => {
    const screen = track(
      await renderSidebar(
        [synMate, pinnedMate],
        [
          computer("mini", "Mac mini", [
            summary({ status: "waiting", preview: "Approve the deploy?" }),
          ]),
        ],
      ),
    );
    const filter = screen.getByRole("group", { name: "Computers" });
    const pill = filter.getByRole("button", { name: "Mac mini Needs you", exact: true });
    await expect.element(pill).toBeVisible();
    await expect
      .element(screen.getByRole("group", { name: "Needs you", exact: true }))
      .toBeVisible();
    await pill.click();
    const needsYou = screen.getByRole("group", { name: "Needs you", exact: true });
    await expect.element(needsYou.getByText("Waiting for you: Approve the deploy?")).toBeVisible();
  });
});
