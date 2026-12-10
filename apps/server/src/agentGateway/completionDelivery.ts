import { CommandId, EventId, MessageId, ThreadId, TurnId } from "@synara/contracts";
import { Effect, Option } from "effect";
import { threadHasInFlightTurn } from "../orchestration/commandInvariants.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { THREAD_AWAIT_DEFERRED } from "../orchestration/threadAwaitGuard.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import type { AutoContinuationBudget } from "./autoContinuationBudget.ts";
import {
  type CompletionRepository,
  type GatewayCompletionWake,
  gatewayPartialWakeCommandId,
  gatewayWakeCommandId,
  WAVE_DISCARD_REASONS,
} from "./completionRepository.ts";
import {
  renderThreadResultData,
  renderThreadResultLines,
  summarizeWaitThreadText,
  type ThreadResultLine,
  USER_WROTE_AFTER_WAIT,
} from "./threadSummary.ts";

interface CompletionDeliveryDependencies {
  readonly repository: CompletionRepository;
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionTurns: ProjectionTurnRepositoryShape;
  readonly orchestrationEngine: OrchestrationEngineShape;
  /** D17 limits for wave wakes; omitted, wakes are not budgeted. */
  readonly autoBudget?: AutoContinuationBudget;
}

/** HUB-53: one wave child's frozen result as a budgeted resume line. */
const waveResultLine = (
  childThreadId: string,
  resultJson: string | undefined,
): ThreadResultLine => {
  let result: {
    status?: unknown;
    runId?: unknown;
    summary?: unknown;
    summaryTruncated?: unknown;
    error?: unknown;
  } = {};
  try {
    const parsed: unknown = JSON.parse(resultJson ?? "null");
    if (parsed !== null && typeof parsed === "object") result = parsed;
  } catch {
    // A malformed row still wakes the creator; it can read the child in full.
  }
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    threadId: childThreadId,
    state: text(result.status) ?? "unknown",
    runId: text(result.runId),
    summary: text(result.summary),
    summaryTruncated: result.summaryTruncated === true,
    error: text(result.error),
  };
};

/**
 * HUB-54: the partial-wake prompt lists finished and still-open children by id only;
 * child output is read through synara_read_thread as data.
 */
const partialWaveText = (
  wake: GatewayCompletionWake,
  finished: ReadonlyArray<string>,
  pending: ReadonlyArray<string>,
) => {
  const blocked = new Set(JSON.parse(wake.blockedChildThreadIdsJson) as string[]);
  const reason =
    blocked.size > 0
      ? "a delegated thread has been waiting for the user for at least five minutes"
      : "the wave passed its deadline";
  const open = pending
    .map((id) => (blocked.has(id) ? `${id} (waiting for the user)` : `${id} (still running)`))
    .join(", ");
  const read =
    finished.length > 0
      ? `Read these finished results with synara_read_thread: ${finished.join(", ")}.`
      : "No initial result has finished yet.";
  return `The delegated wave has partial results because ${reason}. ${read} Still open: ${open}. Continue with what is available and end your response; Synara wakes you once more when the open threads finish. Do not answer for the user or poll the open threads.`;
};

/**
 * How long a session that ended before the initial run's provider turn started stays
 * unsettled. A provider session can close during startup and be resumed for the same
 * request within a few seconds; reporting the end at once froze a run that went on to
 * complete as "interrupted".
 */
const PRE_START_FAILURE_SETTLE_MS = 30_000;

const GOAL_RUN_NOTE =
  "This thread now pursues a goal and keeps working after this run. This is the result of its initial run only, not of the goal; read the thread for its current progress.";

