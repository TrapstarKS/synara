// FILE: SidebarAllDevicesView.logic.ts
// Purpose: Pure model for the sidebar's All devices view: one flat list of the threads of this
//          computer and every connected or paired one, in four sections (Needs you, Working,
//          Recent, Settled), with a per-computer filter. Composes the Activity logic.
// Exports: buildAllDevicesModel, resolveAllDevicesActivityIso, resolveAllDevicesWorkingSinceIso,
//          formatAllDevicesElapsed, ALL_DEVICES_RECENT_LIMIT, ALL_DEVICES_LOCAL_COMPUTER_KEY

import type { ThreadId } from "@synara/contracts";

import type { SidebarThreadSummary } from "../types";
import { hasUnseenCompletion, type ThreadStatusPill } from "./Sidebar.logic";
import {
  groupActivityThreadsByComputer,
  isActivityThread,
  isThreadSettledForActivity,
  resolveActivityPriorityTier,
} from "./SidebarActivityView.logic";

/** Recent keeps pinned and unread rows, then fills up to this many with the latest others. */
export const ALL_DEVICES_RECENT_LIMIT = 8;
/** The key `groupActivityThreadsByComputer` gives this computer. */
export const ALL_DEVICES_LOCAL_COMPUTER_KEY = "computer:local";

export interface AllDevicesComputer {
  /** `computer:local`, or `computer:<key>` for another computer (see the Activity grouping). */
  key: string;
  /** Null for this computer. */
  hostName: string | null;
  threadCount: number;
}

export interface AllDevicesModel {
  /** Waiting on the user (approval, question, plan, usage limit) or failed. */
  needsYou: SidebarThreadSummary[];
  working: SidebarThreadSummary[];
  /** Pinned, then unread, then the latest other rows up to the recent limit. */
  recent: SidebarThreadSummary[];
  /** Marked Done, snoozed, and every quiet row past the recent limit. */
  settled: SidebarThreadSummary[];
  /** Every computer with a listed thread, this computer first; counted before the filter. */
  computers: AllDevicesComputer[];
  /** The filter the sections honour: null when unset or when that computer has no rows. */
  computerFilter: string | null;
}

export interface AllDevicesInput {
  threads: readonly SidebarThreadSummary[];
  /**
   * The status the row shows. A paired computer that is away reports its thread's last known
   * status here, not its link state, so the row keeps its place with its last state.
   */
  statusOf: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  /** Null for this computer. */
  hostNameOf: (thread: SidebarThreadSummary) => string | null;
  /** Separates two computers that share a name; paired computers use their environment. */
  computerKeyOf?: (thread: SidebarThreadSummary) => string | undefined;
  pinnedThreadIdSet: ReadonlySet<ThreadId>;
  settledOverrideByThreadId?: ReadonlyMap<ThreadId, boolean>;
  computerFilter?: string | null;
  /** Threads that just stopped working stay in Working until the grace window passes. */
  isInWorkingGrace?: (thread: SidebarThreadSummary) => boolean;
  preparingThreadIdSet?: ReadonlySet<ThreadId>;
  recentLimit?: number;
}

function parseMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** The row's time: its latest turn's end (or start), a later human send, else its creation. */
export function resolveAllDevicesActivityIso(
  thread: Pick<SidebarThreadSummary, "createdAt" | "latestTurn" | "latestHumanMessageAt">,
): string {
  const turn = thread.latestTurn;
  const candidates = [
    turn?.completedAt,
    turn?.startedAt,
    turn?.requestedAt,
    thread.latestHumanMessageAt,
  ].filter((value): value is string => typeof value === "string" && parseMs(value) > 0);
  let latest = thread.createdAt;
  for (const candidate of candidates) {
    if (parseMs(candidate) > parseMs(latest)) latest = candidate;
  }
  return latest;
}

/** When the running turn started (or was requested); null when no turn is running. */
export function resolveAllDevicesWorkingSinceIso(
  thread: Pick<SidebarThreadSummary, "latestTurn">,
): string | null {
  const turn = thread.latestTurn;
  if (!turn || turn.completedAt) return null;
  return turn.startedAt ?? turn.requestedAt ?? null;
}

