// FILE: peerHubs.ts
// Purpose: Which threads of a paired computer belong to one of its Hubs, so the Activity list
//          leaves them out (as it does for this computer's own Hubs) and the Hubs surface can
//          list each peer's Hubs with their member threads. Pure: the peer's store partition
//          and its `projectAgent.listSummaries` result go in, membership comes out.
// Layer: Peer sidebar logic
// Depends on: the same Hub helpers the local Activity lists use (`mayBelongToGroup`,
//             `isGroupThreadRoute`), so a Hub worker is a worker on both computers.

import type { EnvironmentId, ProjectAgentSummary, ProjectId, ThreadId } from "@synara/contracts";

import { mayBelongToGroup } from "../../components/Sidebar.logic";
import type { Project, SidebarThreadSummary } from "../../types";

/** One computer's Hub membership, keyed by that computer's own thread and project ids. */
export interface PeerHubMembership {
  readonly groupProjectIds: ReadonlySet<ProjectId>;
  readonly summariesByProjectId: ReadonlyMap<ProjectId, ProjectAgentSummary>;
  /** Configured coordinators: hidden everywhere, they are the Hub's own row. */
  readonly coordinatorThreadIds: ReadonlySet<string>;
  /** Everything the Activity list must not show: members, coordinators, container threads and
   *  the threads those agents created. */
  readonly hubThreadIds: ReadonlySet<ThreadId>;
  /** The threads listed under each Hub, coordinator excluded, descendants included. */
  readonly memberThreadIdsByProjectId: ReadonlyMap<ProjectId, readonly ThreadId[]>;
}

const EMPTY_SET: ReadonlySet<never> = new Set();

/**
 * Splits a peer's threads into the ones that belong to a Hub and the rest.
 *
 * A worker runs in an ordinary repository project, so only the Hub's member list or the
 * coordinator named as its creator tells it from a normal chat. The member list arrives with
 * the summaries; the creator is known from the partition alone, so workers are already out
 * of the list on the first paint, before the summaries load.
 */
export function derivePeerHubMembership(input: {
  readonly projects: readonly Pick<Project, "id" | "kind">[];
  readonly threads: readonly SidebarThreadSummary[];
  /** `undefined` until the peer's summaries have loaded once. */
  readonly summaries: readonly ProjectAgentSummary[] | undefined;
}): PeerHubMembership {
  const groupProjectIds = new Set<ProjectId>(
    input.projects.filter((project) => project.kind === "group").map((project) => project.id),
  );
  const summariesByProjectId = new Map<ProjectId, ProjectAgentSummary>(
    (input.summaries ?? []).map((summary) => [summary.projectId, summary]),
  );
  if (groupProjectIds.size === 0 && summariesByProjectId.size === 0) {
    return {
      groupProjectIds,
      summariesByProjectId,
      coordinatorThreadIds: EMPTY_SET,
      hubThreadIds: EMPTY_SET,
      memberThreadIdsByProjectId: new Map(),
    };
  }

  const coordinatorThreadIds = new Set<string>();
  const hubByCoordinatorId = new Map<string, ProjectId>();
  for (const summary of summariesByProjectId.values()) {
    if (summary.configured && summary.coordinatorThreadId) {
      coordinatorThreadIds.add(summary.coordinatorThreadId);
      hubByCoordinatorId.set(summary.coordinatorThreadId, summary.projectId);
    }
  }
  // Threads of a Hub's own container are its coordinators and chats; workers they start
  // name them as creator.
  const creatorHubById = new Map<string, ProjectId>(hubByCoordinatorId);
  for (const thread of input.threads) {
    if (groupProjectIds.has(thread.projectId)) creatorHubById.set(thread.id, thread.projectId);
  }
  const creatorThreadIds = new Set<string>(creatorHubById.keys());

  const hubThreadIds = new Set<ThreadId>();
  const hubByThreadId = new Map<ThreadId, ProjectId>();
  const claim = (threadId: ThreadId, hubProjectId: ProjectId | undefined) => {
    hubThreadIds.add(threadId);
    if (hubProjectId !== undefined && !hubByThreadId.has(threadId)) {
      hubByThreadId.set(threadId, hubProjectId);
    }
  };

  for (const summary of summariesByProjectId.values()) {
    for (const memberId of summary.memberThreadIds ?? []) {
      claim(memberId as ThreadId, summary.projectId);
    }
  }
  for (const thread of input.threads) {
    if (coordinatorThreadIds.has(thread.id)) {
      claim(thread.id, hubByCoordinatorId.get(thread.id));
      continue;
    }
    if (groupProjectIds.has(thread.projectId)) {
      claim(thread.id, thread.projectId);
      continue;
    }
    if (
      mayBelongToGroup({
        threadId: thread.id,
        projectId: thread.projectId,
        creationSource: thread.creationSource,
        sourceThreadId: thread.sourceThreadId,
        groupProjectIds,
        summariesByProjectId,
        coordinatorThreadIds: creatorThreadIds,
        membersLoaded: true,
      })
    ) {
      const creatorHub = thread.sourceThreadId ? creatorHubById.get(thread.sourceThreadId) : null;
      claim(thread.id, hubByThreadId.get(thread.id) ?? creatorHub ?? undefined);
    }
  }

  // What a Hub agent created belongs to the Hub as well, however deep it goes.
  const childrenByCreatorId = new Map<ThreadId, SidebarThreadSummary[]>();
  for (const thread of input.threads) {
    for (const creatorId of [thread.parentThreadId, thread.sourceThreadId]) {
      if (!creatorId) continue;
      const children = childrenByCreatorId.get(creatorId);
      if (children) children.push(thread);
      else childrenByCreatorId.set(creatorId, [thread]);
    }
  }
  const queue = [...hubThreadIds];
  for (let index = 0; index < queue.length; index += 1) {
    const creatorId = queue[index]!;
    for (const child of childrenByCreatorId.get(creatorId) ?? []) {
      if (hubThreadIds.has(child.id)) continue;
      claim(child.id, hubByThreadId.get(creatorId));
      queue.push(child.id);
    }
  }

  const memberThreadIdsByProjectId = new Map<ProjectId, ThreadId[]>();
  for (const [threadId, projectId] of hubByThreadId) {
    if (coordinatorThreadIds.has(threadId)) continue;
    const members = memberThreadIdsByProjectId.get(projectId);
    if (members) members.push(threadId);
    else memberThreadIdsByProjectId.set(projectId, [threadId]);
  }

  return {
    groupProjectIds,
    summariesByProjectId,
    coordinatorThreadIds,
    hubThreadIds,
    memberThreadIdsByProjectId,
  };
}

/** One Hub of a paired computer, ready to list: its row, status threads and member rows. */
export interface PeerHubView {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly hostName: string;
  /** The Hub's container on its own computer. */
  readonly project: Project;
  readonly summary: ProjectAgentSummary | null;
  /** The coordinator thread (scoped id), when the Hub has one this window knows. */
  readonly coordinatorThread: SidebarThreadSummary | null;
  /** Member threads (scoped ids) for the Hub's list: top-level, current, newest first. */
  readonly memberThreads: readonly SidebarThreadSummary[];
  /** Coordinator and every member thread (scoped ids), for the Hub's activity indicator. */
  readonly statusThreads: readonly SidebarThreadSummary[];
}
