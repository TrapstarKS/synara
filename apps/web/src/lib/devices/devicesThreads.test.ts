import { describe, expect, it } from "vitest";

import { EnvironmentId, ProjectId, ThreadId } from "@synara/contracts";

import type { Project, SidebarThreadSummary } from "../../types";
import {
  DEVICES_WORKING_GRACE_MS,
  buildDevicesThreadsModel,
  devicesThreadHref,
  poolDevicesThreads,
  rememberWorkingThreads,
  resolveDevicesThreadState,
} from "./devicesThreads";

const PROJECT_A = ProjectId.makeUnsafe("project-a");
const PROJECT_B = ProjectId.makeUnsafe("project-b");
const COMPLETED_AT = "2026-08-01T10:00:00.000Z";

type Kind = "needsYou" | "working" | "unseenCompleted" | "idle";

function makeThread(
  id: string,
  kind: Kind,
  projectId: ProjectId = PROJECT_A,
  extra: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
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
    updatedAt: COMPLETED_AT,
    archivedAt: null,
    settledAt: null,
    isPinned: false,
    latestTurn: {
      turnId: `turn-${id}`,
      state: "completed",
      requestedAt: COMPLETED_AT,
      startedAt: COMPLETED_AT,
      completedAt: COMPLETED_AT,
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
    ...extra,
  } satisfies SidebarThreadSummary;
}

const HOSTS = new Map<string, string>([
  ["s1", "Studio"],
  ["s2", "Studio"],
  ["l1", "Laptop"],
]);
const hostNameOf = (thread: SidebarThreadSummary) => HOSTS.get(thread.id) ?? null;
const isRealProject = () => true;

const threads = [
  makeThread("a", "idle"),
  makeThread("s1", "working", PROJECT_B),
  makeThread("b", "needsYou"),
  makeThread("l1", "unseenCompleted"),
  makeThread("c", "working", PROJECT_B),
  makeThread("s2", "needsYou"),
  makeThread("d", "unseenCompleted"),
  makeThread("archived", "working", PROJECT_A, { archivedAt: COMPLETED_AT }),
  makeThread("child", "working", PROJECT_A, { parentThreadId: ThreadId.makeUnsafe("a") }),
];

const ids = (rows: readonly SidebarThreadSummary[]) => rows.map((thread) => thread.id);

describe("buildDevicesThreadsModel", () => {
  it("groups by computer, then by state in order, keeping row order and skipping non-activity threads", () => {
    const model = buildDevicesThreadsModel({ threads, hostNameOf, isRealProject });
    expect(
      model.computers.map((computer) => [
        computer.key,
        computer.states.map((group) => [group.state, ids(group.threads)]),
      ]),
    ).toEqual([
      [
        "computer:local",
        [
          ["needsYou", ["b"]],
          ["working", ["c"]],
          ["unseenCompleted", ["d"]],
          ["idle", ["a"]],
        ],
      ],
      ["computer:Laptop", [["unseenCompleted", ["l1"]]]],
      [
        "computer:Studio",
        [
          ["needsYou", ["s2"]],
          ["working", ["s1"]],
        ],
      ],
    ]);
  });

  it("counts per computer and globally", () => {
    const model = buildDevicesThreadsModel({ threads, hostNameOf, isRealProject });
    expect(model.computers.map((computer) => computer.counts)).toEqual([
      { needsYou: 1, working: 1, waiting: 0, unseenCompleted: 1, idle: 1, total: 4 },
      { needsYou: 0, working: 0, waiting: 0, unseenCompleted: 1, idle: 0, total: 1 },
      { needsYou: 1, working: 1, waiting: 0, unseenCompleted: 0, idle: 0, total: 2 },
    ]);
    expect(model.totals).toEqual({
      needsYou: 2,
      working: 2,
      waiting: 0,
      unseenCompleted: 2,
      idle: 1,
      total: 7,
    });
  });

  it("filters by computer while keeping every computer in the filter options", () => {
    const model = buildDevicesThreadsModel({
      threads,
      hostNameOf,
      isRealProject,
      computerFilter: "computer:Studio",
    });
    expect(model.computers.map((computer) => computer.key)).toEqual(["computer:Studio"]);
    expect(model.totals.total).toBe(2);
    expect(model.computerOptions).toEqual([
      { key: "computer:local", hostName: null, threadCount: 4 },
      { key: "computer:Laptop", hostName: "Laptop", threadCount: 1 },
      { key: "computer:Studio", hostName: "Studio", threadCount: 2 },
    ]);
  });

  it("filters by project, keeps order, and recounts computer options but not project options", () => {
    const model = buildDevicesThreadsModel({
      threads,
      hostNameOf,
      isRealProject,
      projectFilterIds: new Set([PROJECT_B]),
    });
    expect(
      model.computers.map((computer) => [
        computer.key,
        computer.states.flatMap((group) => ids(group.threads)),
      ]),
    ).toEqual([
      ["computer:local", ["c"]],
      ["computer:Studio", ["s1"]],
    ]);
    expect(model.totals).toMatchObject({ working: 2, total: 2 });
    expect(model.computerOptions.map((option) => [option.key, option.threadCount])).toEqual([
      ["computer:local", 1],
      ["computer:Studio", 1],
    ]);
    expect(model.projectOptions).toEqual([
      { kind: "project", projectId: PROJECT_A, threadCount: 5 },
      { kind: "project", projectId: PROJECT_B, threadCount: 2 },
    ]);
  });

  it("combines both filters", () => {
    const model = buildDevicesThreadsModel({
      threads,
      hostNameOf,
      isRealProject,
      computerFilter: "computer:local",
      projectFilterIds: new Set([PROJECT_A]),
    });
    expect(model.computers[0]?.states.flatMap((group) => ids(group.threads))).toEqual([
      "b",
      "d",
      "a",
    ]);
    expect(model.totals).toMatchObject({ needsYou: 1, unseenCompleted: 1, idle: 1, total: 3 });
  });

  it("puts threads waiting on another thread in their own state, never over the user's", () => {
    const model = buildDevicesThreadsModel({
      threads,
      hostNameOf,
      isRealProject,
      isWaitingOnThread: (thread) => thread.id === "a" || thread.id === "b",
      computerFilter: "computer:local",
    });
    expect(model.computers[0]?.states.map((group) => [group.state, ids(group.threads)])).toEqual([
      ["needsYou", ["b"]],
      ["working", ["c"]],
      ["waiting", ["a"]],
      ["unseenCompleted", ["d"]],
    ]);
    expect(model.totals.waiting).toBe(1);
  });

  it("reads the wait from the shell's waitingOnChildren by default", () => {
    const waiting = makeThread("w", "idle", PROJECT_A, {
      waitingOnChildren: [ThreadId.makeUnsafe("child")],
    });
    expect(resolveDevicesThreadState(waiting)).toBe("waiting");
    expect(resolveDevicesThreadState({ ...waiting, waitingOnChildren: [] })).toBe("idle");
    const blockedOnUser = makeThread("n", "needsYou", PROJECT_A, {
      waitingOnChildren: [ThreadId.makeUnsafe("child")],
    });
    expect(resolveDevicesThreadState(blockedOnUser)).toBe("needsYou");
  });
});

