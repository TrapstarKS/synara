/**
 * quitResume - "Resume chats automatically" after a desktop quit.
 *
 * When the user quits the desktop app while chats are running and leaves the
 * "Resume chats automatically" box checked, the renderer calls the
 * `orchestration.prepareQuitResume` RPC *before* answering the quit request.
 * `prepareQuitResume` durably records the listed threads that are genuinely
 * in flight (with the turn that was running at that moment, or none while the
 * provider was still connecting) in a small JSON file next to the other server
 * state, then interrupts those turns. Because the record is written before the
 * renderer replies `allow`, it survives the renderer and the backend being torn
 * down mid-flight; a failed write fails the RPC and the renderer falls back to a
 * plain interrupt-and-quit.
 *
 * A quit can still be cancelled after the record exists (renderer crash, desktop
 * refusing to quit). If this process is still alive `QUIT_RESUME_ABANDON_AFTER_MS`
 * after writing it, the quit evidently did not happen and the record is removed
 * so an unrelated later restart never resumes those chats.
 *
 * At the next server start `claimQuitResumeRecordAtStartup` moves the record to
 * a stable claimed path before commands are admitted. The claim stays durable
 * until every planned resume command is accepted or definitively skipped; if the
 * process crashes mid-dispatch, the next startup retries the same deterministic,
 * fingerprinted command IDs instead of losing the remaining work. Then
 * `resumeQuitInterruptedChats` filters out threads that moved on since the record
 * was written and dispatches one `thread.turn.resume` per remaining thread: the
 * recorded continuation prompt goes to the provider without a chat message (an
 * undelivered request is resent instead). Each carries a `resumePrecondition` so the
 * decider re-checks the same conditions atomically inside the serialized
 * dispatch — a client command landing between the plan and the dispatch cannot
 * slip a stale continuation through. No record → one `exists` check and nothing
 * else.
 *
 * Accepted residual windows (all require a second quit or a new turn to land
 * within microseconds of the first): a turn that replaces the recorded one inside
 * the prepare RPC is interrupted and not resumed; a second quit prepared exactly
 * when the first one's abandon sweep fires loses its record.
 *
 * @module quitResume
 */
import type {
  OrchestrationCommand,
  OrchestrationPrepareQuitResumeInput,
  OrchestrationPrepareQuitResumeResult,
  OrchestrationProject,
  OrchestrationReadModel,
  OrchestrationThread,
} from "@synara/contracts";
import {
  CommandId,
  IsoDateTime,
  QUIT_RESUME_MAX_PROMPT_CHARS,
  QUIT_RESUME_MAX_THREADS,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "@synara/contracts";
import {
  QUIT_RESUME_INTERRUPT_COMMAND_PREFIX,
  TURN_RESUME_MESSAGE_ID_PREFIX,
} from "@synara/shared/turnResume";
import { Duration, Effect, FileSystem, Option, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { randomUUID } from "node:crypto";

import { writeFileStringAtomically } from "../atomicWrite";
import { reportReliabilityIssue } from "../reliability";
import { ServerConfig } from "../config";
import {
  threadHasInFlightTurn,
  threadResumePreconditionViolation,
  threadTurnWasStopped,
  type ThreadResumePreconditionViolation,
} from "./commandInvariants.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import {
  planRestartContinuationCappedActivity,
  quitResumeRecordCountsTowardRestartCap,
  restartContinuationWithinCap,
} from "./startupTurnReconciliation.ts";
import { ProjectionPendingInteractionRepository } from "../persistence/Services/ProjectionPendingInteractions.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import { releaseRestartContinuations } from "./restartContinuationHolds.ts";

/**
 * A quit normally stops this process within seconds (desktop shutdown timeout is
 * 10s). A record still owned by a live process this long after it was written
 * belongs to a quit that was cancelled and must not survive.
 */
export const QUIT_RESUME_ABANDON_AFTER_MS = 30_000;

/**
 * A claim normally lives only for one startup. One that keeps failing to dispatch
 * would otherwise suppress crash capture and re-plan the same old quit forever.
 */
export const QUIT_RESUME_CLAIM_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Sleep without keeping the Node process alive during a normal desktop shutdown. */
const sleepUnref = (duration: Duration.Input) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(
      () => resume(Effect.void),
      Duration.toMillis(Duration.fromInputUnsafe(duration)),
    );
    timer.unref();
    return Effect.sync(() => clearTimeout(timer));
  });

export const QuitResumeRecord = Schema.Struct({
  version: Schema.Literal(1),
  /** Unique per quit; command/message ids derive from it so replays dedup and quits never collide. */
  recordId: TrimmedNonEmptyString,
  recordedAt: IsoDateTime,
  continuationPrompt: TrimmedNonEmptyString.check(Schema.isMaxLength(QUIT_RESUME_MAX_PROMPT_CHARS)),
  threads: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      /** The turn in flight when the record was written; null while the provider was still connecting. */
      turnId: Schema.NullOr(TurnId),
    }),
  ).check(Schema.isMaxLength(QUIT_RESUME_MAX_THREADS)),
});
export type QuitResumeRecord = typeof QuitResumeRecord.Type;

const decodeQuitResumeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(QuitResumeRecord));

type ThreadTurnResumeCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.turn.resume" }
>;
type ThreadTurnInterruptCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.turn.interrupt" }
>;

/** Read-model thread fields needed to snapshot a thread into the record. */
export type QuitResumeRecordableThread = Pick<
  OrchestrationThread,
  | "id"
  | "deletedAt"
  | "latestTurn"
  | "session"
  | "usageLimitRecoveryCancelledAt"
  | "usageLimitRecoveryCancelledTurnId"
>;

/** Read-model thread fields the boot-time planner inspects (a superset is fine). */
export type QuitResumeThread = Pick<
  OrchestrationThread,
  | "id"
  | "projectId"
  | "deletedAt"
  | "archivedAt"
  | "latestTurn"
  | "session"
  | "runtimeMode"
  | "interactionMode"
  | "usageLimitRecoveryCancelledAt"
  | "usageLimitRecoveryCancelledTurnId"
>;
export type QuitResumeProject = Pick<OrchestrationProject, "id" | "deletedAt">;

export type QuitResumeSkipReason =
  | "thread-missing"
  | "thread-deleted"
  | "project-missing"
  | ThreadResumePreconditionViolation;

export interface QuitResumePlan {
  readonly commands: ReadonlyArray<ThreadTurnResumeCommand>;
  readonly skipped: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly reason: QuitResumeSkipReason;
  }>;
}

/** The turn a thread is running right now, or null while its provider is still connecting. */
function inFlightTurnId(thread: QuitResumeRecordableThread): TurnId | null {
  return (
    thread.session?.activeTurnId ??
    (thread.latestTurn?.state === "running" ? thread.latestTurn.turnId : null)
  );
}

/**
 * Pure: snapshot the requested threads into a record. Only threads that are
 * genuinely in flight are remembered — the dialog shows a snapshot, and a chat
 * that finished while it was open has nothing to resume. Unknown and deleted
 * threads are dropped, duplicates collapse, order is kept.
 */
export function buildQuitResumeRecord(input: {
  readonly request: OrchestrationPrepareQuitResumeInput;
  readonly threads: ReadonlyArray<QuitResumeRecordableThread>;
  readonly recordId: string;
  readonly now: string;
}): QuitResumeRecord {
  const threadsById = new Map(input.threads.map((thread) => [thread.id, thread] as const));
  const seen = new Set<ThreadId>();
  const threads: Array<QuitResumeRecord["threads"][number]> = [];
  for (const threadId of input.request.threadIds) {
    if (seen.has(threadId)) {
      continue;
    }
    seen.add(threadId);
    const thread = threadsById.get(threadId);
    if (!thread || thread.deletedAt !== null || !threadHasInFlightTurn(thread)) {
      continue;
    }
    const turnId = inFlightTurnId(thread);
    if (
      (turnId !== null && threadTurnWasStopped(thread, turnId)) ||
      (turnId === null &&
        thread.session?.status === "starting" &&
        thread.usageLimitRecoveryCancelledAt != null &&
        thread.usageLimitRecoveryCancelledAt >= thread.session.updatedAt)
    ) {
      continue;
    }
    threads.push({ threadId, turnId });
  }
  return {
    version: 1,
    recordId: input.recordId,
    recordedAt: input.now,
    continuationPrompt: input.request.continuationPrompt,
    threads,
  };
}

/** Capture before restart reconciliation clears the previous runtime's live state.
 * Pending human decisions and independently scheduled work must not be resumed
 * as an ordinary conversation. A failed callback read disables this fallback.
 */
export const captureCrashResumeRecord = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const interactions = yield* ProjectionPendingInteractionRepository;
  const snapshots = yield* ProjectionSnapshotQuery;
  const projectionTurns = yield* ProjectionTurnRepository;
  const providerCommands = yield* ProviderCommandReactor;
  const readModel = yield* engine.getReadModel();
  const candidates = readModel.threads.filter(
    (thread) =>
      thread.parentThreadId == null &&
      thread.latestTurn?.state === "running" &&
      thread.session?.status === "running",
  );
  if (candidates.length === 0) return { kind: "absent" } as const;

  const now = new Date().toISOString();
  const pending = yield* interactions.listUnsettled({});
  const blocked = new Set(pending.map((entry) => entry.threadId));
  // The engine's command model intentionally omits messages. Read the active
  // candidates' durable details before deciding whether an automation owns them.
  const details = yield* Effect.forEach(
    candidates,
    (candidate) =>
      providerCommands.withRestartOrphanedThread(
        candidate.id,
        Effect.gen(function* () {
          const detail = yield* snapshots.getThreadDetailSnapshotById(candidate.id);
          if (Option.isNone(detail)) return undefined;
          const { thread } = detail.value;
          const turnId = thread.latestTurn?.turnId;
          if (turnId === undefined) return undefined;
          // The detail projection links ordinary user messages to their provider turns.
          const message = thread.messages.findLast(
            (message) => message.role === "user" && message.turnId === turnId,
          );
          if (message !== undefined) {
            // Previously shipped quit resumes used a visible automation-origin row.
            const recoverable =
              message.dispatchOrigin !== "agent" &&
              (message.dispatchOrigin !== "automation" || message.id.startsWith("quit-resume:"));
            return recoverable ? thread : undefined;
          }
          // Hidden manual/quit resumes bind the same durable turn request without a chat row.
          const turn = yield* projectionTurns.getByTurnId({ threadId: thread.id, turnId });
          return Option.getOrUndefined(turn)?.pendingMessageId?.startsWith(
            TURN_RESUME_MESSAGE_ID_PREFIX,
          )
            ? thread
            : undefined;
        }),
      ),
    { concurrency: 4 },
  );
  const threads = details.flatMap((detail) =>
    Option.isSome(detail) && detail.value !== undefined ? [detail.value] : [],
  );
  const record = buildCrashResumeRecord({ readModel: { ...readModel, threads }, blocked, now });
  return record.threads.length > 0
    ? ({ kind: "record", record } as const)
    : ({ kind: "absent" } as const);
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("could not capture interrupted chats for crash recovery", { cause }).pipe(
      Effect.tap(() =>
        Effect.sync(() => reportReliabilityIssue("recovery.restart_reconciliation_failed")),
      ),
      Effect.as({ kind: "absent" } as const),
    ),
  ),
);

