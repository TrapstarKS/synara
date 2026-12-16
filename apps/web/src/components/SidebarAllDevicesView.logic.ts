// FILE: SidebarAllDevicesView.logic.ts
// Purpose: Pure model for the sidebar's All devices view: one flat list of the threads of this
//          computer and every connected or paired one, in four sections (Needs you, Working,
//          Recent, Settled), with a per-computer filter. Composes the Activity logic.
// Exports: buildAllDevicesModel, resolveAllDevicesActivityIso, resolveAllDevicesWorkingSinceIso,
//          formatAllDevicesElapsed, ALL_DEVICES_RECENT_LIMIT, ALL_DEVICES_LOCAL_COMPUTER_KEY
//          Hubs: each Hub of any computer is one row. Working while a member runs; Recent
//          once it finished: first those with an unseen result, then the latest quiet ones up
//          to the recent limit. Its member threads are never listed on their own.

import type { ProjectAgentSummary, ThreadId } from "@synara/contracts";

import type { Project, SidebarThreadSummary } from "../types";
import {
  hasUnseenCompletion,
  resolveHubActivityIndicator,
  resolveThreadProjectLabel,
  type ThreadStatusPill,
} from "./Sidebar.logic";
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

/** One Hub of any computer, as the All devices view lists it. */
export interface AllDevicesHubInput {
  /** Unique across computers, e.g. `local:<projectId>` or `peer:<environmentId>:<projectId>`. */
  key: string;
  /** The Hub's label, already resolved by the caller. */
  name: string;
  /** `computer:local`, or `computer:<key>` for a paired computer (same keys as the threads). */
  computerKey: string;
  /** Null for this computer. */
  hostName: string | null;
  /** The configured coordinator's thread; clicking the Hub row opens it. */
  coordinatorThreadId: ThreadId;
  /** Coordinator and every member thread; their statuses decide the Hub's state. */
  statusThreads: readonly SidebarThreadSummary[];
  summary: Pick<ProjectAgentSummary, "coordinatorIcon" | "coordinatorColor"> | null;
  onOpen: () => void;
}

/** A Hub row: the running member count, or the unseen result it is finished with. */
export interface AllDevicesHub {
  key: string;
  name: string;
  computerKey: string;
  hostName: string | null;
  summary: AllDevicesHubInput["summary"];
  onOpen: () => void;
  /** Members with a running turn (or inside the working grace window). */
  runningCount: number;
  /** The Hub's own indicator: a Working pill while running, an unseen Completed pill otherwise. */
  activity: ThreadStatusPill | null;
  /** The latest activity across the Hub's threads, for the finished row's time. */
  activityIso: string;
  /** The Hub's threads with an unseen result; clearing the Hub's notification reads them. */
  unseenThreads: SidebarThreadSummary[];
}

/** One row of the Recent section: a finished Hub or a thread, in one time-ordered list. */
export type AllDevicesRecentItem =
  | { kind: "hub"; hub: AllDevicesHub }
  | { kind: "thread"; thread: SidebarThreadSummary };

