// FILE: threadRetention.ts
// Purpose: Runs the server-side retention loop that archives inactive orchestration threads
// and permanently deletes threads that stayed archived past the configured window.
// Layer: Server maintenance
// Exports: retention constants, archive-root selection, and scoped job startup.

import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationCommand,
  type OrchestrationReadModel,
  type OrchestrationShellSnapshot,
  type ThreadId,
} from "@synara/contracts";
import { automationContinuationThreadId } from "@synara/shared/automationMode";
import { visiblePullRequestLinks } from "@synara/shared/threadPullRequestLinks";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { randomUUID } from "node:crypto";

import { ServerConfig } from "./config";
import { pruneDeletedCodexArtifacts, pruneOrphanedCodexRollouts } from "./codexArtifactRetention";
import { GitCore } from "./git/Services/GitCore";
import { pruneProjectedArchivedManagedWorktrees } from "./managedWorktrees";
import type { OrchestrationEngineShape } from "./orchestration/Services/OrchestrationEngine";
import type { ProjectionSnapshotQueryShape } from "./orchestration/Services/ProjectionSnapshotQuery";
import {
  AutomationRepository,
  type AutomationRepositoryShape,
} from "./persistence/Services/AutomationRepository";
import { ServerLifecycleEvents } from "./serverLifecycleEvents";
import { ServerSettingsService } from "./serverSettings";
import { ProviderService } from "./provider/Services/ProviderService";

// Stable prefix for retention commands. Older versions used it for reversible
// soft-deletes; current versions archive threads so users can restore them.
export const THREAD_RETENTION_COMMAND_ID_PREFIX = "thread-retention:";

// Deletes must not reuse the retention prefix: deletion cleanup skips purging
// rows for that prefix, which would leave the thread's data on disk.
export const ARCHIVED_THREAD_DELETE_COMMAND_ID_PREFIX = "archived-thread-expiry:";

// Archives of chats whose linked PRs merged or closed. Distinct from the retention prefix so
// deletion cleanup treats them like any other archive.
export const PULL_REQUEST_CLOSED_ARCHIVE_COMMAND_ID_PREFIX = "pull-request-closed-archive:";
export const PULL_REQUEST_CLOSED_ARCHIVE_INTERVAL_MS = 5 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
export const THREAD_RETENTION_UNUSED_MS = 7 * DAY_MS;
export const THREAD_RETENTION_INITIAL_SWEEP_DELAY_MS = 5 * 60 * 1000;
export const THREAD_RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const THREAD_RETENTION_BATCH_SIZE = 25;
const THREAD_RETENTION_BATCH_PAUSE_MS = 50;

type RetentionThread =
  | OrchestrationReadModel["threads"][number]
  | OrchestrationShellSnapshot["threads"][number];

type RetentionMaintenanceState = "started" | "progress" | "completed" | "failed";

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// Never trust a single timestamp: forked/handoff threads inherit the source
// conversation's message timestamps, so `latestUserMessageAt` can predate the
// thread's own creation. The newest signal wins so a thread is only swept when
// every timestamp we have is past the cutoff.
function getThreadLastActivityMs(thread: RetentionThread): number | null {
  let lastActivityMs: number | null = null;
  for (const value of [thread.latestUserMessageAt, thread.updatedAt, thread.createdAt]) {
    const ms = parseIsoMs(value);
    if (ms === null) continue;
    if (lastActivityMs === null || ms > lastActivityMs) {
      lastActivityMs = ms;
    }
  }
  return lastActivityMs;
}

// Archived threads are never re-archived; only the opt-in archived-thread
// expiry (archivedThreadDeleteDays) may delete them.
function isThreadArchived(thread: RetentionThread): boolean {
  return "archivedAt" in thread && (thread.archivedAt ?? null) !== null;
}

function isThreadDeleted(thread: RetentionThread): boolean {
  return "deletedAt" in thread && thread.deletedAt !== null;
}

function isThreadBusy(thread: RetentionThread): boolean {
  if (thread.session?.status === "starting" || thread.session?.status === "running") {
    return true;
  }
  if (thread.session?.activeTurnId !== null && thread.session?.activeTurnId !== undefined) {
    return true;
  }
  if (thread.latestTurn?.state === "running") {
    return true;
  }
  if (thread.hasPendingApprovals === true || thread.hasPendingUserInput === true) {
    return true;
  }
  return false;
}