/** Hidden continuation sent after a crash or a restart cut a running turn. */
const CRASH_RESUME_CONTINUATION_PROMPT =
  "Synara stopped unexpectedly while this task was running. Check the conversation and current workspace state, verify whether pending operations already completed before repeating them, and continue the remaining work. Preserve pending approval and user decisions; ask again when needed.";

function buildCrashResumeRecord(input: {
  readModel: OrchestrationReadModel;
  blocked: ReadonlySet<ThreadId>;
  now: string;
}): QuitResumeRecord {
  const managedProjects = new Set(
    input.readModel.projects
      .filter((project) => project.kind === "group")
      .map((project) => project.id),
  );
  const threads = input.readModel.threads.filter((thread) => {
    return (
      thread.archivedAt == null &&
      thread.parentThreadId == null &&
      !thread.goal &&
      !managedProjects.has(thread.projectId) &&
      thread.creationSource !== "automation_run" &&
      thread.creationSource !== "provider_native" &&
      thread.creationSource !== "synara_mcp" &&
      thread.creationSource !== "external_mcp" &&
      !thread.hasPendingApprovals &&
      !thread.hasPendingUserInput &&
      !input.blocked.has(thread.id) &&
      thread.latestTurn?.state === "running" &&
      thread.latestTurn.startedAt !== null &&
      thread.session?.status === "running"
    );
  });
  return buildQuitResumeRecord({
    request: {
      threadIds: threads.slice(0, QUIT_RESUME_MAX_THREADS).map((thread) => thread.id),
      continuationPrompt: CRASH_RESUME_CONTINUATION_PROMPT,
    },
    threads,
    recordId: `crash:${randomUUID()}`,
    now: input.now,
  });
}

export function buildQuitInterruptCommand(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId | null;
  readonly recordId: string;
  readonly recordedAt: string;
  readonly requestedByUser?: boolean;
}): ThreadTurnInterruptCommand {
  return {
    type: "thread.turn.interrupt",
    commandId: CommandId.makeUnsafe(
      `${QUIT_RESUME_INTERRUPT_COMMAND_PREFIX}${input.recordId}:${input.threadId}`,
    ),
    threadId: input.threadId,
    ...(input.turnId !== null ? { turnId: input.turnId } : {}),
    ...(input.requestedByUser ? { requestedBy: "user" as const } : {}),
    createdAt: input.recordedAt,
  };
}

/**
 * Pure: map a consumed record onto the current read model. A thread is resumed
 * only when it still exists, is not deleted, its project exists, and
 * `threadResumePreconditionViolation` is clear (not archived, nothing in flight,
 * no replacement moved it on or turn completed on its own since the record).
 * The automatic continuation is a `thread.turn.resume` (no chat message) that
 * uses the thread's own settings and current model selection and carries the
 * same precondition for the decider to enforce atomically.
 *
 * Command ids derive from the record so an accidental re-run collides with the
 * engine's receipt dedup instead of starting a second turn.
 */
export function planQuitResumeTurns(input: {
  readonly record: QuitResumeRecord;
  readonly threads: ReadonlyArray<QuitResumeThread>;
  readonly projects: ReadonlyArray<QuitResumeProject>;
  /** Command id namespace; restart continuations use their own so ids never collide. */
  readonly commandKeyPrefix?: string;
}): QuitResumePlan {
  const threadsById = new Map(input.threads.map((thread) => [thread.id, thread] as const));
  const liveProjectIds = new Set(
    input.projects.filter((project) => project.deletedAt === null).map((project) => project.id),
  );
  const commands: ThreadTurnResumeCommand[] = [];
  const skipped: Array<{ threadId: ThreadId; reason: QuitResumeSkipReason }> = [];
  const skip = (threadId: ThreadId, reason: QuitResumeSkipReason) => {
    skipped.push({ threadId, reason });
  };

  for (const entry of input.record.threads) {
    const thread = threadsById.get(entry.threadId);
    if (!thread) {
      skip(entry.threadId, "thread-missing");
      continue;
    }
    if (thread.deletedAt !== null) {
      skip(entry.threadId, "thread-deleted");
      continue;
    }
    if (!liveProjectIds.has(thread.projectId)) {
      skip(entry.threadId, "project-missing");
      continue;
    }
    const resumePrecondition = {
      recordedTurnId: entry.turnId,
      recordedAt: input.record.recordedAt,
    };
    const violation = threadResumePreconditionViolation(thread, resumePrecondition);
    if (violation) {
      skip(entry.threadId, violation);
      continue;
    }
    const key = `${input.commandKeyPrefix ?? "quit-resume"}:${input.record.recordId}:${entry.threadId}`;
    // Same hidden continuation as the composer's Resume: no chat message, and a
    // request that never reached the provider is delivered again instead.
    commands.push({
      type: "thread.turn.resume",
      commandId: CommandId.makeUnsafe(key),
      threadId: entry.threadId,
      continuationPrompt: input.record.continuationPrompt,
      resumePrecondition,
      // The receipt fingerprints createdAt too; use the durable timestamp on every retry.
      createdAt: input.record.recordedAt,
    });
  }

  return { commands, skipped };
}

