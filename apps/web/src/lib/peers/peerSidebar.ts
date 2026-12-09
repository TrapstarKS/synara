// Sidebar rows for the threads of paired peer computers. Each peer's shell stream
// (DEV-42) fills its store partition; these helpers turn the partitions into
// Activity rows with ids scoped by environment, so equal thread or project ids on
// two computers never merge, and the rows group by computer like built-in hosts.
import { type EnvironmentId, ProjectId, ThreadId } from "@synara/contracts";

import type { AppState } from "../../storeState";
import type { Project, SidebarThreadSummary } from "../../types";
import type { PeerEnvironment } from "./environmentRegistry";
import type { PeerConnectionState } from "./peerConnectionState";

/** Where a scoped peer row points: the owning computer and its own thread id. */
export interface PeerActivityRow {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly hostName: string;
}

export interface PeerActivityRows {
  readonly threads: SidebarThreadSummary[];
  readonly projectById: Map<ProjectId, Project>;
  readonly peerById: Map<ThreadId, PeerActivityRow>;
}

const scopedKey = (environmentId: EnvironmentId, id: string) =>
  `peer:${JSON.stringify([environmentId, id])}`;

export function peerScopedThreadId(environmentId: EnvironmentId, threadId: string): ThreadId {
  return ThreadId.makeUnsafe(scopedKey(environmentId, threadId));
}

function peerScopedProjectId(environmentId: EnvironmentId, projectId: string): ProjectId {
  return ProjectId.makeUnsafe(scopedKey(environmentId, projectId));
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
 * Builds Activity rows for every registered peer that has a store partition. Archived
 * threads, threads without a known project and Hub (group) containers stay out, like
 * the built-in remote rows. Peers with no partition yet contribute nothing.
 */
export function peerActivityRows(input: {
  readonly peers: readonly PeerEnvironment[];
  readonly peerStateByEnvironmentId: AppState["peerStateByEnvironmentId"];
}): PeerActivityRows {
  const threads: SidebarThreadSummary[] = [];
  const projectById = new Map<ProjectId, Project>();
  const peerById = new Map<ThreadId, PeerActivityRow>();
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
    for (const thread of Object.values(state.sidebarThreadSummaryById)) {
      if (thread.archivedAt || !projectIds.has(thread.projectId)) continue;
      const id = peerScopedThreadId(environmentId, thread.id);
      peerById.set(id, { environmentId, threadId: thread.id, hostName: peer.name });
      threads.push({
        ...thread,
        id,
        projectId: peerScopedProjectId(environmentId, thread.projectId),
        ...(thread.parentThreadId
          ? { parentThreadId: peerScopedThreadId(environmentId, thread.parentThreadId) }
          : {}),
        ...(thread.sourceThreadId
          ? { sourceThreadId: peerScopedThreadId(environmentId, thread.sourceThreadId) }
          : {}),
      });
    }
  }
  return { threads, projectById, peerById };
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