/** Compact elapsed time for the Working label: empty under a minute, then 5m, 2h, 3d. */
export function formatAllDevicesElapsed(sinceIso: string | null, nowMs: number): string {
  if (!sinceIso) return "";
  const elapsedMs = nowMs - parseMs(sinceIso);
  if (!(elapsedMs >= 60_000)) return "";
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const byActivityDesc = (left: SidebarThreadSummary, right: SidebarThreadSummary) =>
  parseMs(resolveAllDevicesActivityIso(right)) - parseMs(resolveAllDevicesActivityIso(left)) ||
  left.id.localeCompare(right.id);

// Working rows keep their order while they run: newest start first, never by live updates.
const byWorkingStartDesc = (left: SidebarThreadSummary, right: SidebarThreadSummary) =>
  parseMs(resolveAllDevicesWorkingSinceIso(right) ?? resolveAllDevicesActivityIso(right)) -
    parseMs(resolveAllDevicesWorkingSinceIso(left) ?? resolveAllDevicesActivityIso(left)) ||
  left.id.localeCompare(right.id);

/** True when the row asks something of the user: an answer, a choice, or a failure not yet seen. */
function needsYou(thread: SidebarThreadSummary, status: ThreadStatusPill | null): boolean {
  if (resolveActivityPriorityTier(status) === "waiting") return true;
  return status?.label === "Error" && hasUnseenCompletion(thread);
}

export function buildAllDevicesModel(input: AllDevicesInput): AllDevicesModel {
  const eligible = input.threads.filter((thread) =>
    isActivityThread(thread, input.preparingThreadIdSet?.has(thread.id)),
  );
  const groups = groupActivityThreadsByComputer(eligible, input.hostNameOf, input.computerKeyOf);
  const computers = groups.map((group) => ({
    key: group.key,
    hostName: group.hostName,
    threadCount: group.threads.length,
  }));
  const requestedFilter = input.computerFilter ?? null;
  // A filtered computer that left (removed, or no threads anymore) falls back to all.
  const computerFilter = computers.some((computer) => computer.key === requestedFilter)
    ? requestedFilter
    : null;
  const listed =
    computerFilter === null
      ? eligible
      : (groups.find((group) => group.key === computerFilter)?.threads ?? []);

  const needs: SidebarThreadSummary[] = [];
  const working: SidebarThreadSummary[] = [];
  const pinned: SidebarThreadSummary[] = [];
  const unread: SidebarThreadSummary[] = [];
  const quiet: SidebarThreadSummary[] = [];
  const settled: SidebarThreadSummary[] = [];
  for (const thread of listed) {
    // A snoozed row waits in Settled until the server returns it; pins do not bypass snooze.
    if (thread.snoozedUntil != null) {
      settled.push(thread);
      continue;
    }
    const status = input.statusOf(thread);
    if (needsYou(thread, status)) {
      needs.push(thread);
      continue;
    }
    if (resolveActivityPriorityTier(status) === "working" || input.isInWorkingGrace?.(thread)) {
      working.push(thread);
      continue;
    }
    if (input.pinnedThreadIdSet.has(thread.id)) {
      pinned.push(thread);
      continue;
    }
    if (
      isThreadSettledForActivity(thread, input.settledOverrideByThreadId) &&
      !thread.hasWorkingSubagents
    ) {
      settled.push(thread);
      continue;
    }
    if (resolveActivityPriorityTier(status) === "unread") unread.push(thread);
    else quiet.push(thread);
  }

  needs.sort(byActivityDesc);
  working.sort(byWorkingStartDesc);
  pinned.sort(byActivityDesc);
  unread.sort(byActivityDesc);
  quiet.sort(byActivityDesc);
  const limit = input.recentLimit ?? ALL_DEVICES_RECENT_LIMIT;
  const room = Math.max(0, limit - pinned.length - unread.length);
  const recent = [...pinned, ...unread, ...quiet.slice(0, room)];
  settled.push(...quiet.slice(room));
  settled.sort(byActivityDesc);

  return { needsYou: needs, working, recent, settled, computers, computerFilter };
}
