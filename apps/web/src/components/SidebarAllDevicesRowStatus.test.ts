// FILE: SidebarAllDevicesRowStatus.test.ts
// Purpose: The status an All devices row shows, local and paired-computer threads alike: a finished
//          unseen thread reads as Completed (the classic sidebar's unread dot), a seen or open one
//          does not, and unseen rows sort ahead of quiet ones.
import { ProjectId, ThreadId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import type { SidebarThreadSummary } from "../types";
import { resolveThreadStatusPill, resolveThreadStatusTrailingIndicator } from "./Sidebar.logic";
import { buildAllDevicesModel } from "./SidebarAllDevicesView.logic";

const COMPLETED_AT = "2026-12-10T11:53:00.000Z";

function thread(
  id: string,
  extra: Partial<SidebarThreadSummary> = {},
  turnState: "completed" | "error" = "completed",
): SidebarThreadSummary {
  return {
    id: ThreadId.makeUnsafe(id),
    projectId: ProjectId.makeUnsafe("project-a"),
    title: `Thread ${id}`,
    modelSelection: { provider: "codex", model: "gpt-5" },
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    session: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    archivedAt: null,
    latestTurn: {
      turnId: `turn-${id}`,
      state: turnState,
      requestedAt: "2026-12-10T11:50:00.000Z",
      startedAt: "2026-12-10T11:50:00.000Z",
      completedAt: COMPLETED_AT,
    } as SidebarThreadSummary["latestTurn"],
    parentThreadId: null,
    latestUserMessageAt: null,
    latestHumanMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    hasLiveTailWork: false,
    pendingBackgroundWorkCount: 0,
    ...extra,
  } as SidebarThreadSummary;
}

const statusOf = (row: SidebarThreadSummary) =>
  resolveThreadStatusPill({
    thread: row,
    hasPendingApprovals: row.hasPendingApprovals,
    hasPendingUserInput: row.hasPendingUserInput,
  });

const UNSEEN = "2026-12-10T11:00:00.000Z";
const SEEN = "2026-12-10T11:55:00.000Z";

describe("All devices row status", () => {
  for (const [kind, id] of [
    ["local", "local-thread"],
    ["paired computer", 'peer:["env-studio","thread-1"]'],
  ] as const) {
    it(`shows a finished ${kind} thread as an unseen completion until it is seen`, () => {
      expect(statusOf(thread(id, { lastVisitedAt: UNSEEN }))?.label).toBe("Completed");
      expect(statusOf(thread(id))?.label).toBe("Completed");
      expect(statusOf(thread(id, { lastVisitedAt: SEEN }))).toBeNull();
    });

    it(`drops the ${kind} unread marker while the thread is open and after it is read`, () => {
      const status = statusOf(thread(id, { lastVisitedAt: UNSEEN }));
      expect(resolveThreadStatusTrailingIndicator({ status, isActive: false })?.label).toBe(
        "Completed",
      );
      expect(resolveThreadStatusTrailingIndicator({ status, isActive: true })).toBeNull();
      // "Mark read" records the completion time as the visit.
      expect(statusOf(thread(id, { lastVisitedAt: COMPLETED_AT }))).toBeNull();
    });

    it(`shows a failed ${kind} thread as Error until seen`, () => {
      expect(statusOf(thread(id, { lastVisitedAt: UNSEEN }, "error"))?.label).toBe("Error");
      expect(statusOf(thread(id, { lastVisitedAt: SEEN }, "error"))).toBeNull();
    });
  }

  it("places unseen completions first in Recent and failures in Needs you", () => {
    const rows = [
      thread("seen-newer", { lastVisitedAt: SEEN }, "completed"),
      thread("unseen-older", {
        lastVisitedAt: "2026-12-10T09:00:00.000Z",
        latestTurn: {
          turnId: "t",
          state: "completed",
          requestedAt: "2026-12-10T10:00:00.000Z",
          startedAt: "2026-12-10T10:00:00.000Z",
          completedAt: "2026-12-10T10:05:00.000Z",
        } as SidebarThreadSummary["latestTurn"],
      }),
      thread("failed", { lastVisitedAt: UNSEEN }, "error"),
    ];
    const model = buildAllDevicesModel({
      threads: rows,
      statusOf,
      hostNameOf: () => null,
      pinnedThreadIdSet: new Set(),
    });
    expect(model.needsYou.map((row) => row.id)).toEqual(["failed"]);
    expect(model.recent.map((row) => row.id)).toEqual(["unseen-older", "seen-newer"]);
  });
});
