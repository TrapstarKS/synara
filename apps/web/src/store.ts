import { Fragment, type ReactNode, createElement, useEffect } from "react";
import {
  type EnvironmentId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamEvent,
  type SpaceId,
  type ThreadId,
} from "@synara/contracts";
import { Debouncer } from "@tanstack/react-pacer";
import { resolveThreadBranchRegressionGuard } from "@synara/shared/git";
import { create } from "zustand";

import {
  normalizeProjectAppearance,
  projectAppearanceEquals,
  type ProjectAppearance,
} from "./lib/projectAppearance";
import { resolveCreateBranchFlowCompletedMerge } from "./storeNormalization";
import {
  applySpaceOrder,
  applyShellEvent,
  applyThreadUpdate,
  type ApplyShellEventOptions,
  clearThreadDetailSyncFailureInClientState,
  evictThreadDetailFromClientState,
  markThreadDetailSyncFailedInClientState,
  removeDeletedProjectFromClientState,
  removeDeletedThreadFromClientState,
  syncServerReadModel,
  syncServerShellSnapshot,
  syncServerThreadDetail,
  syncServerThreadDetailHotPath,
} from "./storeProjection";
import {
  applyEnvironmentOrchestrationEvents,
  applyEnvironmentOrchestrationEventsHotPath,
  applyOrchestrationEvents,
  applyOrchestrationEventsHotPath,
} from "./storeEventReducer";
import { readLocalEnvironmentId } from "./lib/peers/environmentRegistry";
import { forgetPeerShell, readCachedPeerShells, recordPeerShellSnapshot } from "./peerShellCache";
import { persistState, readPersistedState, rememberProjectState } from "./storePersistence";
import {
  initialState,
  removeEnvironmentState,
  selectEnvironmentState,
  threadRefStorageKey,
  updateEnvironmentState,
  type AppState,
  type EnvironmentState,
  type ThreadRef,
} from "./storeState";
import { getThreadFromState } from "./threadDerivation";
import { persistThreadVisitedState, publishThreadSeen } from "./threadVisitedPersistence";
import type { Project, Thread, ThreadWorkspacePatch } from "./types";

type ReadModelThread = OrchestrationReadModel["threads"][number];

export type { AppState, EnvironmentState, ThreadRef } from "./storeState";
export {
  EMPTY_ENVIRONMENT_STATE,
  EMPTY_THREAD_IDS,
  removeEnvironmentState,
  PEER_THREAD_KEY_PREFIX,
  selectEnvironmentState,
  threadRefStorageKey,
  updateEnvironmentState,
} from "./storeState";
export {
  applySpaceOrder,
  applyShellEvent,
  clearThreadDetailSyncFailureInClientState,
  evictThreadDetailFromClientState,
  markThreadDetailSyncFailedInClientState,
  removeDeletedProjectFromClientState,
  removeDeletedThreadFromClientState,
  syncServerReadModel,
  syncServerShellSnapshot,
  syncServerThreadDetail,
  syncServerThreadDetailHotPath,
} from "./storeProjection";
export {
  applyEnvironmentOrchestrationEvents,
  applyEnvironmentOrchestrationEventsHotPath,
  applyOrchestrationEvents,
  applyOrchestrationEventsHotPath,
} from "./storeEventReducer";

// ── Environment partitions ───────────────────────────────────────────

/**
 * Maps an environment id to its partition key: `null` for the local environment
 * (top-level slices), the id itself for a peer. The local id comes from the
 * environment registry, falling back to the window's frozen execution context.
 */
export function resolvePeerEnvironmentId(
  environmentId: EnvironmentId | null | undefined,
): EnvironmentId | null {
  if (!environmentId) return null;
  return environmentId === readLocalEnvironmentId() ? null : environmentId;
}

/**
 * Key of `ref` in client-side records indexed by thread id (composer drafts, terminal
 * state, prewarm). Local threads keep their bare id; peer threads get an
 * environment-prefixed key. See `threadRefStorageKey`.
 */