export const persistQuitResumeRecord = (input: {
  readonly path: string;
  readonly record: QuitResumeRecord;
}) =>
  writeFileStringAtomically({
    filePath: input.path,
    contents: `${JSON.stringify(input.record)}\n`,
  });

export const clearQuitResumeRecord = (path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(path, { force: true });
  });

export type QuitResumeRecordRead =
  | { readonly kind: "absent" }
  /** The file exists but could not be read; retain it for a later startup retry. */
  | { readonly kind: "unavailable"; readonly claimPath?: string }
  | { readonly kind: "invalid"; readonly claimPath?: string }
  | {
      readonly kind: "record";
      readonly record: QuitResumeRecord;
      /** Present while startup owns a durable record that must survive until dispatch completes. */
      readonly claimPath?: string;
    };

const quitResumeClaimPath = (path: string) => `${path}.claimed`;

/** Persist before reconciliation; return any intent that must stay in memory. */
export const persistCrashResumeRecord = (input: {
  readonly path: string;
  readonly record: QuitResumeRecord;
}): Effect.Effect<QuitResumeRecordRead, never, FileSystem.FileSystem> =>
  persistQuitResumeRecord(input).pipe(
    Effect.as({ kind: "absent" } as const),
    Effect.catchCause((cause) =>
      Effect.logWarning("could not persist crash recovery; retaining startup intent in memory", {
        cause,
      }).pipe(Effect.as({ kind: "record", record: input.record } as const)),
    ),
  );

/**
 * `absent` when there is no file, `unavailable` when I/O could not establish its
 * contents, and `invalid` only after a successful read proves it is not a record.
 */
export const readQuitResumeRecord = (
  path: string,
): Effect.Effect<QuitResumeRecordRead, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(path).pipe(
      Effect.map((value) => ({ known: true, value }) as const),
      Effect.catchCause((cause) =>
        Effect.logWarning("quit-resume record existence could not be checked", {
          path,
          cause,
        }).pipe(Effect.as({ known: false, value: false } as const)),
      ),
    );
    if (!exists.known) {
      return { kind: "unavailable" } as const;
    }
    if (!exists.value) {
      return { kind: "absent" } as const;
    }
    const raw = yield* fs.readFileString(path).pipe(
      Effect.map((value) => ({ readable: true, value }) as const),
      Effect.catchCause((cause) =>
        Effect.logWarning("quit-resume record could not be read", { path, cause }).pipe(
          Effect.as({ readable: false, value: "" } as const),
        ),
      ),
    );
    if (!raw.readable) {
      return { kind: "unavailable" } as const;
    }
    const trimmed = raw.value.trim();
    if (trimmed.length === 0) {
      return { kind: "invalid" } as const;
    }
    return yield* decodeQuitResumeRecord(trimmed).pipe(
      Effect.map((record) => ({ kind: "record", record }) as const),
      Effect.orElseSucceed(() => ({ kind: "invalid" }) as const),
    );
  });

/** Read the record that must suppress generic crash capture during startup. */
export const readPendingQuitResumeRecord = (
  path: string,
): Effect.Effect<QuitResumeRecordRead, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const pending = yield* readQuitResumeRecord(path);
    if (pending.kind !== "absent") return pending;
    const claim = yield* readQuitResumeRecord(quitResumeClaimPath(path));
    return isExpiredQuitResumeClaim(claim, Date.now()) ? ({ kind: "absent" } as const) : claim;
  });

const isExpiredQuitResumeClaim = (read: QuitResumeRecordRead, nowMs: number): boolean => {
  if (read.kind !== "record") return false;
  const recordedAtMs = Date.parse(read.record.recordedAt);
  return Number.isFinite(recordedAtMs) && nowMs - recordedAtMs > QUIT_RESUME_CLAIM_MAX_AGE_MS;
};

/**
 * Take durable ownership of whatever record is at `path`. A fresh record is
 * atomically renamed to a stable claimed path; a claim left by a crashed startup
 * is reused. The claimed file is deliberately retained until resume dispatch is
 * complete. Deterministic command IDs make a crash retry idempotent.
 */