function listRetentionProtectedThreadIds(
  automationRepository: AutomationRepositoryShape,
): Effect.Effect<ReadonlySet<ThreadId>, unknown> {
  return automationRepository.list({ includeArchived: false }).pipe(
    Effect.map((result) => {
      const protectedThreadIds = new Set<ThreadId>();
      for (const definition of result.definitions) {
        // Any thread an enabled automation still continues, whether the user chose it
        // (heartbeat) or the automation created it for itself (dedicated).
        const continuationThreadId = automationContinuationThreadId(definition);
        if (definition.enabled && continuationThreadId !== null) {
          protectedThreadIds.add(continuationThreadId);
        }
      }
      return protectedThreadIds;
    }),
  );
}

function chunkThreadIds<T>(items: Iterable<T>, size = THREAD_RETENTION_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  for (const item of items) {
    chunk.push(item);
    if (chunk.length < size) continue;
    chunks.push(chunk);
    chunk = [];
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }
  return chunks;
}

const pauseBetweenRetentionBatches = Effect.sleep(THREAD_RETENTION_BATCH_PAUSE_MS);

const publishRetentionMaintenance = Effect.fn("publishRetentionMaintenance")(function* (
  state: RetentionMaintenanceState,
  details: {
    readonly deletedCount?: number;
    readonly totalCount?: number;
    readonly error?: string;
  } = {},
) {
  const lifecycleEvents = yield* ServerLifecycleEvents;
  yield* lifecycleEvents
    .publish({
      type: "maintenance",
      payload: {
        task: "thread-retention",
        state,
        at: new Date().toISOString(),
        ...details,
      },
    })
    .pipe(
      Effect.catch((error) =>
        Effect.logDebug("failed to publish thread retention maintenance event").pipe(
          Effect.annotateLogs({ state, error: String(error) }),
        ),
      ),
    );
});

function isThreadEligibleForRetention(
  thread: RetentionThread,
  cutoffMs: number,
  protectedThreadIds: ReadonlySet<ThreadId>,
): boolean {
  if (protectedThreadIds.has(thread.id)) return false;
  if (thread.isPinned === true) return false;
  // "Never auto-archive" covers every automatic archive.
  if ((thread.autoArchiveDisabledAt ?? null) !== null) return false;
  // Archiving clears a pending snooze, so its reminder would never fire.
  if ((thread.snoozedUntil ?? null) !== null || thread.usageLimitRecovery != null) return false;
  if (isThreadBusy(thread)) return false;
  const lastActivityMs = getThreadLastActivityMs(thread);
  return lastActivityMs !== null && lastActivityMs <= cutoffMs;
}

// Archiving a parent also archives its active subagent subtree. Select only roots
// whose entire subtree is eligible, then omit eligible descendants that the root
// command will archive. This prevents retention from cascading over a protected,
// pinned, snoozed, busy, or recent child and avoids duplicate archive commands.
function selectArchiveRootIds(
  readModel: Pick<OrchestrationReadModel, "threads"> | Pick<OrchestrationShellSnapshot, "threads">,
  isRootEligible: (thread: RetentionThread) => boolean,
  isDescendantEligible: (thread: RetentionThread) => boolean,
): ThreadId[] {
  const activeThreads = new Map<ThreadId, RetentionThread>();

  for (const thread of readModel.threads) {
    if (isThreadDeleted(thread) || isThreadArchived(thread)) continue;
    activeThreads.set(thread.id, thread);
  }

  const isActiveSubtreeRoot = (thread: RetentionThread) => {
    const parentThreadId = thread.parentThreadId ?? null;
    return parentThreadId === null || !activeThreads.has(parentThreadId);
  };
  const eligibleThreadIds = new Set<ThreadId>();
  const childIdsByParentId = new Map<ThreadId, ThreadId[]>();
  for (const thread of activeThreads.values()) {
    const isRoot = isActiveSubtreeRoot(thread);
    if (isRoot ? isRootEligible(thread) : isDescendantEligible(thread)) {
      eligibleThreadIds.add(thread.id);
    }
    const parentThreadId = thread.parentThreadId ?? null;
    if (isRoot || parentThreadId === null) continue;
    const childIds = childIdsByParentId.get(parentThreadId) ?? [];
    childIds.push(thread.id);
    childIdsByParentId.set(parentThreadId, childIds);
  }

  const archiveableSubtreeByThreadId = new Map<ThreadId, boolean>();
  const visitingThreadIds = new Set<ThreadId>();
  const canArchiveSubtree = (threadId: ThreadId): boolean => {
    const cached = archiveableSubtreeByThreadId.get(threadId);
    if (cached !== undefined) return cached;
    if (!eligibleThreadIds.has(threadId) || visitingThreadIds.has(threadId)) {
      return false;
    }
    visitingThreadIds.add(threadId);
    const canArchive = (childIdsByParentId.get(threadId) ?? []).every(canArchiveSubtree);
    visitingThreadIds.delete(threadId);
    archiveableSubtreeByThreadId.set(threadId, canArchive);
    return canArchive;
  };

  return [...activeThreads.values()]
    .filter((thread) => isActiveSubtreeRoot(thread) && canArchiveSubtree(thread.id))
    .map((thread) => thread.id);
}