export function threadRefKey(ref: ThreadRef): ThreadId {
  return threadRefStorageKey(resolvePeerEnvironmentId(ref.environmentId), ref.threadId);
}

/** The state of the environment that owns `ref`. Local refs read the top-level slices. */
export function selectEnvironmentStateForRef(
  state: AppState,
  ref: Pick<ThreadRef, "environmentId">,
): EnvironmentState {
  return selectEnvironmentState(state, resolvePeerEnvironmentId(ref.environmentId));
}

export function selectThreadByRef(state: AppState, ref: ThreadRef): Thread | undefined {
  return getThreadFromState(selectEnvironmentStateForRef(state, ref), ref.threadId);
}

/** Like `createThreadSelector`, but scoped to the thread's environment. */
export function createThreadRefSelector(
  ref: ThreadRef | null | undefined,
): (state: AppState) => Thread | undefined {
  return (state) => (ref ? selectThreadByRef(state, ref) : undefined);
}

const debouncedPersistState = new Debouncer(
  (state: AppState) => {
    persistState(state);
    persistThreadVisitedState(state);
  },
  { wait: 500 },
);

export function persistAppStateNow(state: AppState = useStore.getState()): void {
  persistState(state);
  persistThreadVisitedState(state, { force: true });
}
export function markThreadVisited(
  state: AppState,
  threadId: ThreadId,
  visitedAt?: string,
): AppState {
  const at = visitedAt ?? new Date().toISOString();
  const visitedAtMs = Date.parse(at);
  return applyThreadUpdate(
    state,
    threadId,
    (thread) => {
      const previousVisitedAtMs = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : NaN;
      if (
        Number.isFinite(previousVisitedAtMs) &&
        Number.isFinite(visitedAtMs) &&
        previousVisitedAtMs >= visitedAtMs
      ) {
        return thread;
      }
      return { ...thread, lastVisitedAt: at };
    },
    { recomputeSummarySignals: false },
  );
}

export function markThreadUnread(state: AppState, threadId: ThreadId): AppState {
  return applyThreadUpdate(state, threadId, (thread) => {
    if (!thread.latestTurn?.completedAt) return thread;
    const latestTurnCompletedAtMs = Date.parse(thread.latestTurn.completedAt);
    if (Number.isNaN(latestTurnCompletedAtMs)) return thread;
    const unreadVisitedAt = new Date(latestTurnCompletedAtMs - 1).toISOString();
    if (thread.lastVisitedAt === unreadVisitedAt) return thread;
    return { ...thread, lastVisitedAt: unreadVisitedAt };
  });
}

export function toggleProject(state: AppState, projectId: Project["id"]): AppState {
  return {
    ...state,
    projects: state.projects.map((p) => (p.id === projectId ? { ...p, expanded: !p.expanded } : p)),
  };
}

export function setProjectExpanded(
  state: AppState,
  projectId: Project["id"],
  expanded: boolean,
): AppState {
  let changed = false;
  const projects = state.projects.map((p) => {
    if (p.id !== projectId || p.expanded === expanded) return p;
    changed = true;
    return { ...p, expanded };
  });
  return changed ? { ...state, projects } : state;
}

export function setAllProjectsExpanded(state: AppState, expanded: boolean): AppState {
  let changed = false;
  const projects = state.projects.map((project) => {
    if (project.expanded === expanded) return project;
    changed = true;
    return { ...project, expanded };
  });
  return changed ? { ...state, projects } : state;
}

export function collapseProjectsExcept(
  state: AppState,
  activeProjectId: Project["id"] | null,
): AppState {
  let changed = false;
  const projects = state.projects.map((project) => {
    const nextExpanded = activeProjectId !== null && project.id === activeProjectId;
    if (project.expanded === nextExpanded) return project;
    changed = true;
    return { ...project, expanded: nextExpanded };
  });
  return changed ? { ...state, projects } : state;
}

