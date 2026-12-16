import { describe, expect, it } from "vitest";

import { ProjectId, ThreadId } from "@synara/contracts";

import { activityComputerKey } from "./SidebarActivityView.logic";
import type { SidebarThreadSummary } from "../types";
import { resolveThreadStatusPill } from "./Sidebar.logic";
import {
  ALL_DEVICES_LOCAL_COMPUTER_KEY,
  buildAllDevicesHubs,
  filterAllDevicesItems,
  buildAllDevicesModel,
  type AllDevicesHubInput,
  formatAllDevicesElapsed,
  resolveAllDevicesActivityIso,
  resolveAllDevicesWorkingSinceIso,
} from "./SidebarAllDevicesView.logic";

const PROJECT = ProjectId.makeUnsafe("project-a");

type Kind = "approval" | "error" | "working" | "unread" | "read" | "settled" | "snoozed";

/** A thread whose last turn ended `minutesAgo` before 12:00 (working rows started then). */
function makeThread(
  id: string,
  kind: Kind,
  minutesAgo: number,
  extra: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
  const at = new Date(Date.UTC(2026, 11, 10, 12, 0) - minutesAgo * 60_000).toISOString();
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
      : null,
    createdAt: "2026-12-01T09:00:00.000Z",
    archivedAt: null,
    settledAt: kind === "settled" ? at : null,
    snoozedUntil: kind === "snoozed" ? "2026-12-11T09:00:00.000Z" : null,
    latestTurn: {
      turnId: `turn-${id}`,
      state: running ? "running" : kind === "error" ? "error" : "completed",
      requestedAt: at,
      startedAt: at,
      completedAt: running ? null : at,
    } as SidebarThreadSummary["latestTurn"],
    // Unread and failed rows were never opened after their last turn.
    lastVisitedAt: kind === "unread" || kind === "error" ? undefined : "2026-12-10T12:30:00.000Z",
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

// Approvals are answerable only while the session can take the answer.
const statusOf = (thread: SidebarThreadSummary) =>
  resolveThreadStatusPill({
    thread: thread.hasPendingApprovals
      ? {
          ...thread,
          session: {
            provider: "codex",
            status: "ready",
            createdAt: thread.createdAt,
            updatedAt: thread.createdAt,
            orchestrationStatus: "ready",
          } as SidebarThreadSummary["session"],
        }
      : thread,
    hasPendingApprovals: thread.hasPendingApprovals,
    hasPendingUserInput: thread.hasPendingUserInput,
  });

const HOSTS = new Map<string, string>([
  ["studio-work", "Studio"],
  ["studio-old", "Studio"],
  ["laptop-ask", "Laptop"],
]);
const hostNameOf = (thread: SidebarThreadSummary) => HOSTS.get(thread.id) ?? null;
const ids = (rows: readonly SidebarThreadSummary[]) => rows.map((thread) => thread.id);
const NO_PINS = new Set<ThreadId>();

describe("buildAllDevicesModel", () => {
  const threads = [
    makeThread("read-new", "read", 5),
    makeThread("studio-work", "working", 22),
    makeThread("local-work", "working", 3),
    makeThread("laptop-ask", "approval", 40),
    makeThread("failed", "error", 10),
    makeThread("unread", "unread", 90),
    makeThread("done", "settled", 1),
    makeThread("snoozed", "snoozed", 2),
    makeThread("studio-old", "read", 600),
    makeThread("archived", "working", 1, { archivedAt: "2026-12-10T11:00:00.000Z" }),
    makeThread("child", "approval", 1, { parentThreadId: ThreadId.makeUnsafe("read-new") }),
  ];

  it("filters by the displayed status, including pins, while respecting cleared failures", () => {
    const pinnedThreadIdSet = new Set([ThreadId.makeUnsafe("read-new")]);
    const model = buildAllDevicesModel({ threads, statusOf, hostNameOf, pinnedThreadIdSet });
    const options = {
      query: "",
      projectById: new Map(),
      computerLabel: () => "Studio",
      localLabel: "Mac",
      pinnedThreadIdSet,
      statusOf,
    };
    for (const [filter, expected] of [
      ["needsYou", ["failed", "laptop-ask"]],
      ["errors", ["failed"]],
      ["unread", ["failed", "unread"]],
      ["pinned", ["read-new"]],
      ["working", ["local-work", "studio-work"]],
    ] as const) {
      const items = filterAllDevicesItems(model, { ...options, filter });
      expect(items.map((item) => item.kind === "thread" && item.thread.id)).toEqual(expected);
    }
    for (const filter of ["errors", "unread"] as const) {
      expect(filterAllDevicesItems(model, { ...options, filter, statusOf: () => null })).toEqual(
        [],
      );
    }
  });

  it("sorts every computer's threads into Needs you, Working, Recent and Settled", () => {
    const model = buildAllDevicesModel({
      threads,
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
    });
    // Newest first; a failure nobody looked at asks for the user too.
    expect(ids(model.needsYou)).toEqual(["failed", "laptop-ask"]);
    // Working keeps the newest start on top, so a live update never reorders it.
    expect(ids(model.working)).toEqual(["local-work", "studio-work"]);
    // Unread first, then the latest read rows.
    expect(ids(model.recent)).toEqual(["unread", "read-new", "studio-old"]);
    // Done and snoozed rows wait in Settled; archived and child threads stay out.
    expect(ids(model.settled)).toEqual(["done", "snoozed"]);
    expect(model.computers).toEqual([
      { key: ALL_DEVICES_LOCAL_COMPUTER_KEY, hostName: null, threadCount: 6 },
      { key: "computer:Laptop", hostName: "Laptop", threadCount: 1 },
      { key: "computer:Studio", hostName: "Studio", threadCount: 2 },
    ]);
    expect(model.computerFilter).toBeNull();
  });

  it("caps Recent, keeping pinned and unread rows, and moves the rest to Settled", () => {
    const quiet = Array.from({ length: 6 }, (_, index) =>
      makeThread(`quiet-${index}`, "read", 10 + index),
    );
    const model = buildAllDevicesModel({
      threads: [...quiet, makeThread("unread", "unread", 500), makeThread("pin", "read", 900)],
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: new Set([ThreadId.makeUnsafe("pin")]),
      recentLimit: 4,
    });
    expect(ids(model.recent)).toEqual(["pin", "unread", "quiet-0", "quiet-1"]);
    expect(ids(model.settled)).toEqual(["quiet-2", "quiet-3", "quiet-4", "quiet-5"]);
  });

  it("keeps a pinned row in Recent even when it is marked Done", () => {
    const model = buildAllDevicesModel({
      threads: [makeThread("done", "settled", 1)],
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: new Set([ThreadId.makeUnsafe("done")]),
    });
    expect(ids(model.recent)).toEqual(["done"]);
    expect(model.settled).toEqual([]);
  });

  it("honours a settled override and the working grace window", () => {
    const model = buildAllDevicesModel({
      threads: [makeThread("reopened", "settled", 1), makeThread("just-done", "read", 0)],
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
      settledOverrideByThreadId: new Map([[ThreadId.makeUnsafe("reopened"), false]]),
      isInWorkingGrace: (thread) => thread.id === "just-done",
    });
    expect(ids(model.working)).toEqual(["just-done"]);
    expect(ids(model.recent)).toEqual(["reopened"]);
  });

  it("filters to one computer and falls back to all when that computer has no rows", () => {
    const filtered = buildAllDevicesModel({
      threads,
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
      computerFilter: "computer:Studio",
    });
    expect(filtered.computerFilter).toBe("computer:Studio");
    expect(ids(filtered.working)).toEqual(["studio-work"]);
    expect(ids(filtered.recent)).toEqual(["studio-old"]);
    expect(filtered.needsYou).toEqual([]);
    expect(filtered.computers.map((computer) => computer.threadCount)).toEqual([6, 1, 2]);

    const gone = buildAllDevicesModel({
      threads,
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
      computerFilter: "computer:Removed",
    });
    expect(gone.computerFilter).toBeNull();
    expect(ids(gone.working)).toEqual(["local-work", "studio-work"]);
  });

  it("separates two computers that share a name by their key", () => {
    const model = buildAllDevicesModel({
      threads: [makeThread("one", "read", 1), makeThread("two", "read", 2)],
      statusOf,
      hostNameOf: () => "Mac",
      computerKeyOf: (thread) => `peer:${thread.id}`,
      pinnedThreadIdSet: NO_PINS,
      computerFilter: "computer:peer:two",
    });
    expect(model.computers.map((computer) => computer.key)).toEqual([
      "computer:peer:one",
      "computer:peer:two",
    ]);
    expect(ids(model.recent)).toEqual(["two"]);
  });

  it("places an away computer's rows by their last known status", () => {
    // The caller passes the thread's own status, not the Offline link pill.
    const working = makeThread("studio-work", "working", 22);
    const model = buildAllDevicesModel({
      threads: [working],
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
    });
    expect(ids(model.working)).toEqual(["studio-work"]);
  });
});

describe("All devices row times", () => {
  const NOW = Date.UTC(2026, 11, 10, 12, 0);

  it("reads the latest of the turn and the human send, else the creation", () => {
    const thread = makeThread("t", "read", 30, {
      latestHumanMessageAt: new Date(NOW - 5 * 60_000).toISOString(),
    });
    expect(resolveAllDevicesActivityIso(thread)).toBe(new Date(NOW - 5 * 60_000).toISOString());
    expect(
      resolveAllDevicesActivityIso({ ...thread, latestTurn: null, latestHumanMessageAt: null }),
    ).toBe(thread.createdAt);
  });

  it("measures Working from the running turn's start", () => {
    const working = makeThread("w", "working", 22);
    expect(formatAllDevicesElapsed(resolveAllDevicesWorkingSinceIso(working), NOW)).toBe("22m");
    expect(resolveAllDevicesWorkingSinceIso(makeThread("r", "read", 1))).toBeNull();
    expect(formatAllDevicesElapsed(new Date(NOW - 30_000).toISOString(), NOW)).toBe("");
    expect(formatAllDevicesElapsed(new Date(NOW - 3 * 3_600_000).toISOString(), NOW)).toBe("3h");
    expect(formatAllDevicesElapsed(new Date(NOW - 50 * 3_600_000).toISOString(), NOW)).toBe("2d");
    expect(formatAllDevicesElapsed(null, NOW)).toBe("");
  });
});

describe("All devices hub rows", () => {
  const hubThreads = {
    coordinator: makeThread("hub-coord", "read", 5),
    working: makeThread("hub-work", "working", 4),
    workingToo: makeThread("hub-work-2", "working", 2),
    finishedMember: makeThread("hub-done", "unread", 30),
    quietA: makeThread("hub-quiet-a", "read", 300),
    quietB: makeThread("hub-quiet-b", "read", 400),
  };
  const hub = (
    key: string,
    computerKey: string,
    members: readonly SidebarThreadSummary[],
  ): AllDevicesHubInput => ({
    key,
    name: `Hub ${key}`,
    computerKey,
    hostName: computerKey === ALL_DEVICES_LOCAL_COMPUTER_KEY ? null : "Laptop",
    coordinatorThreadId: members[0]!.id,
    statusThreads: members,
    summary: null,
    onOpen: () => undefined,
  });
  const liveHub = hub("live", ALL_DEVICES_LOCAL_COMPUTER_KEY, [
    hubThreads.coordinator,
    hubThreads.working,
    hubThreads.workingToo,
  ]);
  const finishedHub = hub("finished", ALL_DEVICES_LOCAL_COMPUTER_KEY, [hubThreads.finishedMember]);
  const quietHub = hub("quiet", ALL_DEVICES_LOCAL_COMPUTER_KEY, [
    hubThreads.quietA,
    hubThreads.quietB,
  ]);
  const otherWork = makeThread("other-work", "working", 1);
  const everything = [...Object.values(hubThreads), otherWork];

  it("lists a working Hub once, with its running count, and never its member threads", () => {
    const model = buildAllDevicesModel({
      threads: everything,
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
      hubs: [liveHub],
    });
    expect(model.workingHubs.map((row) => [row.key, row.runningCount])).toEqual([["live", 2]]);
    expect(model.workingHubs[0]?.activity?.label).toBe("Working");
    // Hub members are not listed individually; the unrelated working thread still is.
    expect(ids(model.working)).toEqual(["other-work"]);
    expect(ids(model.recent)).not.toContain("hub-coord");
    expect(ids(model.settled)).not.toContain("hub-quiet-a");
  });

  it("shows a finished Hub in Recent as its unseen result, not in Working", () => {
    const model = buildAllDevicesModel({
      threads: everything,
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
      hubs: [finishedHub],
    });
    expect(model.workingHubs).toEqual([]);
    expect(model.recentHubs.map((row) => [row.key, row.runningCount])).toEqual([["finished", 0]]);
    expect(model.recentHubs[0]?.activity?.label).toBe("Completed");
    expect(ids(model.recent)).not.toContain("hub-done");
  });

  it("keeps a finished Hub whose result was seen in Recent, without its members", () => {
    const model = buildAllDevicesModel({
      threads: everything,
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
      hubs: [quietHub],
    });
    expect(model.workingHubs).toEqual([]);
    // Reading the result must not make the finished Hub disappear from the view.
    expect(model.recentHubs.map((row) => [row.key, row.runningCount])).toEqual([["quiet", 0]]);
    expect(model.recentHubs[0]?.activity).toBeNull();
    const listed = [...model.needsYou, ...model.working, ...model.recent, ...model.settled];
    expect(ids(listed)).not.toContain("hub-quiet-a");
    expect(ids(listed)).not.toContain("hub-quiet-b");
  });

  it("orders finished Hubs by time among the recent threads, not all ahead of them", () => {
    const fresh = makeThread("fresh-read", "read", 2);
    const freshUnread = makeThread("fresh-unread", "unread", 3);
    const model = buildAllDevicesModel({
      threads: [
        hubThreads.finishedMember,
        hubThreads.quietA,
        hubThreads.quietB,
        fresh,
        freshUnread,
      ],
      statusOf,
      hostNameOf,
      pinnedThreadIdSet: NO_PINS,
      hubs: [finishedHub, quietHub],
    });
    // Unread rows (a thread or a Hub with an unseen result) first, each group newest first:
    // the quiet Hub (last active 5h ago) no longer sits above a thread read 2 minutes ago.
    expect(
      model.recentItems.map((item) => (item.kind === "hub" ? item.hub.key : item.thread.id)),
    ).toEqual(["fresh-unread", "finished", "fresh-read", "quiet"]);
    expect(model.recentHubs.find((row) => row.key === "finished")?.unseenThreads).toEqual([
      hubThreads.finishedMember,
    ]);
    expect(model.recentHubs.find((row) => row.key === "quiet")?.unseenThreads).toEqual([]);
  });

  it("counts each Hub once and separates peers with equal host names even with only Hubs", () => {
    const first = activityComputerKey("Laptop", "peer:a");
    const second = activityComputerKey("Laptop", "peer:b");
    const model = buildAllDevicesModel({
      threads: everything,
      statusOf,
      hostNameOf: () => "Laptop",
      computerKeyOf: () => "peer:a",
      pinnedThreadIdSet: NO_PINS,
      hubs: [
        hub("one", first, liveHub.statusThreads),
        hub("two", second, finishedHub.statusThreads),
        hub("three", second, quietHub.statusThreads),
      ],
      computerFilter: second,
    });
    expect(model.computers).toEqual([
      { key: "computer:peer:a", hostName: "Laptop", threadCount: 2 },
      { key: "computer:peer:b", hostName: "Laptop", threadCount: 2 },
    ]);
    expect(model.computerFilter).toBe(second);
    expect(model.recentHubs.map((row) => row.key)).toEqual(["two", "three"]);
    expect(model.working).toEqual([]);
  });

  it("filters Hubs by computer with the thread rows", () => {
    const laptopHub = hub("laptop", "computer:Laptop", [
      makeThread("laptop-hub-work", "working", 3),
    ]);
    const hostOfLaptop = (thread: SidebarThreadSummary) =>
      thread.id.startsWith("laptop") ? "Laptop" : hostNameOf(thread);
    const base = {
      threads: [
        ...everything,
        makeThread("laptop-hub-work", "working", 3),
        makeThread("laptop-x", "read", 9),
      ],
      statusOf,
      hostNameOf: hostOfLaptop,
      pinnedThreadIdSet: NO_PINS,
      hubs: [liveHub, laptopHub],
    };
    const all = buildAllDevicesModel(base);
    expect(all.workingHubs.map((row) => row.key)).toEqual(["live", "laptop"]);
    const laptop = buildAllDevicesModel({ ...base, computerFilter: "computer:Laptop" });
    expect(laptop.computerFilter).toBe("computer:Laptop");
    expect(laptop.workingHubs.map((row) => row.key)).toEqual(["laptop"]);
  });
});

describe("buildAllDevicesHubs", () => {
  it("orders Working Hubs by running count and Recent Hubs by latest activity", () => {
    const busy = makeThread("busy", "working", 2);
    const busyToo = makeThread("busy-2", "working", 3);
    const newerDone = makeThread("newer-done", "unread", 5);
    const olderDone = makeThread("older-done", "unread", 50);
    const hubs: AllDevicesHubInput[] = [
      {
        key: "one",
        name: "One",
        computerKey: ALL_DEVICES_LOCAL_COMPUTER_KEY,
        hostName: null,
        coordinatorThreadId: busy.id,
        statusThreads: [busy],
        summary: null,
        onOpen: () => undefined,
      },
      {
        key: "two",
        name: "Two",
        computerKey: ALL_DEVICES_LOCAL_COMPUTER_KEY,
        hostName: null,
        coordinatorThreadId: busy.id,
        statusThreads: [busy, busyToo],
        summary: null,
        onOpen: () => undefined,
      },
      {
        key: "old",
        name: "Old",
        computerKey: ALL_DEVICES_LOCAL_COMPUTER_KEY,
        hostName: null,
        coordinatorThreadId: olderDone.id,
        statusThreads: [olderDone],
        summary: null,
        onOpen: () => undefined,
      },
      {
        key: "new",
        name: "New",
        computerKey: ALL_DEVICES_LOCAL_COMPUTER_KEY,
        hostName: null,
        coordinatorThreadId: newerDone.id,
        statusThreads: [newerDone],
        summary: null,
        onOpen: () => undefined,
      },
    ];
    const result = buildAllDevicesHubs(hubs, statusOf);
    expect(result.working.map((row) => row.key)).toEqual(["two", "one"]);
    expect(result.finished.map((row) => row.key)).toEqual(["new", "old"]);
    expect(result.finished[0]?.activityIso).toBe(resolveAllDevicesActivityIso(newerDone));
  });

  it("lists unseen Hubs first, then the latest quiet ones up to the recent limit", () => {
    const hubOf = (thread: SidebarThreadSummary): AllDevicesHubInput => ({
      key: String(thread.id),
      name: String(thread.id),
      computerKey: ALL_DEVICES_LOCAL_COMPUTER_KEY,
      hostName: null,
      coordinatorThreadId: thread.id,
      statusThreads: [thread],
      summary: null,
      onOpen: () => undefined,
    });
    const hubs = [
      hubOf(makeThread("quiet-new", "read", 1)),
      hubOf(makeThread("quiet-mid", "read", 20)),
      hubOf(makeThread("quiet-old", "read", 90)),
      hubOf(makeThread("unseen-old", "unread", 60)),
    ];
    const result = buildAllDevicesHubs(hubs, statusOf, undefined, 3);
    expect(result.finished.map((row) => row.key)).toEqual(["unseen-old", "quiet-new", "quiet-mid"]);
  });
});