export const claimQuitResumeRecord = (
  path: string,
): Effect.Effect<QuitResumeRecordRead, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const claimedPath = quitResumeClaimPath(path);
    const pending = yield* readQuitResumeRecord(path);
    if (pending.kind === "unavailable") return pending;
    if (pending.kind === "absent") {
      const previousClaim = yield* readQuitResumeRecord(claimedPath);
      if (previousClaim.kind === "absent") return previousClaim;
      if (isExpiredQuitResumeClaim(previousClaim, Date.now())) {
        yield* Effect.logWarning("dropping an expired quit-resume claim", {
          path: claimedPath,
          recordId: previousClaim.kind === "record" ? previousClaim.record.recordId : undefined,
        });
        yield* clearQuitResumeRecord(claimedPath).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("expired quit-resume claim could not be removed", {
              path: claimedPath,
              cause,
            }),
          ),
        );
        return { kind: "absent" } as const;
      }
      return { ...previousClaim, claimPath: claimedPath };
    }

    // A file at the original path was written after the earlier claim. Move it
    // over the claim atomically, even when it records a choice not to resume.
    const claimed = yield* fs.rename(path, claimedPath).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("quit-resume record could not be claimed; skipping resume", {
          path,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!claimed) {
      return { kind: "unavailable" } as const;
    }
    const read = yield* readQuitResumeRecord(claimedPath);
    return read.kind === "absent" ? read : { ...read, claimPath: claimedPath };
  });

/**
 * Remove the record only if it is still the one with `recordId`: a newer quit
 * may have replaced it in the meantime and must keep its own record.
 */
const clearQuitResumeRecordIfOwned = (path: string, recordId: string) =>
  Effect.gen(function* () {
    const current = yield* readQuitResumeRecord(path);
    if (current.kind !== "record" || current.record.recordId !== recordId) {
      return false;
    }
    yield* clearQuitResumeRecord(path);
    return true;
  });

/**
 * RPC body: record first (failure fails the call so the renderer can fall back to
 * a plain interrupt) and immediately arm the abandon sweep — if this process is
 * still running `QUIT_RESUME_ABANDON_AFTER_MS` later, the quit was cancelled and
 * the record is dropped. Then interrupt every recorded thread. Interrupt failures
 * are logged, not surfaced — the record is already durable and the restart
 * reconciliation heals any turn the interrupt did not reach.
 */
export const prepareQuitResume = (input: {
  readonly request: OrchestrationPrepareQuitResumeInput;
  readonly recordPath: string;
  readonly getReadModel: () => Effect.Effect<
    { readonly threads: ReadonlyArray<QuitResumeRecordableThread> },
    never
  >;
  readonly dispatch: (command: OrchestrationCommand) => Effect.Effect<unknown, unknown>;
  readonly abandonAfter?: Duration.Input;
  /** Marks the record's origin, e.g. `UPDATE_RESUME_RECORD_ID_PREFIX` for an update install. */
  readonly recordIdPrefix?: string;
}): Effect.Effect<OrchestrationPrepareQuitResumeResult, unknown, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    // Stamp before the snapshot: anything that completes after the snapshot is
    // then provably "completed since the record" for the resume precondition.
    const now = new Date().toISOString();
    const readModel = yield* input.getReadModel();
    const running = buildQuitResumeRecord({
      request: input.request,
      threads: readModel.threads,
      recordId: `${input.recordIdPrefix ?? ""}${randomUUID()}`,
      now,
    });
    const resume = input.request.resume !== false;
    // An empty, durable record distinguishes an intentional stop from a crash,
    // including when shutdown beats the provider interrupt.
    const record = resume ? running : { ...running, threads: [] };
    yield* persistQuitResumeRecord({ path: input.recordPath, record });
    yield* Effect.logInfo("recorded running chats for resume after quit", {
      recordId: record.recordId,
      threadIds: record.threads.map((entry) => entry.threadId),
    });

    yield* sleepUnref(input.abandonAfter ?? Duration.millis(QUIT_RESUME_ABANDON_AFTER_MS)).pipe(
      Effect.andThen(clearQuitResumeRecordIfOwned(input.recordPath, record.recordId)),
      Effect.flatMap((cleared) =>
        cleared
          ? Effect.logWarning("quit did not complete; dropped the quit-resume record", {
              recordId: record.recordId,
            })
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("quit-resume abandon sweep failed", { recordId: record.recordId, cause }),
      ),
      // Detached on purpose: the sweep must outlive this request. If the process
      // exits first (the normal quit), the fiber simply dies with it.
      Effect.forkDetach,
    );

    // The durable write is the RPC acknowledgement contract. Interrupts are
    // best-effort and must not make the renderer miss its bounded quit wait;
    // process shutdown itself will stop any provider command that remains live.
    yield* Effect.forEach(
      running.threads,
      (entry) =>
        input
          .dispatch(
            buildQuitInterruptCommand({
              threadId: entry.threadId,
              turnId: entry.turnId,
              recordId: record.recordId,
              recordedAt: record.recordedAt,
              requestedByUser: !resume,
            }),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to interrupt chat for quit", {
                threadId: entry.threadId,
                cause,
              }),
            ),
          ),
      { discard: true, concurrency: "unbounded" },
    ).pipe(Effect.forkDetach);

    return {
      recordedThreadIds: record.threads.map((entry) => entry.threadId),
      recordedAt: record.recordedAt,
    };
  });