export function reorderProjects(
  state: AppState,
  draggedProjectId: Project["id"],
  targetProjectId: Project["id"],
): AppState {
  if (draggedProjectId === targetProjectId) return state;
  const draggedIndex = state.projects.findIndex((project) => project.id === draggedProjectId);
  const targetIndex = state.projects.findIndex((project) => project.id === targetProjectId);
  if (draggedIndex < 0 || targetIndex < 0) return state;
  const projects = [...state.projects];
  const [draggedProject] = projects.splice(draggedIndex, 1);
  if (!draggedProject) return state;
  projects.splice(targetIndex, 0, draggedProject);
  return { ...state, projects };
}

export function renameProjectLocally(
  state: AppState,
  projectId: Project["id"],
  name: string | null,
): AppState {
  const normalizedName = name?.trim() ?? null;
  let changed = false;
  const projects = state.projects.map((project) => {
    if (project.id !== projectId) {
      return project;
    }
    const nextLocalName = normalizedName && normalizedName.length > 0 ? normalizedName : null;
    const nextName = nextLocalName ?? project.remoteName;
    if (project.localName === nextLocalName && project.name === nextName) {
      return project;
    }
    changed = true;
    return {
      ...project,
      name: nextName,
      localName: nextLocalName,
    };
  });
  return changed ? { ...state, projects } : state;
}

export function setProjectAppearanceLocally(
  state: AppState,
  projectId: Project["id"],
  appearance: ProjectAppearance | null,
): AppState {
  const nextAppearance = normalizeProjectAppearance(appearance);
  let changed = false;
  const projects = state.projects.map((project) => {
    if (project.id !== projectId) return project;
    if (projectAppearanceEquals(project.appearance ?? null, nextAppearance)) return project;
    changed = true;
    return { ...project, appearance: nextAppearance };
  });
  return changed ? { ...state, projects } : state;
}

export function setError(state: AppState, threadId: ThreadId, error: string | null): AppState {
  return applyThreadUpdate(state, threadId, (thread) => {
    if (thread.error === error) return thread;
    return { ...thread, error };
  });
}

export function setThreadWorkspace(
  state: AppState,
  threadId: ThreadId,
  patch: ThreadWorkspacePatch,
): AppState {
  return applyThreadUpdate(state, threadId, (t) => {
    const nextEnvMode = patch.envMode !== undefined ? patch.envMode : t.envMode;
    const nextBranch = resolveThreadBranchRegressionGuard({
      currentBranch: t.branch,
      nextBranch: patch.branch !== undefined ? patch.branch : t.branch,
    });
    const nextWorktreePath = patch.worktreePath !== undefined ? patch.worktreePath : t.worktreePath;
    const nextWorkingDirectory =
      patch.workingDirectory !== undefined ? patch.workingDirectory : (t.workingDirectory ?? null);
    const nextAssociatedWorktreePath =
      patch.associatedWorktreePath !== undefined
        ? patch.associatedWorktreePath
        : (t.associatedWorktreePath ?? null);
    const nextAssociatedWorktreeBranch =
      patch.associatedWorktreeBranch !== undefined
        ? patch.associatedWorktreeBranch
        : (t.associatedWorktreeBranch ?? null);
    const nextAssociatedWorktreeRef =
      patch.associatedWorktreeRef !== undefined
        ? patch.associatedWorktreeRef
        : (t.associatedWorktreeRef ?? null);
    const nextCreateBranchFlowCompleted = resolveCreateBranchFlowCompletedMerge({
      currentBranch: t.branch,
      nextBranch,
      currentWorktreePath: t.worktreePath,
      nextWorktreePath,
      currentAssociatedWorktreePath: t.associatedWorktreePath,
      nextAssociatedWorktreePath,
      currentAssociatedWorktreeBranch: t.associatedWorktreeBranch,
      nextAssociatedWorktreeBranch,
      currentAssociatedWorktreeRef: t.associatedWorktreeRef,
      nextAssociatedWorktreeRef,
      currentCreateBranchFlowCompleted: t.createBranchFlowCompleted,
      nextCreateBranchFlowCompleted: patch.createBranchFlowCompleted,
    });
    if (
      t.envMode === nextEnvMode &&
      t.branch === nextBranch &&
      t.worktreePath === nextWorktreePath &&
      (t.workingDirectory ?? null) === nextWorkingDirectory &&
      (t.associatedWorktreePath ?? null) === nextAssociatedWorktreePath &&
      (t.associatedWorktreeBranch ?? null) === nextAssociatedWorktreeBranch &&
      (t.associatedWorktreeRef ?? null) === nextAssociatedWorktreeRef &&
      (t.createBranchFlowCompleted ?? false) === nextCreateBranchFlowCompleted
    ) {
      return t;
    }
    const cwdChanged =
      t.worktreePath !== nextWorktreePath || (t.workingDirectory ?? null) !== nextWorkingDirectory;
    return {
      ...t,
      envMode: nextEnvMode,
      branch: nextBranch,
      worktreePath: nextWorktreePath,
      workingDirectory: nextWorkingDirectory,
      associatedWorktreePath: nextAssociatedWorktreePath,
      associatedWorktreeBranch: nextAssociatedWorktreeBranch,
      associatedWorktreeRef: nextAssociatedWorktreeRef,
      createBranchFlowCompleted: nextCreateBranchFlowCompleted,
      ...(cwdChanged ? { session: null } : {}),
    };
  });
}

