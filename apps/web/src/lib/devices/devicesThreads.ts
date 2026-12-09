// FILE: devicesThreads.ts
// Purpose: Pure model for the Devices page: threads grouped by computer, then by state,
//          with counters and computer/project filters. Composes the Activity logic.

import type { EnvironmentId, ProjectId, ThreadId } from "@synara/contracts";

import {
  collectActivityScopeOptions,
  groupActivityThreadsByComputer,
  isActivityThread,
  resolveActivityStatusGroup,
  type ActivityScopeOption,
} from "../../components/SidebarActivityView.logic";
import { sortThreadsForSidebar } from "../../components/Sidebar.logic";
import type { Project, SidebarThreadSummary } from "../../types";

/** State sections inside a computer, in render order. */
export type DevicesThreadState = "needsYou" | "working" | "waiting" | "unseenCompleted" | "idle";

export const DEVICES_THREAD_STATE_ORDER: readonly DevicesThreadState[] = [
  "needsYou",
  "working",
  "waiting",
  "unseenCompleted",
  "idle",
];

/** A thread that just stopped working stays in "working" this long, so rows do not flicker. */
export const DEVICES_WORKING_GRACE_MS = 2_000;

export type DevicesThreadCounts = Record<DevicesThreadState, number> & { total: number };

export interface DevicesComputerSection {
  /** `computer:local` for this computer, `computer:<hostName>` for connected ones. */
  key: string;
  hostName: string | null;
  counts: DevicesThreadCounts;
  /** Only non-empty states, in `DEVICES_THREAD_STATE_ORDER`; rows keep their incoming order. */
  states: { state: DevicesThreadState; threads: SidebarThreadSummary[] }[];
}

export interface DevicesThreadsModel {
  computers: DevicesComputerSection[];
  /** Totals across every visible computer, after both filters. */
  totals: DevicesThreadCounts;
  /** Computer filter entries, counted after the project filter but before the computer filter. */
  computerOptions: { key: string; hostName: string | null; threadCount: number }[];
  /** Project filter entries, counted before either filter (same entries as the Activity scope menu). */
  projectOptions: ActivityScopeOption[];
}

export interface DevicesThreadsInput {
  threads: readonly SidebarThreadSummary[];
  /** Null for this computer. */
  hostNameOf: (thread: SidebarThreadSummary) => string | null;
  isRealProject: (projectId: ProjectId) => boolean;
  /** A computer section key to show alone, or null for all computers. */
  computerFilter?: string | null;
  /** Projects to keep (see `resolveActivityScope`), or null for all projects. */
  projectFilterIds?: ReadonlySet<ProjectId> | null;
  /** Threads waiting on another thread; defaults to the shell's `waitingOnChildren`. */
  isWaitingOnThread?: (thread: SidebarThreadSummary) => boolean;
  /** Last time each thread was seen working; see `rememberWorkingThreads`. */
  lastWorkingAtMsByThreadId?: ReadonlyMap<ThreadId, number>;
  nowMs?: number;
  preparingThreadIdSet?: ReadonlySet<ThreadId>;
}

function emptyCounts(): DevicesThreadCounts {
  return { needsYou: 0, working: 0, waiting: 0, unseenCompleted: 0, idle: 0, total: 0 };
}

/** True while the thread's active gateway wait still has unfinished targets. */
export function isThreadWaitingOnThread(
  thread: Pick<SidebarThreadSummary, "waitingOnChildren">,
): boolean {
  return (thread.waitingOnChildren?.length ?? 0) > 0;
}

export function resolveDevicesThreadState(
  thread: SidebarThreadSummary,
  options: Pick<
    DevicesThreadsInput,
    "isWaitingOnThread" | "lastWorkingAtMsByThreadId" | "nowMs"
  > = {},
): DevicesThreadState {
  const group = resolveActivityStatusGroup(thread);
  if (group === "attention") return "needsYou";
  if (group === "running") return "working";
  if ((options.isWaitingOnThread ?? isThreadWaitingOnThread)(thread)) return "waiting";
  const lastWorkingAtMs = options.lastWorkingAtMsByThreadId?.get(thread.id);
  if (
    lastWorkingAtMs !== undefined &&
    options.nowMs !== undefined &&
    options.nowMs - lastWorkingAtMs < DEVICES_WORKING_GRACE_MS
  ) {
    return "working";
  }
  return group === "unseenCompleted" ? "unseenCompleted" : "idle";
}

/**
 * Stamps threads working now with `nowMs` and drops stamps past the grace window,
 * so the caller can keep one map across renders. Returns `previous` when nothing changed.
 */