/**
 * Boot-time claim. Must run before commands are admitted so no quit prepared by
 * a freshly connected client can interleave with it; cheap when there is nothing
 * to resume (one `exists` probe). Never fails — resuming is best-effort.
 */
export const claimQuitResumeRecordAtStartup: Effect.Effect<
  QuitResumeRecordRead,
  never,
  ServerConfig | FileSystem.FileSystem
> = Effect.gen(function* () {
  const config = yield* ServerConfig;
  // Claim before dispatching. A crash mid-dispatch leaves the stable claim for
  // an idempotent retry on the next startup. An unreadable claim is terminal and
  // is removed so it does not get re-parsed on every later boot.
  const claimed = yield* claimQuitResumeRecord(config.quitResumeStatePath);
  if (claimed.kind === "unavailable") {
    yield* Effect.logWarning("retaining an unreadable quit-resume claim for a later startup", {
      path: claimed.claimPath ?? config.quitResumeStatePath,
    });
  } else if (claimed.kind === "invalid") {
    if (claimed.claimPath !== undefined) {
      yield* clearQuitResumeRecord(claimed.claimPath).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("unreadable quit-resume claim could not be removed", {
            path: claimed.claimPath,
            cause,
          }),
        ),
      );
    }
    yield* Effect.logWarning("dropped an unreadable quit-resume record", {
      path: config.quitResumeStatePath,
    });
  }
  return claimed;
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("claiming the quit-resume record failed", { cause }).pipe(
      Effect.as({ kind: "absent" } as const),
    ),
  ),
);

/**
 * Dispatch hidden continuations one by one. The decider re-checks each
 * `resumePrecondition` atomically, so a rejection means the thread moved on
 * between the plan and the dispatch; neither outcome fails the caller. Returns,
 * per command, whether it is settled (accepted, rejected or held back by
 * `beforeDispatch`); `false` marks a dispatch failure worth retrying.
 */
const dispatchResumeCommands = (input: {
  readonly engine: Pick<OrchestrationEngineService["Service"], "dispatch">;
  readonly commands: ReadonlyArray<ThreadTurnResumeCommand>;
  readonly label: string;
  readonly beforeDispatch?: (command: ThreadTurnResumeCommand) => Effect.Effect<boolean>;
  readonly onAccepted?: () => void;
  readonly onRejected?: () => void;
  readonly onFailed?: () => void;
}): Effect.Effect<ReadonlyArray<boolean>> =>
  Effect.forEach(
    input.commands,
    (command) =>
      (input.beforeDispatch?.(command) ?? Effect.succeed(true)).pipe(
        Effect.flatMap((proceed) =>
          !proceed
            ? Effect.succeed(true)
            : input.engine.dispatch(command).pipe(
                Effect.tap(() => Effect.sync(() => input.onAccepted?.())),
                Effect.as(true),
                Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
                  Effect.logInfo(`${input.label} turn was not accepted`, {
                    threadId: command.threadId,
                    detail: error.detail,
                  }).pipe(
                    Effect.tap(() => Effect.sync(() => input.onRejected?.())),
                    Effect.as(true),
                  ),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning(`${input.label} turn failed to dispatch`, {
                    threadId: command.threadId,
                    cause,
                  }).pipe(
                    Effect.tap(() => Effect.sync(() => input.onFailed?.())),
                    Effect.as(false),
                  ),
                ),
              ),
        ),
      ),
    { discard: false },
  );

/**
 * Boot-time consumer of a claimed record. Runs once after restart reconciliation
 * has settled the orphaned turns. A record written by an update install counts
 * each resume toward the restart-continuation cap of this boot (UPD-18). Every
 * failure is contained and logged — resuming must never affect server startup.
 */
export const resumeQuitInterruptedChats = (
  claimed: QuitResumeRecordRead,
  bootId: string,
): Effect.Effect<
  void,
  never,
  OrchestrationEngineService | SqlClient.SqlClient | FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    if (claimed.kind !== "record") {
      return;
    }
    const record = claimed.record;
    const engine = yield* OrchestrationEngineService;

    const readModel = yield* engine.getReadModel();
    const plan = planQuitResumeTurns({
      record,
      threads: readModel.threads,
      projects: readModel.projects,
    });

    if (plan.skipped.length > 0) {
      if (record.recordId.startsWith("crash:"))
        for (let index = 0; index < plan.skipped.length; index++)
          reportReliabilityIssue("recovery.crash_resume_skipped");
      yield* Effect.logInfo("skipping quit-resume for threads that moved on", {
        recordId: record.recordId,
        skipped: plan.skipped,
      });
    }

    if (plan.commands.length > 0) {
      yield* Effect.logInfo("resuming chats interrupted by the previous shutdown", {
        recordId: record.recordId,
        recordedAt: record.recordedAt,
        threadIds: plan.commands.map((command) => command.threadId),
      });
    }

    const isCrash = record.recordId.startsWith("crash:");
    const beforeDispatch = quitResumeRecordCountsTowardRestartCap(record.recordId)
      ? yield* updateResumeAdmission({ engine, record, threads: readModel.threads, bootId })
      : undefined;
    const completed = yield* dispatchResumeCommands({
      engine,
      commands: plan.commands,
      label: "quit-resume",
      ...(beforeDispatch ? { beforeDispatch } : {}),
      ...(isCrash
        ? {
            onAccepted: () => reportReliabilityIssue("recovery.crash_resume_accepted"),
            onRejected: () => reportReliabilityIssue("recovery.crash_resume_skipped"),
            onFailed: () => reportReliabilityIssue("recovery.crash_resume_failed"),
          }
        : {}),
    });

    if (claimed.claimPath !== undefined && completed.every(Boolean)) {
      yield* clearQuitResumeRecord(claimed.claimPath).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("completed quit-resume claim could not be removed", {
            path: claimed.claimPath,
            recordId: record.recordId,
            cause,
          }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("resuming chats after quit failed", { cause }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (claimed.kind === "record" && claimed.record.recordId.startsWith("crash:"))
              reportReliabilityIssue("recovery.crash_resume_failed");
          }),
        ),
      ),
    ),
  );