interface AppStore extends AppState {
  syncServerShellSnapshot: (snapshot: OrchestrationShellSnapshot) => void;
  syncServerThreadDetail: (thread: ReadModelThread) => void;
  syncServerThreadDetailHotPath: (
    thread: ReadModelThread,
    snapshotSequence?: number,
    historyRevisionSequence?: number,
  ) => void;
  syncServerReadModel: (readModel: OrchestrationReadModel) => void;
  applyShellEvent: (event: OrchestrationShellStreamEvent) => void;
  applyOrchestrationEvents: (events: ReadonlyArray<OrchestrationEvent>) => void;
  applyOrchestrationEventsHotPath: (events: ReadonlyArray<OrchestrationEvent>) => void;
  evictThreadDetail: (threadId: ThreadId) => void;
  evictThreadDetails: (threadIds: readonly ThreadId[]) => void;
  markThreadDetailSyncFailed: (threadId: ThreadId) => void;
  clearThreadDetailSyncFailure: (threadId: ThreadId) => void;
  removeDeletedProjectFromClientState: (projectId: Project["id"]) => void;
  removeDeletedThreadFromClientState: (threadId: ThreadId) => void;
  /**
   * Marks a thread read and tells the other clients. `dismissedStatusKey` names a sidebar
   * notification cleared with it; it is sent even when the read itself does not advance.
   */
  markThreadVisited: (
    threadId: ThreadId,
    visitedAt?: string,
    options?: { readonly dismissedStatusKey?: string | undefined },
  ) => void;
  markThreadUnread: (threadId: ThreadId) => void;
  toggleProject: (projectId: Project["id"]) => void;
  setProjectExpanded: (projectId: Project["id"], expanded: boolean) => void;
  setAllProjectsExpanded: (expanded: boolean) => void;
  collapseProjectsExcept: (activeProjectId: Project["id"] | null) => void;
  reorderProjects: (draggedProjectId: Project["id"], targetProjectId: Project["id"]) => void;
  reorderSpacesLocally: (orderedSpaceIds: ReadonlyArray<SpaceId>) => void;
  renameProjectLocally: (projectId: Project["id"], name: string | null) => void;
  setProjectAppearanceLocally: (
    projectId: Project["id"],
    appearance: ProjectAppearance | null,
  ) => void;
  setError: (threadId: ThreadId, error: string | null) => void;
  setThreadWorkspace: (threadId: ThreadId, patch: ThreadWorkspacePatch) => void;
  /** Per-environment writers. A local (or missing) environment id updates the top-level slices. */
  /**
   * A peer's snapshot is also saved to the offline cache (`peerShellCache.ts`). Pass
   * `complete: true` only for an authoritative full snapshot; a partial one never
   * removes cached threads.
   */
  syncEnvironmentShellSnapshot: (
    environmentId: EnvironmentId | null,
    snapshot: OrchestrationShellSnapshot,
    options?: {
      readonly complete?: boolean;
      readonly firstPeerSnapshot?: boolean;
      /** See `SyncShellSnapshotOptions.keepDetailTurnStateThreadIds`. */
      readonly keepDetailTurnStateThreadIds?: ReadonlySet<ThreadId>;
    },
  ) => void;
  syncEnvironmentThreadDetail: (
    environmentId: EnvironmentId | null,
    thread: ReadModelThread,
  ) => void;
  applyEnvironmentShellEvent: (
    environmentId: EnvironmentId | null,
    event: OrchestrationShellStreamEvent,
    options?: ApplyShellEventOptions,
  ) => void;
  applyEnvironmentOrchestrationEvents: (
    environmentId: EnvironmentId | null,
    events: ReadonlyArray<OrchestrationEvent>,
  ) => void;
  applyEnvironmentOrchestrationEventsHotPath: (
    environmentId: EnvironmentId | null,
    events: ReadonlyArray<OrchestrationEvent>,
  ) => void;
  evictEnvironmentThreadDetail: (ref: ThreadRef) => void;
  markEnvironmentThreadDetailSyncFailed: (ref: ThreadRef) => void;
  /**
   * Marks a paired computer's thread read in its partition. Reads come from that computer's
   * own clients (its `thread-seen` signal) and from this window opening the chat; the caller
   * tells that computer about the latter.
   */
  markEnvironmentThreadVisited: (ref: ThreadRef, visitedAt?: string) => boolean;
  clearEnvironmentThreadDetailSyncFailure: (ref: ThreadRef) => void;
  /** Removes a peer's partition and its offline cache. */
  removePeerEnvironment: (environmentId: EnvironmentId) => void;
  /**
   * Shows each cached peer that has no partition yet with its last known shell, so an
   * offline computer stays visible after a reload. Live data replaces it as it arrives.
   */
  restoreCachedPeerEnvironments: () => void;
}