export function getRetentionArchiveRootIds(
  readModel: Pick<OrchestrationReadModel, "threads"> | Pick<OrchestrationShellSnapshot, "threads">,
  nowMs = Date.now(),
  protectedThreadIds: ReadonlySet<ThreadId> = new Set(),
  unusedMs = THREAD_RETENTION_UNUSED_MS,
): ThreadId[] {
  const cutoffMs = nowMs - unusedMs;
  const isEligible = (thread: RetentionThread) =>
    isThreadEligibleForRetention(thread, cutoffMs, protectedThreadIds);
  return selectArchiveRootIds(readModel, isEligible, isEligible);
}

// When every visible PR linked to the chat ended, the newest close the server observed. Null
// while a PR is open, when the chat has no PR, or when a PR was linked already ended (the user
// linked a finished PR on purpose).
function getPullRequestsEndedAtMs(thread: RetentionThread): number | null {
  const links = visiblePullRequestLinks(thread.pullRequests ?? []);
  if (links.length === 0) return null;
  let endedAtMs: number | null = null;
  for (const link of links) {
    if (link.pullRequest.state === "open") return null;
    const closedMs = parseIsoMs(link.closedObservedAt);
    if (closedMs !== null && (endedAtMs === null || closedMs > endedAtMs)) endedAtMs = closedMs;
  }
  return endedAtMs;
}

// A chat whose PRs all merged or closed, unless the user wrote in it afterwards. Same
// protections as inactivity retention, without the inactivity window; its subagents only
// need the base protections.
export function getPullRequestClosedArchiveRootIds(
  readModel: Pick<OrchestrationReadModel, "threads"> | Pick<OrchestrationShellSnapshot, "threads">,
  protectedThreadIds: ReadonlySet<ThreadId> = new Set(),
): ThreadId[] {
  const isProtected = (thread: RetentionThread) =>
    !isThreadEligibleForRetention(thread, Number.POSITIVE_INFINITY, protectedThreadIds);
  return selectArchiveRootIds(
    readModel,
    (thread) => {
      if (isProtected(thread)) return false;
      const endedAtMs = getPullRequestsEndedAtMs(thread);
      if (endedAtMs === null) return false;
      // A message written after the PR ended means the user still uses the chat.
      const latestHumanMs = parseIsoMs(thread.latestHumanMessageAt);
      const createdMs = parseIsoMs(thread.createdAt);
      return (
        (latestHumanMs === null || latestHumanMs <= endedAtMs) &&
        (createdMs === null || createdMs <= endedAtMs)
      );
    },
    (thread) => !isProtected(thread),
  );
}

// Archived threads whose archive date is past the cutoff. Deleting does not
// cascade, but a subtree archived together shares one archive date, so its
// subagents expire in the same sweep.
export function getExpiredArchivedThreadIds(
  readModel: Pick<OrchestrationReadModel, "threads"> | Pick<OrchestrationShellSnapshot, "threads">,
  nowMs: number,
  protectedThreadIds: ReadonlySet<ThreadId>,
  deleteAfterMs: number,
): ThreadId[] {
  const cutoffMs = nowMs - deleteAfterMs;
  return readModel.threads
    .filter((thread) => {
      if (isThreadDeleted(thread) || !isThreadArchived(thread)) return false;
      if (protectedThreadIds.has(thread.id) || thread.isPinned === true) return false;
      if (isThreadBusy(thread)) return false;
      const archivedAtMs = parseIsoMs("archivedAt" in thread ? thread.archivedAt : null);
      return archivedAtMs !== null && archivedAtMs <= cutoffMs;
    })
    .map((thread) => thread.id);
}

type RetentionCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.archive" | "thread.delete" }
>;