/** Threads a quit/crash record already owns; restart continuation must leave them alone. */
export function quitResumeRecordThreadIds(
  reads: ReadonlyArray<QuitResumeRecordRead>,
): ReadonlySet<ThreadId> {
  const ids = new Set<ThreadId>();
  for (const read of reads) {
    if (read.kind !== "record") continue;
    for (const entry of read.record.threads) ids.add(entry.threadId);
  }
  return ids;
}

/**
 * Pure: turn the restart continuation candidates (#154) into the same hidden
 * `thread.turn.resume` commands quit-resume sends. Threads owned by a quit or
 * crash record are dropped so one boot never resumes a thread twice; duplicate
 * candidates collapse. Command ids derive from the boot so a re-run of the same
 * boot dedups in the engine receipts.
 */
export function planRestartContinuationTurns(input: {
  readonly continuations: ReadonlyArray<{ readonly threadId: ThreadId; readonly turnId: TurnId }>;
  readonly quitResumeThreadIds: ReadonlySet<ThreadId>;
  readonly bootId: string;
  /** Taken before restart reconciliation; anything newer means the thread moved on. */
  readonly recordedAt: string;
  readonly threads: ReadonlyArray<QuitResumeThread>;
  readonly projects: ReadonlyArray<QuitResumeProject>;
  readonly now: string;
}): QuitResumePlan {
  const seen = new Set<ThreadId>();
  const threads: Array<QuitResumeRecord["threads"][number]> = [];
  for (const entry of input.continuations) {
    if (seen.has(entry.threadId) || input.quitResumeThreadIds.has(entry.threadId)) continue;
    seen.add(entry.threadId);
    threads.push({ threadId: entry.threadId, turnId: entry.turnId });
  }
  const plan = planQuitResumeTurns({
    record: {
      version: 1,
      recordId: input.bootId,
      recordedAt: input.recordedAt,
      continuationPrompt: CRASH_RESUME_CONTINUATION_PROMPT,
      threads,
    },
    threads: input.threads,
    projects: input.projects,
    commandKeyPrefix: "restart-continuation",
  });
  // Restart continuations have no durable claim to retry from, so they keep
  // stamping the dispatch time instead of the boot's recordedAt.
  return {
    ...plan,
    commands: plan.commands.map((command) => ({ ...command, createdAt: input.now })),
  };
}

/**
 * Count one boot's attempt to continue `(thread, turn)` durably and return the
 * consecutive attempt count; the same boot never counts twice. A continuation
 * resumes in a new turn, so the count carries over from the thread's earlier
 * cut turns until the chain proves stable: a turn completed or the user wrote
 * after the last attempt resets it. Null when the row could not be written:
 * the caller must not continue a turn whose attempt it cannot count (crash-loop
 * cap, D24).
 */
export const recordRestartContinuationAttempt = (input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly bootId: string;
  readonly now: string;
}): Effect.Effect<number | null, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* Effect.gen(function* () {
      yield* sql`
        DELETE FROM thread_restart_continuations
        WHERE thread_id = ${input.threadId}
          AND (
            EXISTS (
              SELECT 1 FROM projection_turns AS turn
              WHERE turn.thread_id = thread_restart_continuations.thread_id
                AND turn.state = 'completed'
                AND turn.completed_at > thread_restart_continuations.updated_at
            )
            OR EXISTS (
              SELECT 1 FROM projection_thread_messages AS message
              WHERE message.thread_id = thread_restart_continuations.thread_id
                AND message.role = 'user'
                AND message.message_id NOT LIKE ${`${TURN_RESUME_MESSAGE_ID_PREFIX}%`}
                AND message.created_at > thread_restart_continuations.updated_at
            )
          )
      `;
      yield* sql`
        INSERT INTO thread_restart_continuations (thread_id, turn_id, attempts, last_boot_id, updated_at)
        VALUES (
          ${input.threadId},
          ${input.turnId},
          1 + COALESCE((
            SELECT MAX(attempts) FROM thread_restart_continuations
            WHERE thread_id = ${input.threadId} AND last_boot_id IS NOT ${input.bootId}
          ), 0),
          ${input.bootId},
          ${input.now}
        )
        ON CONFLICT (thread_id, turn_id) DO UPDATE SET
          attempts = excluded.attempts,
          last_boot_id = excluded.last_boot_id,
          updated_at = excluded.updated_at
        WHERE thread_restart_continuations.last_boot_id IS NOT excluded.last_boot_id
      `;
      const rows = yield* sql<{ readonly attempts: number }>`
        SELECT attempts FROM thread_restart_continuations
        WHERE thread_id = ${input.threadId} AND turn_id = ${input.turnId}
      `;
      return rows[0]?.attempts ?? null;
    }).pipe(sql.withTransaction);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("could not record restart continuation attempt; not continuing", {
        threadId: input.threadId,
        cause,
      }).pipe(Effect.as(null)),
    ),
  );