export function rememberWorkingThreads(
  previous: ReadonlyMap<ThreadId, number>,
  threads: readonly SidebarThreadSummary[],
  nowMs: number,
): ReadonlyMap<ThreadId, number> {
  const next = new Map<ThreadId, number>();
  for (const [threadId, atMs] of previous) {
    if (nowMs - atMs < DEVICES_WORKING_GRACE_MS) next.set(threadId, atMs);
  }
  for (const thread of threads) {
    if (resolveActivityStatusGroup(thread) === "running") next.set(thread.id, nowMs);
  }
  if (next.size === previous.size && [...next].every(([id, atMs]) => previous.get(id) === atMs)) {
    return previous;
  }
  return next;
}

export function buildDevicesThreadsModel(input: DevicesThreadsInput): DevicesThreadsModel {
  const eligible = input.threads.filter((thread) =>
    isActivityThread(thread, input.preparingThreadIdSet?.has(thread.id)),
  );
  const projectFilterIds = input.projectFilterIds ?? null;
  const inProject =
    projectFilterIds === null
      ? eligible
      : eligible.filter((thread) => projectFilterIds.has(thread.projectId));
  const byComputer = groupActivityThreadsByComputer(inProject, input.hostNameOf);
  const computerFilter = input.computerFilter ?? null;

  const totals = emptyCounts();
  const computers: DevicesComputerSection[] = [];
  for (const group of byComputer) {
    if (computerFilter !== null && group.key !== computerFilter) continue;
    const counts = emptyCounts();
    const byState = new Map<DevicesThreadState, SidebarThreadSummary[]>();
    for (const thread of group.threads) {
      const state = resolveDevicesThreadState(thread, input);
      counts[state] += 1;
      totals[state] += 1;
      const rows = byState.get(state);
      if (rows) rows.push(thread);
      else byState.set(state, [thread]);
    }
    counts.total = group.threads.length;
    totals.total += group.threads.length;
    computers.push({
      key: group.key,
      hostName: group.hostName,
      counts,
      states: DEVICES_THREAD_STATE_ORDER.flatMap((state) => {
        const threads = byState.get(state);
        return threads ? [{ state, threads }] : [];
      }),
    });
  }

  return {
    computers,
    totals,
    computerOptions: byComputer.map((group) => ({
      key: group.key,
      hostName: group.hostName,
      threadCount: group.threads.length,
    })),
    projectOptions: collectActivityScopeOptions(
      input.threads,
      input.isRealProject,
      input.preparingThreadIdSet,
    ),
  };
}

/** One computer's slice of the store: the local top-level slices or a peer partition. */
export interface DevicesThreadSource {
  /** Null for this computer. */
  environmentId: EnvironmentId | null;
  /** Null for this computer; the peer's name otherwise. */
  hostName: string | null;
  threads: readonly SidebarThreadSummary[];
  projects: readonly Project[];
}

export interface DevicesThreadOwner {
  environmentId: EnvironmentId | null;
  hostName: string | null;
}

export interface DevicesThreadPool {
  /** Every computer's threads, most recent first. */
  threads: SidebarThreadSummary[];
  /** Owner of a pooled row. Keyed by the row object, since thread ids can repeat across computers. */
  ownerOf: (thread: SidebarThreadSummary) => DevicesThreadOwner;
  projectById: ReadonlyMap<ProjectId, Project>;
}

const LOCAL_OWNER: DevicesThreadOwner = { environmentId: null, hostName: null };

/** Pools the computers' threads and projects for `buildDevicesThreadsModel`. */
export function poolDevicesThreads(sources: readonly DevicesThreadSource[]): DevicesThreadPool {
  const owners = new Map<SidebarThreadSummary, DevicesThreadOwner>();
  const projectById = new Map<ProjectId, Project>();
  const threads: SidebarThreadSummary[] = [];
  for (const source of sources) {
    const owner =
      source.environmentId === null
        ? LOCAL_OWNER
        : { environmentId: source.environmentId, hostName: source.hostName };
    for (const project of source.projects) {
      if (!projectById.has(project.id)) projectById.set(project.id, project);
    }
    for (const thread of source.threads) {
      owners.set(thread, owner);
      threads.push(thread);
    }
  }
  return {
    threads: sortThreadsForSidebar(threads, "updated_at", { attentionFirst: false }),
    ownerOf: (thread) => owners.get(thread) ?? LOCAL_OWNER,
    projectById,
  };
}

/** The (environmentId, threadId) route that opens a peer's thread in this window (DEV-43). */
export function devicesThreadHref(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `/computers/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}