/** Stores each finished initial run once and records it on its creator. */
const recordCompletions = (dependencies: CompletionDeliveryDependencies) =>
  Effect.gen(function* () {
    const { repository, snapshotQuery, projectionTurns, orchestrationEngine } = dependencies;
    const pendingRows = yield* repository.pending();
    for (const row of pendingRows) {
      yield* Effect.gen(function* () {
        const childThreadId = ThreadId.makeUnsafe(row.childThreadId);
        // Session settlement precedes buffered assistant finalization. Wait for
        // ingestion's durable acknowledgement before reading the final response.
        if (row.resultJson === null && !(yield* repository.isOutputSettled(row.childThreadId)))
          return;
        const child = Option.getOrUndefined(yield* snapshotQuery.getThreadShellById(childThreadId));
        let resultJson = row.resultJson;
        if (resultJson === null) {
          const turns = yield* projectionTurns.listByThreadId({ threadId: childThreadId });
          // The initial message owns the run, never whichever turn is latest at poll time.
          const turn = turns.find(
            (entry) => entry.pendingMessageId === row.initialMessageId && entry.turnId !== null,
          );
          const failure = turn
            ? null
            : yield* repository.initialFailure(
                row.childThreadId,
                row.initialMessageId,
                new Date(Date.now() - PRE_START_FAILURE_SETTLE_MS).toISOString(),
              );
          const failedBeforeStart = failure !== null;
          if (
            child &&
            !failedBeforeStart &&
            (!turn || !["completed", "error", "interrupted"].includes(turn.state))
          )
            return;
          if (
            turn?.state === "completed" &&
            turn.turnId &&
            !(yield* repository.hasCompletedRun(row.childThreadId, turn.turnId))
          )
            return;
          // A goal keeps the child working past its initial run, which is all this reports.
          const goalRun = yield* repository.hasGoalHistory(
            row.childThreadId,
            turn?.completedAt ?? failure?.completedAt ?? new Date().toISOString(),
          );
          const detail = child
            ? Option.getOrUndefined(yield* snapshotQuery.getThreadDetailById(childThreadId))
            : undefined;
          const summary = summarizeWaitThreadText(
            detail?.messages.findLast(
              (message) =>
                message.role === "assistant" &&
                turn?.turnId != null &&
                message.turnId === turn.turnId,
            )?.text,
          );
          const error = !child
            ? "Child task was deleted."
            : turn?.state === "error" || failedBeforeStart
              ? (failure?.error ??
                (child.latestTurn?.turnId === turn?.turnId ? child.session?.lastError : null) ??
                (failure && failure.status !== "error"
                  ? "Initial run interrupted before provider start."
                  : "Initial run failed."))
              : null;
          resultJson = JSON.stringify({
            childThreadId: row.childThreadId,
            initialMessageId: row.initialMessageId,
            completedAt: turn?.completedAt ?? failure?.completedAt ?? new Date().toISOString(),
            runId: turn?.turnId ?? null,
            status: child
              ? (turn?.state ?? (failure && failure.status !== "error" ? "interrupted" : "error"))
              : "interrupted",
            provider: child?.modelSelection.provider ?? null,
            model: child?.modelSelection.model ?? null,
            summary: summary.summary,
            summaryTruncated: summary.truncated,
            error: error?.slice(0, 2000) ?? null,
            errorTruncated: (error?.length ?? 0) > 2000,
            ...(goalRun ? { note: GOAL_RUN_NOTE } : {}),
            readThread: { tool: "synara_read_thread", arguments: { threadId: row.childThreadId } },
          });
          yield* repository.saveResult(row.childThreadId, resultJson);
        }
        const result = JSON.parse(resultJson) as {
          status: string;
          completedAt?: string;
          summary: string | null;
          error: string | null;
          note?: string;
        };
        const payload = {
          ...JSON.parse(resultJson),
          detail: `Child: ${row.childThreadId}\n${result.note ? `${result.note}\n` : ""}${result.error ?? result.summary ?? "No final response."}\nFull result: synara_read_thread(${row.childThreadId})`,
        };
        const parentId = ThreadId.makeUnsafe(row.creatorThreadId);
        const parent = Option.getOrUndefined(yield* snapshotQuery.getThreadShellById(parentId));
        const available = parent !== undefined && parent.archivedAt == null;
        // Command receipts fingerprint the entire intent, including timestamps.
        // Replays must use the frozen result's timestamp, never the current clock.
        const createdAt = result.completedAt ?? row.createdAt;
        if (available) {
          // The decider checks archive state inside the command queue too.
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.makeUnsafe(`gateway-completion:${row.childThreadId}`),
            threadId: parentId,
            requireUnarchived: true,
            activity: {
              id: EventId.makeUnsafe(`gateway-completion:${row.childThreadId}`),
              kind: "synara.task.completed",
              tone: result.status === "error" ? "error" : "info",
              summary: `Delegated task ${result.status}`,
              payload,
              turnId: null,
              createdAt,
            },
            createdAt,
          });
        }
        if (!available && child) {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.makeUnsafe(`gateway-completion-unavailable:${row.childThreadId}`),
            threadId: childThreadId,
            activity: {
              id: EventId.makeUnsafe(`gateway-completion-unavailable:${row.childThreadId}`),
              kind: "synara.task.delivery-unavailable",
              tone: "info",
              summary: "Completion delivery unavailable: creator was archived or deleted",
              payload,
              turnId: null,
              createdAt,
            },
            createdAt,
          });
        }
        yield* repository.delivered(row.childThreadId, available);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("gateway completion delivery will retry", {
            childThreadId: row.childThreadId,
            error,
          }),
        ),
      );
    }
    return pendingRows.length > 0;
  });

