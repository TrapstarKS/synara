// FILE: storeState.ts
// Purpose: Defines the normalized web-store state shape and stable empty slice sentinels.
// Exports: AppState, its initial value, immutable empty normalized records, and the
// per-environment partition helpers addressed by `ThreadRef`.

import type { EnvironmentId, MessageId, ThreadId, TurnId } from "@synara/contracts";

import type {
  ChatMessage,
  Project,
  Space,
  SidebarThreadSummary,
  Thread,
  ThreadSession,
  ThreadShell,
  ThreadTurnState,
} from "./types";

/**
 * Per-thread detail hydration status. Absence means "idle": no detail snapshot
 * has been applied yet, so shell-only threads must not be treated as empty.
 */
export type ThreadDetailSyncState = "synced" | "failed";

export interface AppState {
  /** Highest authoritative snapshot integrated by this store instance. */
  shellSnapshotSequence?: number;
  spaces: Space[];
  projects: Project[];
  sidebarThreadSummaryById: Record<string, SidebarThreadSummary>;
  threadsHydrated: boolean;
  threadIds?: ThreadId[];
  threadShellById?: Record<ThreadId, ThreadShell>;
  threadSessionById?: Record<ThreadId, ThreadSession | null>;
  threadTurnStateById?: Record<ThreadId, ThreadTurnState>;
  messageIdsByThreadId?: Record<ThreadId, MessageId[]>;
  messageByThreadId?: Record<ThreadId, Record<MessageId, ChatMessage>>;
  activityIdsByThreadId?: Record<ThreadId, string[]>;
  activityByThreadId?: Record<ThreadId, Record<string, Thread["activities"][number]>>;
  proposedPlanIdsByThreadId?: Record<ThreadId, string[]>;
  proposedPlanByThreadId?: Record<ThreadId, Record<string, Thread["proposedPlans"][number]>>;
  turnDiffIdsByThreadId?: Record<ThreadId, TurnId[]>;
  turnDiffSummaryByThreadId?: Record<ThreadId, Record<TurnId, Thread["turnDiffSummaries"][number]>>;
  threadDetailSyncById?: Record<ThreadId, ThreadDetailSyncState>;
  /** Last rollback/revert incorporated by a detail snapshot or live event. */
  threadDetailRevisionSequenceById?: Record<ThreadId, number>;
  /**
   * Deletion tombstones, keyed by id, valued by the snapshot sequence at (or after) which the
   * deletion is guaranteed to be visible server-side. They stop a snapshot generated before the
   * delete from resurrecting the row; `syncServerShellSnapshot` / `syncServerReadModel` retire an
   * entry once an authoritative snapshot at or after that sequence no longer lists the id, so the
   * maps cannot grow for the lifetime of the tab.
   */
  deletedProjectIdsById?: Record<Project["id"], number>;
  deletedThreadIdsById?: Record<ThreadId, number>;
  /**
   * Normalized state of peer computers, one partition per environment. The local
   * environment never lives here: its slices stay at the top level with the same shape
   * as before, so local selectors, persistence and tests are unaffected. Partitions are
   * in-memory only and are never persisted.
   */
  peerStateByEnvironmentId?: Record<EnvironmentId, EnvironmentState>;
}

/** One environment's normalized state. The reducer runs on it unchanged. */
export type EnvironmentState = Omit<AppState, "peerStateByEnvironmentId">;

/**
 * Addresses a thread on a specific computer. Thread ids from different computers can
 * collide, so remote reads and writes carry the environment. A missing (or local)
 * `environmentId` means the local environment.
 */
export interface ThreadRef {
  readonly environmentId?: EnvironmentId | null;
  readonly threadId: ThreadId;
}

// These references are shared by selectors and projection writes. Keep them stable
// so empty fallbacks cannot create render loops or needless outer-record churn.
export const EMPTY_THREAD_IDS: ThreadId[] = [];
Object.freeze(EMPTY_THREAD_IDS);
export const EMPTY_THREAD_SHELL_BY_ID: Record<ThreadId, ThreadShell> = {};
export const EMPTY_THREAD_SESSION_BY_ID: Record<ThreadId, ThreadSession | null> = {};
export const EMPTY_THREAD_TURN_STATE_BY_ID: Record<ThreadId, ThreadTurnState> = {};
export const EMPTY_MESSAGE_IDS_BY_THREAD: Record<ThreadId, MessageId[]> = {};
export const EMPTY_MESSAGE_BY_THREAD: Record<ThreadId, Record<MessageId, ChatMessage>> = {};
export const EMPTY_ACTIVITY_IDS_BY_THREAD: Record<ThreadId, string[]> = {};
export const EMPTY_ACTIVITY_BY_THREAD: Record<
  ThreadId,
  Record<string, Thread["activities"][number]>