export const useStore = create<AppStore>((set, get) => ({
  ...readPersistedState(initialState),
  syncServerShellSnapshot: (snapshot) => set((state) => syncServerShellSnapshot(state, snapshot)),
  syncServerThreadDetail: (thread) => set((state) => syncServerThreadDetail(state, thread)),
  syncServerThreadDetailHotPath: (thread, snapshotSequence, historyRevisionSequence) =>
    set((state) =>
      syncServerThreadDetailHotPath(state, thread, snapshotSequence, historyRevisionSequence),
    ),
  syncServerReadModel: (readModel) => set((state) => syncServerReadModel(state, readModel)),
  applyShellEvent: (event) => set((state) => applyShellEvent(state, event)),
  applyOrchestrationEvents: (events) => set((state) => applyOrchestrationEvents(state, events)),
  applyOrchestrationEventsHotPath: (events) =>
    set((state) =>
      applyOrchestrationEventsHotPath(state, events, {
        updateSidebarSummary: false,
      }),
    ),
  evictThreadDetail: (threadId) =>
    set((state) => evictThreadDetailFromClientState(state, threadId)),
  evictThreadDetails: (threadIds) =>
    set((state) => {
      let nextState: AppState = state;
      for (const threadId of threadIds) {
        nextState = evictThreadDetailFromClientState(nextState, threadId);
      }
      return nextState;
    }),
  markThreadDetailSyncFailed: (threadId) =>
    set((state) => markThreadDetailSyncFailedInClientState(state, threadId)),
  clearThreadDetailSyncFailure: (threadId) =>
    set((state) => clearThreadDetailSyncFailureInClientState(state, threadId)),
  removeDeletedProjectFromClientState: (projectId) =>
    set((state) => removeDeletedProjectFromClientState(state, projectId)),
  removeDeletedThreadFromClientState: (threadId) =>
    set((state) => removeDeletedThreadFromClientState(state, threadId)),
  markThreadVisited: (threadId, visitedAt, options) => {
    const at = visitedAt ?? new Date().toISOString();
    let advanced = false;
    set((state) => {
      const next = markThreadVisited(state, threadId, at);
      advanced = next !== state;
      return next;
    });
    const dismissedStatusKey = options?.dismissedStatusKey;
    if (advanced || dismissedStatusKey) publishThreadSeen(threadId, at, dismissedStatusKey);
  },
  markThreadUnread: (threadId) => set((state) => markThreadUnread(state, threadId)),
  toggleProject: (projectId) => set((state) => toggleProject(state, projectId)),
  setProjectExpanded: (projectId, expanded) =>
    set((state) => setProjectExpanded(state, projectId, expanded)),
  setAllProjectsExpanded: (expanded) => set((state) => setAllProjectsExpanded(state, expanded)),
  collapseProjectsExcept: (activeProjectId) =>
    set((state) => collapseProjectsExcept(state, activeProjectId)),
  reorderProjects: (draggedProjectId, targetProjectId) =>
    set((state) => reorderProjects(state, draggedProjectId, targetProjectId)),
  reorderSpacesLocally: (orderedSpaceIds) =>
    set((state) => applySpaceOrder(state, orderedSpaceIds)),
  renameProjectLocally: (projectId, name) => {
    set((state) => renameProjectLocally(state, projectId, name));
    persistAppStateNow();
  },
  setProjectAppearanceLocally: (projectId, appearance) => {
    set((state) => setProjectAppearanceLocally(state, projectId, appearance));
    persistAppStateNow();
  },
  setError: (threadId, error) => set((state) => setError(state, threadId, error)),
  setThreadWorkspace: (threadId, patch) =>
    set((state) => setThreadWorkspace(state, threadId, patch)),
  syncEnvironmentShellSnapshot: (environmentId, snapshot, options) => {
    const peerEnvironmentId = resolvePeerEnvironmentId(environmentId);
    // Only the first snapshot of a new connection can supersede a higher
    // cached sequence. A restored journal also invalidates old deletion fences.
    const journalRewound =
      peerEnvironmentId !== null &&
      options?.firstPeerSnapshot === true &&
      snapshot.snapshotSequence <
        (get().peerStateByEnvironmentId?.[peerEnvironmentId]?.shellSnapshotSequence ?? 0);
    set((state) =>
      updateEnvironmentState(state, peerEnvironmentId, (environmentState) =>
        syncServerShellSnapshot(
          journalRewound
            ? {
                ...environmentState,
                shellSnapshotSequence: 0,
                deletedThreadIdsById: {},
                deletedProjectIdsById: {},
                threadDetailRevisionSequenceById: {},
              }
            : environmentState,
          snapshot,
          {
            updateLocalState: peerEnvironmentId === null,
            ...(options?.keepDetailTurnStateThreadIds
              ? { keepDetailTurnStateThreadIds: options.keepDetailTurnStateThreadIds }
              : {}),
          },
        ),
      ),
    );
    if (peerEnvironmentId) {
      recordPeerShellSnapshot(peerEnvironmentId, snapshot, {
        complete: journalRewound || options?.complete === true,
      });
    }
  },
  syncEnvironmentThreadDetail: (environmentId, thread) =>
    set((state) =>
      updateEnvironmentState(state, resolvePeerEnvironmentId(environmentId), (environmentState) =>
        syncServerThreadDetail(environmentState, thread),
      ),
    ),
  applyEnvironmentShellEvent: (environmentId, event, options) =>
    set((state) =>
      updateEnvironmentState(state, resolvePeerEnvironmentId(environmentId), (environmentState) =>
        applyShellEvent(environmentState, event, options),
      ),
    ),
  applyEnvironmentOrchestrationEvents: (environmentId, events) =>
    set((state) =>
      applyEnvironmentOrchestrationEvents(state, resolvePeerEnvironmentId(environmentId), events),
    ),
  applyEnvironmentOrchestrationEventsHotPath: (environmentId, events) =>
    set((state) =>
      applyEnvironmentOrchestrationEventsHotPath(
        state,
        resolvePeerEnvironmentId(environmentId),
        events,
        { updateSidebarSummary: false },
      ),
    ),
  evictEnvironmentThreadDetail: (ref) =>
    set((state) =>
      updateEnvironmentState(
        state,
        resolvePeerEnvironmentId(ref.environmentId),
        (environmentState) => evictThreadDetailFromClientState(environmentState, ref.threadId),
      ),
    ),
  markEnvironmentThreadVisited: (ref, visitedAt) => {
    const at = visitedAt ?? new Date().toISOString();
    let advanced = false;
    set((state) => {
      const next = updateEnvironmentState(
        state,
        resolvePeerEnvironmentId(ref.environmentId),
        (environmentState) =>
          markThreadVisited(
            environmentState as AppState,
            ref.threadId,
            at,
          ) as typeof environmentState,
      );
      advanced = next !== state;
      return next;
    });
    return advanced;
  },
  markEnvironmentThreadDetailSyncFailed: (ref) =>
    set((state) =>
      updateEnvironmentState(
        state,
        resolvePeerEnvironmentId(ref.environmentId),
        (environmentState) =>
          markThreadDetailSyncFailedInClientState(environmentState, ref.threadId),
      ),
    ),
  clearEnvironmentThreadDetailSyncFailure: (ref) =>
    set((state) =>
      updateEnvironmentState(
        state,
        resolvePeerEnvironmentId(ref.environmentId),
        (environmentState) =>
          clearThreadDetailSyncFailureInClientState(environmentState, ref.threadId),
      ),
    ),
  removePeerEnvironment: (environmentId) => {
    const peerEnvironmentId = resolvePeerEnvironmentId(environmentId);
    if (!peerEnvironmentId) return;
    forgetPeerShell(peerEnvironmentId);
    set((state) => removeEnvironmentState(state, peerEnvironmentId));
  },
  restoreCachedPeerEnvironments: () => {
    const cached = readCachedPeerShells();
    if (cached.size === 0) return;
    set((state) => {
      let nextState: AppState = state;
      for (const [environmentId, snapshot] of cached) {
        const peerEnvironmentId = resolvePeerEnvironmentId(environmentId);
        if (!peerEnvironmentId || state.peerStateByEnvironmentId?.[peerEnvironmentId]) continue;
        nextState = updateEnvironmentState(nextState, peerEnvironmentId, (environmentState) => ({
          ...syncServerShellSnapshot(environmentState, snapshot, { updateLocalState: false }),
          // The bounded offline cache omits older threads. Wait for a live shell before pruning.
          threadsHydrated: false,
        }));
      }
      return nextState;
    });
  },
}));

let lastRememberedProjects: readonly Project[] | undefined;
useStore.subscribe((state) => {
  if (state.projects !== lastRememberedProjects) {
    lastRememberedProjects = state.projects;
    rememberProjectState(state.projects);
  }
  debouncedPersistState.maybeExecute(state);
});

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    persistAppStateNow();
  });
}

export function StoreProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    persistAppStateNow();
    useStore.getState().restoreCachedPeerEnvironments();
  }, []);
  return createElement(Fragment, null, children);
}