describe("working grace", () => {
  const nowMs = 1_000_000;
  const working = makeThread("w", "working");
  const stopped = makeThread("w", "unseenCompleted");

  it("keeps a thread working for the grace window after it stops, then lets it go", () => {
    const seen = rememberWorkingThreads(new Map(), [working], nowMs);
    expect(seen.get(working.id)).toBe(nowMs);
    const inGrace = {
      lastWorkingAtMsByThreadId: seen,
      nowMs: nowMs + DEVICES_WORKING_GRACE_MS - 1,
    };
    expect(resolveDevicesThreadState(stopped, inGrace)).toBe("working");
    const after = { lastWorkingAtMsByThreadId: seen, nowMs: nowMs + DEVICES_WORKING_GRACE_MS };
    expect(resolveDevicesThreadState(stopped, after)).toBe("unseenCompleted");
  });

  it("does not hold back a thread that now needs the user", () => {
    const seen = rememberWorkingThreads(new Map(), [working], nowMs);
    expect(
      resolveDevicesThreadState(makeThread("w", "needsYou"), {
        lastWorkingAtMsByThreadId: seen,
        nowMs,
      }),
    ).toBe("needsYou");
  });

  it("drops expired stamps and returns the same map when nothing changed", () => {
    const seen = rememberWorkingThreads(new Map(), [working], nowMs);
    expect(rememberWorkingThreads(seen, [stopped], nowMs + 1)).toBe(seen);
    expect(rememberWorkingThreads(seen, [stopped], nowMs + DEVICES_WORKING_GRACE_MS).size).toBe(0);
  });
});

describe("poolDevicesThreads", () => {
  const STUDIO = EnvironmentId.makeUnsafe("env-studio");
  const project = (id: ProjectId) => ({ id, kind: "project" }) as Project;

  it("keeps each row's owner even when thread ids repeat across computers", () => {
    const local = makeThread("same", "idle", PROJECT_A, { updatedAt: "2026-08-01T10:00:00.000Z" });
    const remote = makeThread("same", "working", PROJECT_B, {
      updatedAt: "2026-08-01T12:00:00.000Z",
    });
    const pool = poolDevicesThreads([
      { environmentId: null, hostName: null, threads: [local], projects: [project(PROJECT_A)] },
      {
        environmentId: STUDIO,
        hostName: "Studio",
        threads: [remote],
        projects: [project(PROJECT_B)],
      },
    ]);

    expect(pool.threads).toEqual([remote, local]);
    expect(pool.ownerOf(remote)).toEqual({ environmentId: STUDIO, hostName: "Studio" });
    expect(pool.ownerOf(local)).toEqual({ environmentId: null, hostName: null });
    expect([...pool.projectById.keys()]).toEqual([PROJECT_A, PROJECT_B]);

    const model = buildDevicesThreadsModel({
      threads: pool.threads,
      hostNameOf: (thread) => pool.ownerOf(thread).hostName,
      isRealProject,
    });
    expect(model.computers.map((computer) => [computer.key, computer.counts.total])).toEqual([
      ["computer:local", 1],
      ["computer:Studio", 1],
    ]);
  });

  it("addresses a peer thread by environment and thread id", () => {
    expect(devicesThreadHref(STUDIO, ThreadId.makeUnsafe("t/1"))).toBe(
      "/computers/env-studio/t%2F1",
    );
  });
});