/** Resumes each idle creator once for the delegated work its waves finished. */
const resumeCreators = (dependencies: CompletionDeliveryDependencies) =>
  Effect.gen(function* () {
    const { repository, snapshotQuery, orchestrationEngine, autoBudget } = dependencies;
    const pendingWakes = yield* repository.pendingWakes();
    for (const wake of pendingWakes) {
      yield* Effect.gen(function* () {
        const threadId = ThreadId.makeUnsafe(wake.threadId);
        // A resume admitted before a crash ends the wake; never send a second one.
        const receipt = yield* repository.wakeReceiptStatus(wake.operationId);
        if (receipt === "accepted") return yield* repository.finishWake(wake.operationId);
        if (receipt !== null)
          return yield* repository.discardWake(wake, WAVE_DISCARD_REASONS.rejected);
        // HUB-54: open children make this the wave's single partial wake.
        const pendingChildThreadIds = (
          JSON.parse(wake.pendingChildThreadIdsJson) as string[]
        ).toSorted();
        const partial = pendingChildThreadIds.length > 0;
        if (partial && (yield* repository.wakeReceiptStatus(wake.operationId, true)) !== null)
          return yield* repository.finishPartialWake(wake);
        // The creator read or received every result itself; there is nothing to resume for.
        if (!partial && wake.allConsumed === 1)
          return yield* repository.finishWake(wake.operationId);
        const parent = Option.getOrUndefined(yield* snapshotQuery.getThreadShellById(threadId));
        // HUB-23: only a deleted or archived creator, or an explicit Stop, rollback or
        // handoff, ends the wave. A later user message, snooze or busy turn only delays it.
        if (parent === undefined) return yield* repository.finishWake(wake.operationId);
        if (parent.archivedAt != null)
          return yield* repository.discardWake(wake, WAVE_DISCARD_REASONS.unavailable);
        const revoked = yield* repository.wakeRevocation(wake);
        if (revoked !== null) return yield* repository.discardWake(wake, revoked);
        if (parent.usageLimitRecoveryCancelledTurnId === wake.sourceTurnId)
          return yield* repository.discardWake(wake, WAVE_DISCARD_REASONS.stopped);
        if (
          parent.modelSelection.provider !== wake.provider ||
          parent.modelSelection.instanceId !== (wake.instanceId ?? undefined)
        )
          return yield* repository.discardWake(wake, WAVE_DISCARD_REASONS.handedOff);
        // D18: a usage-limit recovery resumes the creator on its own; keep the wake.
        if (parent.usageLimitRecovery != null) return;
        // The wake re-anchors on the creator's latest completed turn. An errored or
        // interrupted turn without a Stop waits for the next completed one (D2).
        const anchor = parent.latestTurn;
        if (
          anchor?.turnId == null ||
          anchor.state !== "completed" ||
          parent.snoozedUntil != null ||
          parent.claudeCacheReview != null ||
          parent.hasPendingApprovals ||
          parent.hasPendingUserInput ||
          threadHasInFlightTurn(parent)
        )
          return;
        // D17: over budget, the wake stays pending and the creator gets a notice.
        if (
          autoBudget &&
          !(yield* autoBudget.admit({ threadId: wake.threadId, continuationId: wake.operationId }))
            .allowed
        )
          return;
        const latestUserMessageAt = parent.latestUserMessageAt ?? null;
        const userWroteAfter = latestUserMessageAt !== wake.latestUserMessageAt;
        const childThreadIds = JSON.parse(wake.childThreadIdsJson) as string[];
        const resultsJson = JSON.parse(wake.resultsJson) as string[];
        const lines = childThreadIds
          .map((childThreadId, index) => waveResultLine(childThreadId, resultsJson[index]))
          .toSorted((left, right) => left.threadId.localeCompare(right.threadId));
        const commandId = CommandId.makeUnsafe(
          partial
            ? gatewayPartialWakeCommandId(wake.operationId)
            : gatewayWakeCommandId(wake.operationId),
        );
        // The durable command is admitted before provider work starts, with a CAS
        // against the original parent turn. The prompt is built only from frozen
        // result rows, so every replay carries the same text (HUB-53).
        const outcome = yield* orchestrationEngine
          .dispatch({
            type: "thread.turn.start",
            commandId,
            threadId,
            dispatchOrigin: "agent",
            dispatchMode: "queue",
            runtimeMode: parent.runtimeMode,
            interactionMode: "default",
            gatewayCompletionPrecondition: {
              sourceTurnId: TurnId.makeUnsafe(anchor.turnId),
              provider: wake.provider,
              ...(wake.instanceId === null ? {} : { instanceId: wake.instanceId }),
              runtimeMode: parent.runtimeMode,
              latestUserMessageAt,
            },
            message: {
              messageId: MessageId.makeUnsafe(`${commandId}:message`),
              role: "user",
              // HUB-54: a partial wake lists ids only; a full wake carries the frozen results (HUB-53).
              text: partial
                ? `${partialWaveText(
                    wake,
                    lines.map((line) => line.threadId),
                    pendingChildThreadIds,
                  )}${userWroteAfter ? `\n${USER_WROTE_AFTER_WAIT}` : ""}`
                : [
                    `The delegated wave reached a terminal state. Its initial results are below; read any thread in full with synara_read_thread and continue the original task: ${lines.map((line) => line.threadId).join(", ")}.`,
                    renderThreadResultData(renderThreadResultLines(lines)),
                    ...(userWroteAfter ? [USER_WROTE_AFTER_WAIT] : []),
                  ].join("\n\n"),
              attachments: [],
            },
            createdAt: wake.createdAt,
          })
          .pipe(
            Effect.map(() => "accepted" as const),
            Effect.catchTags({
              // A transient invariant (busy, snoozed, superseded) keeps the wake armed.
              OrchestrationCommandInvariantError: (error) =>
                Effect.succeed(
                  error.detail.startsWith(THREAD_AWAIT_DEFERRED)
                    ? ("deferred" as const)
                    : ("rejected" as const),
                ),
              OrchestrationCommandPreviouslyRejectedError: () =>
                Effect.succeed("rejected" as const),
              // A receipt bound to other text (a wake sent before an upgrade) already admitted this wave.
              OrchestrationCommandIdentityCollisionError: () => Effect.succeed("accepted" as const),
            }),
          );
        // A partial wake is sent at most once; either way the wave waits for its full wake.
        if (partial) {
          if (outcome !== "deferred") yield* repository.finishPartialWake(wake);
          return;
        }
        if (outcome === "accepted") yield* repository.finishWake(wake.operationId);
        if (outcome === "rejected")
          yield* repository.discardWake(wake, WAVE_DISCARD_REASONS.rejected);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("gateway follow-up will retry", {
            operationId: wake.operationId,
            error: error._tag,
          }),
        ),
      );
    }
    return pendingWakes.length > 0;
  });

/** Re-read durable state on every pass; no in-memory terminal-event ownership. */
export const deliverGatewayCompletions = (dependencies: CompletionDeliveryDependencies) =>
  Effect.gen(function* () {
    const hadPendingCompletions = yield* recordCompletions(dependencies);
    const hadPendingWakes = yield* resumeCreators(dependencies);
    return hadPendingCompletions || hadPendingWakes;
  });