export interface AllDevicesModel {
  /** Waiting on the user (approval, question, plan, usage limit) or failed. */
  needsYou: SidebarThreadSummary[];
  /** Hubs with running members, one row each; listed before the working threads. */
  workingHubs: AllDevicesHub[];
  working: SidebarThreadSummary[];
  /** Finished Hubs, unseen results first; listed before the recent threads. */
  recentHubs: AllDevicesHub[];
  /** Pinned, then unread, then the latest other rows up to the recent limit. */
  recent: SidebarThreadSummary[];
  /**
   * `recentHubs` and `recent` as the section lists them: pinned threads, then unread threads and
   * Hubs with an unseen result, then the other threads and Hubs, each group newest first.
   */
  recentItems: AllDevicesRecentItem[];
  /** Marked Done, snoozed, and every quiet row past the recent limit. */
  settled: SidebarThreadSummary[];
  /** Every computer with a listed thread or Hub, this computer first; counted before the filter. */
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
  hubs?: readonly AllDevicesHubInput[];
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

/**
 * Groups the Hubs into rows: a Hub with running members is Working, a finished one Recent.
 * A finished Hub whose result was already seen stays in Recent like a read thread, up to
 * `recentLimit` finished Hubs in all; it never vanishes the moment its result is read.
 */
export function buildAllDevicesHubs(
  hubs: readonly AllDevicesHubInput[],
  statusOf: (thread: SidebarThreadSummary) => ThreadStatusPill | null,
  isInWorkingGrace?: (thread: SidebarThreadSummary) => boolean,
  recentLimit = ALL_DEVICES_RECENT_LIMIT,
): { working: AllDevicesHub[]; finished: AllDevicesHub[] } {
  const working: AllDevicesHub[] = [];
  const unseen: AllDevicesHub[] = [];
  const quiet: AllDevicesHub[] = [];
  for (const hub of hubs) {
    const statuses = hub.statusThreads.map((thread) => statusOf(thread));
    const runningCount = hub.statusThreads.filter(
      (thread, index) =>
        resolveActivityPriorityTier(statuses[index] ?? null) === "working" ||
        (isInWorkingGrace?.(thread) ?? false),
    ).length;
    const activity = resolveHubActivityIndicator(statuses);
    const row: AllDevicesHub = {
      key: hub.key,
      name: hub.name,
      computerKey: hub.computerKey,
      hostName: hub.hostName,
      summary: hub.summary,
      onOpen: hub.onOpen,
      runningCount,
      activity,
      activityIso: hub.statusThreads.reduce((latest, thread) => {
        const iso = resolveAllDevicesActivityIso(thread);
        return parseMs(iso) > parseMs(latest) ? iso : latest;
      }, ""),
      unseenThreads: hub.statusThreads.filter(
        (_thread, index) => statuses[index]?.label === "Completed",
      ),
    };
    if (runningCount > 0) working.push(row);
    else if (activity?.label === "Completed") unseen.push(row);
    else quiet.push(row);
  }
  working.sort(
    (left, right) => right.runningCount - left.runningCount || left.key.localeCompare(right.key),
  );
  const byLatestActivity = (left: AllDevicesHub, right: AllDevicesHub) =>
    parseMs(right.activityIso) - parseMs(left.activityIso) || left.key.localeCompare(right.key);
  unseen.sort(byLatestActivity);
  quiet.sort(byLatestActivity);
  const room = Math.max(0, recentLimit - unseen.length);
  return { working, finished: [...unseen, ...quiet.slice(0, room)] };
}

const asThreads = (threads: readonly SidebarThreadSummary[]) =>
  threads.map((thread): AllDevicesRecentItem => ({ kind: "thread", thread }));
const asHubs = (hubs: readonly AllDevicesHub[]) =>
  hubs.map((hub): AllDevicesRecentItem => ({ kind: "hub", hub }));

export function buildAllDevicesModel(input: AllDevicesInput): AllDevicesModel {
  // A Hub's member threads belong to its row alone, so they are never listed individually.
  const hubThreadIds = new Set<ThreadId>();
  const hubCounts = new Map<string, number>();
  for (const hub of input.hubs ?? []) {
    hubCounts.set(hub.computerKey, (hubCounts.get(hub.computerKey) ?? 0) + 1);
    for (const thread of hub.statusThreads) hubThreadIds.add(thread.id);
  }
  const eligible = input.threads.filter(
    (thread) =>
      !hubThreadIds.has(thread.id) &&
      isActivityThread(thread, input.preparingThreadIdSet?.has(thread.id)),
  );
  const groups = groupActivityThreadsByComputer(
    eligible,
    input.hostNameOf,
    input.computerKeyOf,
    input.hubs,
  );
  const computers = groups.map((group) => ({
    key: group.key,
    hostName: group.hostName,
    threadCount: group.threads.length + (hubCounts.get(group.key) ?? 0),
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
  const hubRows = buildAllDevicesHubs(
    (input.hubs ?? []).filter(
      (hub) => computerFilter === null || hub.computerKey === computerFilter,
    ),
    input.statusOf,
    input.isInWorkingGrace,
    input.recentLimit,
  );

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

  // Hubs take their place by time among the threads instead of all going first.
  const itemTime = (item: AllDevicesRecentItem) =>
    parseMs(item.kind === "hub" ? item.hub.activityIso : resolveAllDevicesActivityIso(item.thread));
  const itemKey = (item: AllDevicesRecentItem) =>
    item.kind === "hub" ? item.hub.key : item.thread.id;
  const newestFirst = (left: AllDevicesRecentItem, right: AllDevicesRecentItem) =>
    itemTime(right) - itemTime(left) || itemKey(left).localeCompare(itemKey(right));
  const unseenHubs = hubRows.finished.filter((hub) => hub.activity?.label === "Completed");
  const quietHubs = hubRows.finished.filter((hub) => hub.activity?.label !== "Completed");
  const recentItems = [
    ...asThreads(pinned),
    ...[...asThreads(unread), ...asHubs(unseenHubs)].toSorted(newestFirst),
    ...[...asThreads(quiet.slice(0, room)), ...asHubs(quietHubs)].toSorted(newestFirst),
  ];

  return {
    needsYou: needs,
    workingHubs: hubRows.working,
    working,
    recentHubs: hubRows.finished,
    recent,
    recentItems,
    settled,
    computers,
    computerFilter,
  };
}

export type AllDevicesFilter =
  | "all"
  | "unread"
  | "pinned"
  | "hubs"
  | "errors"
  | "working"
  | "needsYou";

function searchText(text: string): string {
  return text.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase();
}

export function filterAllDevicesItems(
  model: AllDevicesModel,
  input: {
    query: string;
    filter: AllDevicesFilter;
    projectById: ReadonlyMap<string, Project>;
    computerLabel: (thread: SidebarThreadSummary) => string;
    localLabel: string;
    statusOf: AllDevicesInput["statusOf"];
    pinnedThreadIdSet: ReadonlySet<ThreadId>;
  },
): AllDevicesRecentItem[] {
  const terms = searchText(input.query).trim().split(/\s+/).filter(Boolean);
  const matches = (fields: (string | null | undefined)[]) => {
    const text = searchText(fields.join(" "));
    return terms.every((term) => text.includes(term));
  };
  const working = [...asHubs(model.workingHubs), ...asThreads(model.working)];
  const items =
    input.filter === "working"
      ? working
      : input.filter === "needsYou"
        ? asThreads(model.needsYou)
        : [
            ...asThreads(model.needsYou),
            ...working,
            ...model.recentItems,
            ...asThreads(model.settled),
          ];

  return items.filter((item) => {
    if (item.kind === "hub") {
      if (input.filter === "pinned" || input.filter === "errors") return false;
      if (input.filter === "unread" && !item.hub.unseenThreads.length) return false;
      return !terms.length || matches([item.hub.name, item.hub.hostName ?? input.localLabel]);
    }
    const { thread } = item;
    if (input.filter === "hubs") return false;
    if (input.filter === "pinned" && !input.pinnedThreadIdSet.has(thread.id)) return false;
    if (input.filter === "errors" && input.statusOf(thread)?.label !== "Error") return false;
    if (
      input.filter === "unread" &&
      resolveActivityPriorityTier(input.statusOf(thread)) !== "unread"
    )
      return false;
    return (
      !terms.length ||
      matches([
        thread.title,
        resolveThreadProjectLabel(input.projectById.get(thread.projectId)),
        input.computerLabel(thread),
        thread.branch,
        thread.session?.provider ?? thread.modelSelection.provider,
      ])
    );
  });
}
