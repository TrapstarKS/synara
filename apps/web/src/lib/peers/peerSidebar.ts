// Sidebar rows for the threads of paired peer computers. Each peer's shell stream
// (DEV-42) fills its store partition; these helpers turn the partitions into
// Activity rows with ids scoped by environment, so equal thread or project ids on
// two computers never merge, and the rows group by computer like built-in hosts.
import { EnvironmentId, type ProjectAgentSummary, ProjectId, ThreadId } from "@synara/contracts";

import { deriveSidebarThreadActivity } from "../../components/Sidebar.logic";
import type { AppState } from "../../storeState";
import { isSidebarThreadVisible } from "../../storeSelectors";
import type { Project, SidebarThreadSummary } from "../../types";
import type { PeerEnvironment } from "./environmentRegistry";
import type { PeerConnectionState } from "./peerConnectionState";
import { derivePeerHubMembership, type PeerHubView } from "./peerHubs";

/** Where a scoped peer row points: the owning computer and its own thread id. */
export interface PeerActivityRow {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly hostName: string;
}

export interface PeerActivityRows {
  readonly threads: SidebarThreadSummary[];
  readonly projectById: Map<ProjectId, Project>;
  /** Every scoped peer thread, the Hubs' included, to the computer that owns it. */
  readonly peerById: Map<ThreadId, PeerActivityRow>;
  /** Each peer's Hubs with their member threads, for the Hubs surface. */
  readonly hubs: PeerHubView[];
  /** Every scoped peer thread of the Activity list and the Hubs, for menus and dialogs. */
  readonly threadById: Map<ThreadId, SidebarThreadSummary>;
  /** Scoped ids of everything that belongs to a peer's Hub (members, coordinators, creations). */
  readonly hubThreadIds: Set<ThreadId>;
}

const scopedKey = (environmentId: EnvironmentId, id: string) =>
  `peer:${JSON.stringify([environmentId, id])}`;

export function peerScopedThreadId(environmentId: EnvironmentId, threadId: string): ThreadId {
  return ThreadId.makeUnsafe(scopedKey(environmentId, threadId));
}

function peerScopedProjectId(environmentId: EnvironmentId, projectId: string): ProjectId {
  return ProjectId.makeUnsafe(scopedKey(environmentId, projectId));
}

/** Read the owning computer and original thread id back from a scoped sidebar key. */
function parsePeerScopedThreadId(
  id: string,
): { environmentId: EnvironmentId; threadId: string } | null {
  if (!id.startsWith("peer:[")) return null;
  try {
    const parsed: unknown = JSON.parse(id.slice("peer:".length));
    return Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
      ? { environmentId: EnvironmentId.makeUnsafe(parsed[0]), threadId: parsed[1] }
      : null;
  } catch {
    return null;
  }
}

/**
 * Only a hydrated shell can establish that a thread is gone. On startup the local
 * list starts empty and a paired computer can have just a partial offline cache.
 * Use every summary on the owning computer, even if its rows are currently hidden.
 */
export function pruneThreadStatusDismissals(
  current: Record<string, string>,
  state: {
    readonly threadsHydrated: boolean;
    readonly sidebarThreadSummaryById: AppState["sidebarThreadSummaryById"];
    readonly peerStateByEnvironmentId: AppState["peerStateByEnvironmentId"];
  },
): Record<string, string> {
  if (!state.threadsHydrated) return current;
  let next = current;
  for (const key of Object.keys(current)) {
    if (Object.hasOwn(state.sidebarThreadSummaryById, key)) continue;
    const peer = parsePeerScopedThreadId(key);
    if (peer) {
      const partition = state.peerStateByEnvironmentId?.[peer.environmentId];
      if (
        !partition?.threadsHydrated ||
        Object.hasOwn(partition.sidebarThreadSummaryById, peer.threadId)
      )
        continue;
    }
    if (next === current) next = { ...current };
    delete next[key];
  }
  return next;
}