export interface ThreadRetentionPolicy {
  /** Inactive days before archiving; 0 disables archiving. */
  readonly archiveAfterDays: number;
  /** Archived days before permanent deletion; 0 disables deletion. */
  readonly deleteAfterDays: number;
}

const DEFAULT_THREAD_RETENTION_POLICY: ThreadRetentionPolicy = {
  archiveAfterDays: DEFAULT_SERVER_SETTINGS.threadAutoArchiveDays,
  deleteAfterDays: DEFAULT_SERVER_SETTINGS.archivedThreadDeleteDays,
};

export const runThreadRetentionSweep = Effect.fn("runThreadRetentionSweep")(function* (
  orchestrationEngine: OrchestrationEngineShape,
  projectionSnapshotQuery: ProjectionSnapshotQueryShape,
  automationRepository: AutomationRepositoryShape,
  pruneArchivedManagedWorktrees: Effect.Effect<void, unknown>,
  policy: ThreadRetentionPolicy = DEFAULT_THREAD_RETENTION_POLICY,
) {
  const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
  const protectedThreadIds = yield* listRetentionProtectedThreadIds(automationRepository);
  const nowMs = Date.now();
  // Expiry is computed before this sweep archives anything, so a thread is never
  // archived and deleted in the same pass.
  const expiredArchivedIds =
    policy.deleteAfterDays > 0
      ? getExpiredArchivedThreadIds(
          shellSnapshot,
          nowMs,
          protectedThreadIds,
          policy.deleteAfterDays * DAY_MS,
        )
      : [];
  const archiveRootIds =
    policy.archiveAfterDays > 0
      ? getRetentionArchiveRootIds(
          shellSnapshot,
          nowMs,
          protectedThreadIds,
          policy.archiveAfterDays * DAY_MS,
        )
      : [];
  const commands: RetentionCommand[] = [
    ...expiredArchivedIds.map(
      (threadId): RetentionCommand => ({
        type: "thread.delete",
        commandId: CommandId.makeUnsafe(
          `${ARCHIVED_THREAD_DELETE_COMMAND_ID_PREFIX}${randomUUID()}`,
        ),
        threadId,
      }),
    ),
    ...archiveRootIds.map(
      (threadId): RetentionCommand => ({
        type: "thread.archive",
        commandId: CommandId.makeUnsafe(`${THREAD_RETENTION_COMMAND_ID_PREFIX}${randomUUID()}`),
        threadId,
      }),
    ),
  ];
  const totalCandidateCount = commands.length;
  let archivedCount = 0;

  if (commands.length > 0) {
    yield* publishRetentionMaintenance("started", {
      deletedCount: archivedCount,
      totalCount: totalCandidateCount,
    });
    yield* Effect.logInfo("applying thread retention").pipe(
      Effect.annotateLogs({
        archiveCount: archiveRootIds.length,
        deleteCount: expiredArchivedIds.length,
      }),
    );
  }

  yield* Effect.forEach(
    chunkThreadIds(commands),
    (commandBatch) =>
      Effect.forEach(
        commandBatch,
        (command) =>
          orchestrationEngine.dispatch(command).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                archivedCount += 1;
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning("thread retention command failed").pipe(
                Effect.annotateLogs({
                  threadId: command.threadId,
                  commandType: command.type,
                  error: String(error),
                }),
              ),
            ),
          ),
        { concurrency: 1 },
      ).pipe(
        Effect.tap(() =>
          publishRetentionMaintenance("progress", {
            deletedCount: archivedCount,
            totalCount: totalCandidateCount,
          }),
        ),
        Effect.tap(() => pauseBetweenRetentionBatches),
      ),
    { concurrency: 1 },
  ).pipe(Effect.asVoid);

  // Snapshot expiry must advance even on days with no newly archived threads.
  yield* pruneArchivedManagedWorktrees.pipe(
    Effect.catch((error) =>
      Effect.logWarning("managed worktree retention failed after thread retention sweep", {
        error: error instanceof Error ? error.message : String(error),
      }),
    ),
  );

  if (totalCandidateCount > 0) {
    yield* publishRetentionMaintenance("completed", {
      deletedCount: archivedCount,
      totalCount: totalCandidateCount,
    });
  }
});