> = {};
export const EMPTY_PROPOSED_PLAN_IDS_BY_THREAD: Record<ThreadId, string[]> = {};
export const EMPTY_PROPOSED_PLAN_BY_THREAD: Record<
  ThreadId,
  Record<string, Thread["proposedPlans"][number]>
> = {};
export const EMPTY_TURN_DIFF_IDS_BY_THREAD: Record<ThreadId, TurnId[]> = {};
export const EMPTY_TURN_DIFF_BY_THREAD: Record<
  ThreadId,
  Record<TurnId, Thread["turnDiffSummaries"][number]>
> = {};

export const initialState: AppState = {
  shellSnapshotSequence: 0,
  spaces: [],
  projects: [],
  sidebarThreadSummaryById: {},
  threadsHydrated: false,
  threadIds: [],
  threadShellById: {},
  threadSessionById: {},
  threadTurnStateById: {},
  messageIdsByThreadId: {},
  messageByThreadId: {},
  activityIdsByThreadId: {},
  activityByThreadId: {},
  proposedPlanIdsByThreadId: {},
  proposedPlanByThreadId: {},
  turnDiffIdsByThreadId: {},
  turnDiffSummaryByThreadId: {},
  threadDetailSyncById: {},
  threadDetailRevisionSequenceById: {},
  deletedProjectIdsById: {},
  deletedThreadIdsById: {},
};

/** Empty state of a peer environment that has not received data yet. */
export const EMPTY_ENVIRONMENT_STATE: EnvironmentState = Object.freeze({ ...initialState });

/**
 * Returns one environment's state. `null` selects the local environment (the top-level
 * slices); callers resolve whether an id is local before calling. Unknown peers read as
 * the frozen empty state so selectors keep a stable reference.
 */
export function selectEnvironmentState(
  state: AppState,
  peerEnvironmentId: EnvironmentId | null,
): EnvironmentState {
  if (peerEnvironmentId === null) return state;
  return state.peerStateByEnvironmentId?.[peerEnvironmentId] ?? EMPTY_ENVIRONMENT_STATE;
}

/**
 * Runs `update` on one environment's state. `null` updates the local slices in place of
 * the whole state; a peer id updates only that partition. Returns `state` unchanged when
 * the update is a no-op, so subscribers of other environments do not re-render.
 */
export function updateEnvironmentState(
  state: AppState,
  peerEnvironmentId: EnvironmentId | null,
  update: (environmentState: AppState) => AppState,
): AppState {
  if (peerEnvironmentId === null) return update(state);
  const current = state.peerStateByEnvironmentId?.[peerEnvironmentId] ?? EMPTY_ENVIRONMENT_STATE;
  const next = update(current);
  if (next === current) return state;
  // The reducer spreads its input, which never carries partitions; drop one if an
  // updater added it so partitions cannot nest.
  const { peerStateByEnvironmentId: _nested, ...nextEnvironmentState } = next;
  return {
    ...state,
    peerStateByEnvironmentId: {
      ...state.peerStateByEnvironmentId,
      [peerEnvironmentId]: nextEnvironmentState,
    },
  };
}

/** Drops a peer partition (peer removed or unpaired). */
export function removeEnvironmentState(
  state: AppState,
  peerEnvironmentId: EnvironmentId,
): AppState {
  const partitions = state.peerStateByEnvironmentId;
  if (!partitions || !(peerEnvironmentId in partitions)) return state;
  const { [peerEnvironmentId]: _removed, ...rest } = partitions;
  return { ...state, peerStateByEnvironmentId: rest };
}

/** Prefix of the per-thread keys that belong to a peer environment. */
export const PEER_THREAD_KEY_PREFIX = "peer:";

/**
 * Key for client-side per-thread records (composer drafts, terminal state, prewarm
 * retains) that are indexed by thread id. The local environment (`null`) keeps the bare
 * thread id, so existing local keys and persisted data stay valid without a migration.
 * A peer thread is prefixed with its environment, so the same thread id on two
 * computers never shares a record. Local thread ids are generated ids and never start
 * with the prefix.
 */
export function threadRefStorageKey(
  peerEnvironmentId: EnvironmentId | null,
  threadId: ThreadId,
): ThreadId {
  if (peerEnvironmentId === null) return threadId;
  return `${PEER_THREAD_KEY_PREFIX}${peerEnvironmentId}/${threadId}` as ThreadId;
}