/** The chat route of a peer thread (`/computers/$environmentId/$threadId`). */
export function peerThreadRoutePath(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `/computers/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

/** Reads a peer thread route back; any other path is null. */
export function parsePeerThreadRoutePath(
  pathname: string,
): { environmentId: string; threadId: string } | null {
  const match = /^\/computers\/([^/]+)\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    return {
      environmentId: decodeURIComponent(match[1]!),
      threadId: decodeURIComponent(match[2]!),
    };
  } catch {
    return null;
  }
}

/**
 * True when `pathname` opens a thread that belongs to one of a paired computer's Hubs (its
 * coordinator, a member, or what they created): the sidebar then stays on the Hubs surface, as
 * it does for this computer's own Hub threads. Judged from the peer's store partition and its
 * Hub summaries; unknown until the partition has loaded.
 */
export function isPeerHubThreadRoute(input: {
  readonly pathname: string;
  readonly peerStateByEnvironmentId: AppState["peerStateByEnvironmentId"];
  readonly summariesByEnvironmentId?:
    | ReadonlyMap<EnvironmentId, readonly ProjectAgentSummary[]>
    | undefined;
}): boolean {
  const route = parsePeerThreadRoutePath(input.pathname);
  if (!route) return false;
  const environmentId = route.environmentId as EnvironmentId;
  const state = input.peerStateByEnvironmentId?.[environmentId];
  if (!state) return false;
  const membership = derivePeerHubMembership({
    projects: state.projects,
    threads: Object.values(state.sidebarThreadSummaryById),
    summaries: input.summariesByEnvironmentId?.get(environmentId),
  });
  return membership.hubThreadIds.has(route.threadId as ThreadId);
}

function newestFirst(left: SidebarThreadSummary, right: SidebarThreadSummary): number {
  return (
    Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt)
  );
}

/**
 * Builds Activity rows for every registered peer that has a store partition, applying the
 * rules the local list uses: archived threads, threads without a known project and Hub
 * (group) containers stay out, and so does everything a Hub owns (its members, coordinator
 * and what they created), judged from the peer's own summaries. Subagents, sidechats and
 * snoozed rows are filtered by the caller with the same visibility rules as local threads.
 * The Hubs themselves come back as `hubs`. Peers with no partition yet contribute nothing.
 */
export function peerActivityRows(input: {
  readonly peers: readonly PeerEnvironment[];
  readonly peerStateByEnvironmentId: AppState["peerStateByEnvironmentId"];
  /** Each peer's `projectAgent.listSummaries`; a missing entry means not loaded yet. */
  readonly summariesByEnvironmentId?:
    | ReadonlyMap<EnvironmentId, readonly ProjectAgentSummary[]>
    | undefined;
  /** Hides automation runs from Hub member lists like the local setting does. */
  readonly hideAutomationRunThreads?: boolean | undefined;
}): PeerActivityRows {
  const threads: SidebarThreadSummary[] = [];
  const projectById = new Map<ProjectId, Project>();
  const peerById = new Map<ThreadId, PeerActivityRow>();
  const threadById = new Map<ThreadId, SidebarThreadSummary>();
  const hubs: PeerHubView[] = [];
  const hubThreadIds = new Set<ThreadId>();
  for (const peer of input.peers) {
    const environmentId = peer.ref.environmentId;
    const state = input.peerStateByEnvironmentId?.[environmentId];
    if (!state) continue;
    const projectIds = new Set<string>();
    for (const project of state.projects) {
      if (project.kind === "group") continue;
      projectIds.add(project.id);
      const id = peerScopedProjectId(environmentId, project.id);
      projectById.set(id, { ...project, id });
    }
    // Parents of working subagents read as working too, as in the local list.
    const peerThreads = deriveSidebarThreadActivity(Object.values(state.sidebarThreadSummaryById));
    const membership = derivePeerHubMembership({
      projects: state.projects,
      threads: peerThreads,
      summaries: input.summariesByEnvironmentId?.get(environmentId),
    });
    for (const id of membership.hubThreadIds) {
      hubThreadIds.add(peerScopedThreadId(environmentId, id));
    }
    const scoped = new Map<ThreadId, SidebarThreadSummary>();
    const scopeThread = (thread: SidebarThreadSummary): SidebarThreadSummary => {
      const existing = scoped.get(thread.id);
      if (existing) return existing;
      const id = peerScopedThreadId(environmentId, thread.id);
      const next: SidebarThreadSummary = {
        ...thread,
        id,
        projectId: peerScopedProjectId(environmentId, thread.projectId),
        ...(thread.parentThreadId
          ? { parentThreadId: peerScopedThreadId(environmentId, thread.parentThreadId) }
          : {}),
        ...(thread.sourceThreadId
          ? { sourceThreadId: peerScopedThreadId(environmentId, thread.sourceThreadId) }
          : {}),
      };
      scoped.set(thread.id, next);
      peerById.set(id, { environmentId, threadId: thread.id, hostName: peer.name });
      threadById.set(id, next);
      return next;
    };
    for (const thread of peerThreads) {
      if (
        thread.archivedAt ||
        !projectIds.has(thread.projectId) ||
        membership.hubThreadIds.has(thread.id)
      ) {
        continue;
      }
      threads.push(scopeThread(thread));
    }
    const peerThreadById = new Map(peerThreads.map((thread) => [thread.id, thread]));
    for (const project of state.projects) {
      if (project.kind !== "group") continue;
      const summary = membership.summariesByProjectId.get(project.id) ?? null;
      if (summary?.archivedAt != null) continue;
      const coordinatorId = summary?.configured ? summary.coordinatorThreadId : null;
      const coordinator = coordinatorId
        ? (peerThreadById.get(coordinatorId as ThreadId) ?? null)
        : null;
      const members = (membership.memberThreadIdsByProjectId.get(project.id) ?? [])
        .map((id) => peerThreadById.get(id))
        .filter((thread): thread is SidebarThreadSummary => thread !== undefined)
        .filter((thread) => thread.archivedAt == null);
      if (summary?.configured !== true && members.length === 0) continue;
      hubs.push({
        key: `peer-hub:${JSON.stringify([environmentId, project.id])}`,
        environmentId,
        hostName: peer.name,
        project,
        summary,
        coordinatorThread: coordinator && scopeThread(coordinator),
        memberThreads: members
          .filter((thread) =>
            isSidebarThreadVisible(thread, {
              hideAutomationRunThreads: input.hideAutomationRunThreads ?? false,
              includeSnoozed: true,
            }),
          )
          .toSorted(newestFirst)
          .map(scopeThread),
        statusThreads: [...(coordinator ? [coordinator] : []), ...members].map(scopeThread),
      });
    }
  }
  return { threads, projectById, peerById, hubs, threadById, hubThreadIds };
}

/** Colours of a paired computer's connection state, in the thread status pills' palette. */
export interface PeerConnectionTone {
  readonly colorClass: string;
  readonly dotClass: string;
  readonly pulse: boolean;
}

/**
 * How a computer group shows its peer's state. Online shows nothing; a link in progress
 * pulses like "Connecting"; a refusal reads as an error; offline and removed stay muted.
 */
export function peerConnectionStateTone(state: PeerConnectionState): PeerConnectionTone | null {
  switch (state) {
    case "online":
      return null;
    case "connecting":
    case "reconnecting":
      return {
        colorClass: "text-sky-600 dark:text-sky-300/80",
        dotClass: "bg-sky-500 dark:bg-sky-300/80",
        pulse: true,
      };
    case "unauthorized":
    case "expired":
    case "incompatible":
    case "identity-mismatch":
      return {
        colorClass: "text-red-600 dark:text-red-300/90",
        dotClass: "bg-red-500 dark:bg-red-300/90",
        pulse: false,
      };
    case "offline":
    case "removed":
      return {
        colorClass: "text-muted-foreground",
        dotClass: "bg-muted-foreground/60",
        pulse: false,
      };
  }
}