export const runPullRequestClosedArchivePass = Effect.fn("runPullRequestClosedArchivePass")(
  function* (
    orchestrationEngine: OrchestrationEngineShape,
    projectionSnapshotQuery: ProjectionSnapshotQueryShape,
    automationRepository: AutomationRepositoryShape,
  ) {
    const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot();
    const protectedThreadIds = yield* listRetentionProtectedThreadIds(automationRepository);
    const rootIds = getPullRequestClosedArchiveRootIds(shellSnapshot, protectedThreadIds);
    if (rootIds.length > 0) {
      yield* Effect.logInfo("archiving chats whose pull requests ended").pipe(
        Effect.annotateLogs({ archiveCount: rootIds.length }),
      );
    }
    yield* Effect.forEach(
      rootIds,
      (threadId) =>
        orchestrationEngine
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.makeUnsafe(
              `${PULL_REQUEST_CLOSED_ARCHIVE_COMMAND_ID_PREFIX}${randomUUID()}`,
            ),
            threadId,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("pull request closed archive failed").pipe(
                Effect.annotateLogs({ threadId, error: String(error) }),
              ),
            ),
          ),
      { concurrency: 1, discard: true },
    );
  },
);

export const startThreadRetentionJob = Effect.fn("startThreadRetentionJob")(function* (
  orchestrationEngine: OrchestrationEngineShape,
  projectionSnapshotQuery: ProjectionSnapshotQueryShape,
) {
  const automationRepository = yield* AutomationRepository;
  const config = yield* ServerConfig;
  const git = yield* GitCore;
  const sql = yield* SqlClient.SqlClient;
  const provider = yield* ProviderService;
  const serverSettings = yield* ServerSettingsService;
  const readPolicy = serverSettings.getSettings.pipe(
    Effect.map(
      (settings): ThreadRetentionPolicy => ({
        archiveAfterDays: settings.threadAutoArchiveDays,
        deleteAfterDays: settings.archivedThreadDeleteDays,
      }),
    ),
    // Unreadable settings must never widen deletion; keep the safe defaults.
    Effect.catch(() => Effect.succeed(DEFAULT_THREAD_RETENTION_POLICY)),
  );
  const pruneArchivedManagedWorktrees = pruneProjectedArchivedManagedWorktrees({
    homeDir: config.homeDir,
    worktreesDir: config.worktreesDir,
    snapshotQuery: projectionSnapshotQuery,
    git,
  }).pipe(
    Effect.asVoid,
    Effect.catch((error) => Effect.logWarning("managed worktree retention failed", { error })),
    Effect.andThen(
      pruneDeletedCodexArtifacts().pipe(
        Effect.provideService(ServerConfig, config),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.catch((error) =>
          Effect.logWarning("deleted Codex artifact retention failed", { error }),
        ),
      ),
    ),
    Effect.andThen(
      pruneOrphanedCodexRollouts(provider.listSessions).pipe(
        Effect.provideService(ServerConfig, config),
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning("Codex orphan rollout retention deferred", { error }),
        ),
      ),
    ),
  );
  // Opt-in; while off, the loop only reads the cached settings.
  yield* Effect.forever(
    Effect.sleep(PULL_REQUEST_CLOSED_ARCHIVE_INTERVAL_MS).pipe(
      Effect.andThen(serverSettings.getSettings),
      Effect.flatMap((settings) =>
        settings.threadAutoArchiveOnPullRequestClose
          ? runPullRequestClosedArchivePass(
              orchestrationEngine,
              projectionSnapshotQuery,
              automationRepository,
            )
          : Effect.void,
      ),
      Effect.catch((error) =>
        Effect.logWarning("pull request closed archive pass failed", { error }),
      ),
    ),
    { disableYield: true },
  ).pipe(Effect.forkScoped);
  // Give startup/projection bootstrap a short settling window, then run one
  // archive pass promptly so desktop installs do not need to stay open for 24 hours.
  yield* Effect.gen(function* () {
    yield* Effect.sleep(THREAD_RETENTION_INITIAL_SWEEP_DELAY_MS);
    yield* runThreadRetentionSweep(
      orchestrationEngine,
      projectionSnapshotQuery,
      automationRepository,
      pruneArchivedManagedWorktrees,
      yield* readPolicy,
    );
    yield* Effect.forever(
      Effect.sleep(THREAD_RETENTION_SWEEP_INTERVAL_MS).pipe(
        Effect.flatMap(() => readPolicy),
        Effect.flatMap((policy) =>
          runThreadRetentionSweep(
            orchestrationEngine,
            projectionSnapshotQuery,
            automationRepository,
            pruneArchivedManagedWorktrees,
            policy,
          ),
        ),
      ),
      { disableYield: true },
    );
  }).pipe(Effect.forkScoped);
});