/**
 * Count the attempt, then either allow the continuation or, past the cap,
 * leave the thread showing it waits for the user (D24).
 */
const admitRestartContinuation = (input: {
  readonly engine: Pick<OrchestrationEngineService["Service"], "dispatch">;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly bootId: string;
  readonly now: string;
}): Effect.Effect<boolean, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const attempts = yield* recordRestartContinuationAttempt(input);
    if (attempts === null) return false;
    if (restartContinuationWithinCap(attempts)) return true;
    yield* Effect.logInfo("restart continuation capped; waiting for the user", {
      threadId: input.threadId,
      attempts,
    });
    yield* input.engine
      .dispatch(planRestartContinuationCappedActivity({ ...input, attempts }))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not record the restart continuation cap", {
            threadId: input.threadId,
            cause,
          }),
        ),
      );
    return false;
  });

/**
 * An update install that keeps failing restarts the app in a loop; each resume of
 * its record counts like a restart continuation and stops past the same cap
 * (UPD-18). A thread recorded while connecting has no turn id; it is counted on
 * its latest turn, or resumes uncounted when it never had one (its resumed turn
 * is then counted by the next update).
 */
const updateResumeAdmission = (input: {
  readonly engine: Pick<OrchestrationEngineService["Service"], "dispatch">;
  readonly record: QuitResumeRecord;
  readonly threads: ReadonlyArray<QuitResumeThread>;
  readonly bootId: string;
}): Effect.Effect<
  (command: ThreadTurnResumeCommand) => Effect.Effect<boolean>,
  never,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const latestTurnIdByThread = new Map(
      input.threads.map((thread) => [thread.id, thread.latestTurn?.turnId] as const),
    );
    const turnIdByThread = new Map(
      input.record.threads.map(
        (entry) =>
          [entry.threadId, entry.turnId ?? latestTurnIdByThread.get(entry.threadId)] as const,
      ),
    );
    const now = new Date().toISOString();
    return (command: ThreadTurnResumeCommand) => {
      const turnId = turnIdByThread.get(command.threadId);
      return turnId === undefined
        ? Effect.succeed(true)
        : admitRestartContinuation({
            engine: input.engine,
            threadId: command.threadId,
            turnId,
            bootId: input.bootId,
            now,
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    };
  });

/**
 * Boot-time continuation of turns cut by the restart (#154). Runs after
 * restart reconciliation and after the quit-resume dispatch, forked so it never
 * delays readiness. Disabled by `continueThreadsAfterRestart`. Every failure is
 * contained and logged.
 */
export const resumeRestartContinuations = (input: {
  readonly continuations: ReadonlyArray<{ readonly threadId: ThreadId; readonly turnId: TurnId }>;
  readonly quitResumeRecords: ReadonlyArray<QuitResumeRecordRead>;
  readonly continueThreadsAfterRestart: boolean;
  readonly bootId: string;
  readonly recordedAt: string;
}): Effect.Effect<void, never, OrchestrationEngineService | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    if (!input.continueThreadsAfterRestart || input.continuations.length === 0) {
      return;
    }
    const engine = yield* OrchestrationEngineService;
    const sql = yield* SqlClient.SqlClient;
    const readModel = yield* engine.getReadModel();
    const now = new Date().toISOString();
    const plan = planRestartContinuationTurns({
      continuations: input.continuations,
      quitResumeThreadIds: quitResumeRecordThreadIds(input.quitResumeRecords),
      bootId: input.bootId,
      recordedAt: input.recordedAt,
      threads: readModel.threads,
      projects: readModel.projects,
      now,
    });
    if (plan.skipped.length > 0) {
      yield* Effect.logInfo("skipping restart continuation for threads that moved on", {
        skipped: plan.skipped,
      });
    }
    if (plan.commands.length === 0) {
      return;
    }
    const turnIdByThread = new Map(
      input.continuations.map((entry) => [entry.threadId, entry.turnId] as const),
    );
    yield* Effect.logInfo("continuing turns interrupted by the restart", {
      threadIds: plan.commands.map((command) => command.threadId),
    });
    yield* dispatchResumeCommands({
      engine,
      commands: plan.commands,
      label: "restart continuation",
      beforeDispatch: (command) => {
        const turnId = turnIdByThread.get(command.threadId);
        return turnId === undefined
          ? Effect.succeed(false)
          : admitRestartContinuation({
              engine,
              threadId: command.threadId,
              turnId,
              bootId: input.bootId,
              now,
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      },
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("continuing turns after restart failed", { cause }),
    ),
    // Decided either way: a wait pinned to a candidate may now follow the
    // continuation turn or deliver `interrupted` (HUB-8A).
    Effect.ensuring(releaseRestartContinuations(input.continuations)),
  );
