import { ThreadId, TurnId, type SynaraWaitedThreadResult } from "@synara/contracts";
import { TURN_RESUME_MESSAGE_ID_PREFIX } from "@synara/shared/turnResume";
import { Clock, Effect, Option, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { isRestartContinuationHeld } from "../orchestration/restartContinuationHolds.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  joinMessageTextChunks,
  selectPinnedMessageTextChunks,
} from "../persistence/messageTextChunks.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import { PROVIDER_RUNTIME_INGESTION_CONSUMER } from "../persistence/Services/ProviderRuntimeEvents.ts";
import type { CompletionRepository } from "./completionRepository.ts";
import { ORCHESTRA_RESULT_BUDGET_BYTES } from "./orchestraResult.ts";
import { summarizeOrchestraWorkerText, summarizeWaitThreadText } from "./threadSummary.ts";
import { ToolInputError } from "./toolInput.ts";
import { GatewayToolError } from "./toolRuntime.ts";

// ORQ-27 reads these to tell a cancelled worker from one the user interrupted.
export const AWAITED_TASK_DELETED = "Awaited task was deleted.";
export const AWAITED_RUN_UNAVAILABLE = "Awaited run is no longer available.";
export const AWAITED_QUEUED_TASK_CANCELLED =
  "Awaited queued task was cancelled or removed before provider start.";
export const AWAITED_TASK_CANCELLED_BEFORE_START =
  "Awaited task was cancelled before provider start.";
export const AWAITED_MESSAGE_SUPERSEDED =
  "Awaited message never started a run of its own; the thread moved on to a later request.";

/**
 * How long a run that already ended may wait for Synara's own bookkeeping (streaming flags,
 * the provider completion record, a continuation that never started) before the wait
 * reports what the thread's transcript holds instead of waiting on it forever.
 */
export const STALE_RESULT_GRACE_MS = 5 * 60_000;

export interface PinnedThreadTarget {
  readonly threadId: string;
  readonly runId: string | null;
  readonly messageId: string | null;
}

export interface NativeTurnCompletion {
  readonly sequence: number;
  readonly runtimeSequence: number;
  readonly state: "completed" | "failed" | "interrupted" | "cancelled";
  readonly error: string | null;
}

export const makeNativeTurnCompletionReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (threadId: string, runId: string) =>
    sql<NativeTurnCompletion>`
      SELECT sequence, json_extract(payload_json, '$.activity.sequence') AS "runtimeSequence",
        json_extract(payload_json, '$.activity.payload.state') AS state,
        json_extract(payload_json, '$.activity.payload.errorMessage') AS error
      FROM orchestration_events
      WHERE stream_id = ${threadId} AND event_type = 'thread.activity-appended'
        AND actor_kind = 'provider'
        AND json_extract(payload_json, '$.activity.kind') = 'turn.completed'
        AND json_extract(payload_json, '$.activity.turnId') = ${runId}
        AND json_extract(payload_json, '$.activity.payload.state') IN ('completed', 'failed', 'interrupted', 'cancelled')
        AND command_id = 'provider:' || json_extract(payload_json, '$.activity.id')
          || ':thread-activity-append:' || ${threadId} || ':turn.completed:'
          || json_extract(payload_json, '$.activity.id')
        AND json_type(payload_json, '$.activity.sequence') = 'integer'
        AND json_extract(payload_json, '$.activity.sequence') <= COALESCE((
          SELECT last_acked_sequence FROM provider_runtime_event_consumers
          WHERE consumer_name = ${PROVIDER_RUNTIME_INGESTION_CONSUMER}), -1)
      ORDER BY sequence LIMIT 1
    `.pipe(Effect.map((rows) => rows[0] ?? null));
});

interface ThreadTargetDependencies {
  readonly snapshotQuery: Pick<
    ProjectionSnapshotQueryShape,
    "getThreadShellById" | "getThreadDetailById"
  >;
  readonly projectionTurns: Pick<
    ProjectionTurnRepositoryShape,
    "getByTurnId" | "listByThreadId" | "getPendingTurnStartByThreadId"
  >;
}

const PersistedAssistantResult = Schema.Struct({
  text: Schema.String,
  encodedText: Schema.NullOr(Schema.fromJsonString(Schema.String)),
  textChunks: Schema.fromJsonString(Schema.Array(Schema.String)),
  hasStreaming: Schema.Number,
});

export const makeThreadTargetPinner = (dependencies: ThreadTargetDependencies) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (input: { readonly threadId: string; readonly runId?: string | null }) =>
      Effect.gen(function* () {
        const threadId = ThreadId.makeUnsafe(input.threadId);
        const child = Option.getOrUndefined(
          yield* dependencies.snapshotQuery.getThreadShellById(threadId),
        );
        if (!child) {
          return yield* Effect.fail(
            new GatewayToolError("thread_not_found", `Thread '${threadId}' does not exist.`),
          );
        }
        if (input.runId != null) {
          const turn = Option.getOrUndefined(
            yield* dependencies.projectionTurns.getByTurnId({
              threadId,
              turnId: TurnId.makeUnsafe(input.runId),
            }),
          );
          if (!turn) {
            return yield* Effect.fail(
              new ToolInputError(`Run '${input.runId}' does not exist in thread '${threadId}'.`),
            );
          }
          return { threadId, runId: turn.turnId, messageId: turn.pendingMessageId };
        }
        const latestRequest = (yield* sql<{
          messageId: string;
          queued: number;
        }>`
          SELECT json_extract(request.payload_json, '$.messageId') AS "messageId",
            EXISTS (SELECT 1 FROM queued_turn_promotions AS queued
              WHERE queued.thread_id = request.stream_id
                AND queued.message_id = json_extract(request.payload_json, '$.messageId')
                AND queued.state IN ('queued', 'promoting')) AS queued
          FROM orchestration_events AS request
          WHERE request.stream_id = ${threadId}
            AND request.event_type IN ('thread.turn-queued', 'thread.turn-start-requested')
            AND json_type(request.payload_json, '$.messageId') = 'text'
            AND COALESCE(request.command_id, '') NOT GLOB 'server:dispatch-queued-turn:*'
          ORDER BY request.sequence DESC LIMIT 1
        `)[0];
        const pending = Option.getOrUndefined(
          yield* dependencies.projectionTurns.getPendingTurnStartByThreadId({ threadId }),
        );
        if (latestRequest) {
          const matchingTurns = (yield* dependencies.projectionTurns.listByThreadId({
            threadId,
          })).filter(
            (turn) => turn.turnId !== null && turn.pendingMessageId === latestRequest.messageId,
          );
          if (
            matchingTurns.length > 0 &&
            (matchingTurns.length > 1 ||
              latestRequest.queued === 1 ||
              pending?.messageId === latestRequest.messageId)
          ) {
            return yield* Effect.fail(
              new ToolInputError(
                `Pending message '${latestRequest.messageId}' was reused. Wait for its new run ID and select that run explicitly.`,
              ),
            );
          }
          if (matchingTurns.length === 0) {
            return { threadId, runId: null, messageId: latestRequest.messageId };
          }
          return { threadId, runId: matchingTurns[0]!.turnId, messageId: latestRequest.messageId };
        }
        if (pending) {
          const previous = (yield* dependencies.projectionTurns.listByThreadId({ threadId })).some(
            (turn) => turn.turnId !== null && turn.pendingMessageId === pending.messageId,
          );
          if (previous) {
            return yield* Effect.fail(
              new ToolInputError(
                `Pending message '${pending.messageId}' was reused. Wait for its new run ID and select that run explicitly.`,
              ),
            );
          }
          return { threadId, runId: null, messageId: pending.messageId };
        }
        const latestTurn = child.latestTurn
          ? Option.getOrUndefined(
              yield* dependencies.projectionTurns.getByTurnId({
                threadId,
                turnId: child.latestTurn.turnId,
              }),
            )
          : undefined;
        if (latestTurn) {
          return { threadId, runId: latestTurn.turnId, messageId: latestTurn.pendingMessageId };
        }
        const planned = (yield* sql<{ messageId: string }>`
          SELECT json_extract(entry.value, '$.ids.messageId') AS "messageId"
          FROM agent_gateway_operations AS operation, json_each(operation.plan_json) AS entry
          WHERE operation.status = 'completed'
            AND json_extract(entry.value, '$.ids.threadId') = ${threadId}
            AND json_type(entry.value, '$.ids.messageId') = 'text'
          ORDER BY operation.created_at DESC LIMIT 1
        `)[0];
        if (planned) return { threadId, runId: null, messageId: planned.messageId };
        return yield* Effect.fail(
          new ToolInputError(`Thread '${threadId}' has no dispatched task to await.`),
        );
      });
  });

/** Error of an awaited run the restart cut and nothing continued; the wait adds a restart notice. */
export const WAIT_TARGET_RESTART_CUT_ERROR =
  "Awaited run was cut by a server restart and was not continued.";

/** A restart can cut a continuation again; the crash cap (3) bounds the chain. */
const MAX_CONTINUATION_HOPS = 4;

export const makePinnedThreadResultReader = (
  dependencies: ThreadTargetDependencies & {
    readonly repository: Pick<
      CompletionRepository,
      "hasCompletedRun" | "isOutputSettled" | "initialFailure"
    >;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const readNativeCompletion = yield* makeNativeTurnCompletionReader;
    // A message natively steered into a live turn never opens a turn of its own, so no turn
    // carries it as its pending message. The live turn answers it, and settles it.
    const readSteeredTurn = (threadId: ThreadId, messageId: string | null) =>
      Effect.gen(function* () {
        if (messageId === null) return undefined;
        const message = (yield* sql<{
          createdAt: string;
          turnId: string | null;
          startsNewTurn: number | null;
        }>`
          SELECT created_at AS "createdAt", turn_id AS "turnId", starts_new_turn AS "startsNewTurn"
          FROM projection_thread_messages
          WHERE thread_id = ${threadId} AND message_id = ${messageId} AND role = 'user'
        `)[0];
        if (!message || message.startsNewTurn !== 0) return undefined;
        const turns = (yield* dependencies.projectionTurns.listByThreadId({ threadId })).filter(
          (entry) => entry.turnId !== null,
        );
        if (message.turnId !== null) return turns.find((entry) => entry.turnId === message.turnId);
        const live = turns
          .filter((entry) => entry.requestedAt <= message.createdAt)
          .toSorted((left, right) => right.requestedAt.localeCompare(left.requestedAt))[0];
        // A turn that ended before the steer arrived did not take it.
        return live && (live.completedAt === null || live.completedAt >= message.createdAt)
          ? live
          : undefined;
      });
    const endedLongAgo = (turn: { completedAt: string | null; requestedAt: string }) =>
      Effect.gen(function* () {
        const endedMs = Date.parse(turn.completedAt ?? turn.requestedAt);
        return (
          Number.isFinite(endedMs) &&
          (yield* Clock.currentTimeMillis) - endedMs > STALE_RESULT_GRACE_MS
        );
      });
    // A queued message that was merged or dropped never opens a turn of its own. Once the
    // thread has started later work and nothing still holds the message in its queue, no
    // run is coming for it.
    const messageSuperseded = (threadId: ThreadId, messageId: string) =>
      Effect.gen(function* () {
        const message = (yield* sql<{ createdAt: string }>`
          SELECT created_at AS "createdAt" FROM projection_thread_messages
          WHERE thread_id = ${threadId} AND message_id = ${messageId} AND role = 'user'
        `)[0];
        if (!message) return false;
        const createdMs = Date.parse(message.createdAt);
        if (
          !Number.isFinite(createdMs) ||
          (yield* Clock.currentTimeMillis) - createdMs <= STALE_RESULT_GRACE_MS
        )
          return false;
        const held = (yield* sql<{ count: number }>`
          SELECT count(*) AS count FROM queued_turn_promotions
          WHERE thread_id = ${threadId} AND message_id = ${messageId}
            AND state IN ('queued', 'promoting')
        `)[0]?.count;
        if (held !== 0) return false;
        return (yield* dependencies.projectionTurns.listByThreadId({ threadId })).some(
          (entry) => entry.turnId !== null && entry.requestedAt > message.createdAt,
        );
      });
    const read = (
      pin: PinnedThreadTarget,
      hops: number,
    ): Effect.Effect<SynaraWaitedThreadResult | null, unknown> =>
      Effect.gen(function* () {
        const threadId = ThreadId.makeUnsafe(pin.threadId);
        const child = Option.getOrUndefined(
          yield* dependencies.snapshotQuery.getThreadShellById(threadId),
        );
        // ORQ-25: an Orchestra worker's report keeps up to the 16 KB delivery budget.
        const orchestraWorker = child?.orchestraRole === "worker";
        const result = (
          state: "completed" | "error" | "interrupted",
          runId: string | null,
          error: string | null,
          text?: string,
        ): SynaraWaitedThreadResult => {
          const summary = orchestraWorker
            ? summarizeOrchestraWorkerText(text, ORCHESTRA_RESULT_BUDGET_BYTES)
            : summarizeWaitThreadText(text);
          return {
            threadId,
            runId: runId === null ? null : TurnId.makeUnsafe(runId),
            state,
            terminal: true,
            timedOut: false,
            summary: summary.summary,
            summaryTruncated: summary.truncated,
            error: summarizeWaitThreadText(error).summary,
            readThread: { tool: "synara_read_thread", arguments: { threadId } },
          };
        };
        if (!child) return result("interrupted", pin.runId, AWAITED_TASK_DELETED);
        if (pin.runId === null && pin.messageId === null) {
          return yield* Effect.fail(
            new ToolInputError("An awaited task needs a run or message ID."),
          );
        }
        const turn =
          pin.runId !== null
            ? Option.getOrUndefined(
                yield* dependencies.projectionTurns.getByTurnId({
                  threadId,
                  turnId: TurnId.makeUnsafe(pin.runId),
                }),
              )
            : ((yield* dependencies.projectionTurns.listByThreadId({ threadId }))
                .filter(
                  (entry) => entry.turnId !== null && entry.pendingMessageId === pin.messageId,
                )
                .toSorted(
                  (left, right) =>
                    left.requestedAt.localeCompare(right.requestedAt) ||
                    (left.turnId ?? "").localeCompare(right.turnId ?? ""),
                )[0] ?? (yield* readSteeredTurn(threadId, pin.messageId)));
        if (!turn || turn.turnId === null) {
          if (pin.runId !== null) {
            return result("interrupted", pin.runId, AWAITED_RUN_UNAVAILABLE);
          }
          const queued = (yield* sql<{ cancelled: number; removed: number; stopped: number }>`
            SELECT
              COALESCE((SELECT state = 'cancelled' FROM queued_turn_promotions
                WHERE thread_id = ${threadId} AND message_id = ${pin.messageId}
                ORDER BY queued_event_sequence DESC LIMIT 1), 0) AS cancelled,
              EXISTS (SELECT 1 FROM orchestration_events AS sent
                WHERE sent.stream_id = ${threadId} AND sent.event_type = 'thread.message-sent'
                  AND json_extract(sent.payload_json, '$.messageId') = ${pin.messageId}
                  AND json_extract(sent.payload_json, '$.role') = 'user'
                  AND EXISTS (SELECT 1 FROM projection_state
                    WHERE projector IN ('projection.hot', 'projection.thread-messages')
                      AND last_applied_sequence >= sent.sequence)
                  AND NOT EXISTS (SELECT 1 FROM projection_thread_messages
                    WHERE thread_id = ${threadId} AND message_id = ${pin.messageId})) AS removed,
              EXISTS (SELECT 1 FROM orchestration_events AS request
                JOIN orchestration_events AS stopped ON stopped.stream_id = request.stream_id
                  AND stopped.sequence > request.sequence
                WHERE request.stream_id = ${threadId} AND request.event_type = 'thread.turn-queued'
                  AND json_extract(request.payload_json, '$.messageId') = ${pin.messageId}
                  AND stopped.event_type IN ('thread.session-stop-requested', 'thread.archived')) AS stopped
            WHERE EXISTS (SELECT 1 FROM orchestration_events
              WHERE stream_id = ${threadId} AND event_type = 'thread.turn-queued'
                AND json_extract(payload_json, '$.messageId') = ${pin.messageId})
              OR EXISTS (SELECT 1 FROM queued_turn_promotions
                WHERE thread_id = ${threadId} AND message_id = ${pin.messageId})
          `)[0];
          if (queued && (queued.cancelled === 1 || queued.removed === 1 || queued.stopped === 1)) {
            return result("interrupted", null, AWAITED_QUEUED_TASK_CANCELLED);
          }
          if (pin.messageId !== null && (yield* messageSuperseded(threadId, pin.messageId))) {
            return result("interrupted", null, AWAITED_MESSAGE_SUPERSEDED);
          }
          if (!(yield* dependencies.repository.isOutputSettled(threadId))) return null;
          const failure =
            pin.messageId !== null
              ? yield* dependencies.repository.initialFailure(
                  threadId,
                  pin.messageId,
                  // Fork pins keep their immediate check (no upstream settle delay).
                  new Date().toISOString(),
                )
              : null;
          if (failure) {
            return result(
              failure.status === "error" ? "error" : "interrupted",
              pin.runId,
              failure.error ?? "Awaited task stopped before its provider run started.",
            );
          }
          const cancelled = (yield* sql<{ eventType: string }>`
            SELECT terminal.event_type AS "eventType"
            FROM orchestration_events AS initial
            JOIN orchestration_events AS terminal ON terminal.stream_id = initial.stream_id
              AND terminal.sequence > initial.sequence
            WHERE initial.stream_id = ${threadId}
              AND initial.event_type = 'thread.turn-start-requested'
              AND json_extract(initial.payload_json, '$.messageId') = ${pin.messageId}
              AND (terminal.event_type IN ('thread.session-stop-requested', 'thread.archived',
                'thread.turn-interrupt-requested') OR (terminal.event_type = 'thread.claude-cache-response-requested'
                AND json_extract(terminal.payload_json, '$.decision') = 'cancel'))
              AND NOT EXISTS (SELECT 1 FROM orchestration_events AS later
                WHERE later.stream_id = initial.stream_id AND later.sequence > initial.sequence
                  AND later.sequence < terminal.sequence AND later.event_type = 'thread.turn-start-requested')
            ORDER BY terminal.sequence LIMIT 1
          `)[0];
          if (cancelled) {
            return result("interrupted", pin.runId, AWAITED_TASK_CANCELLED_BEFORE_START);
          }
          return null;
        }
        if (turn.state !== "completed" && turn.state !== "error" && turn.state !== "interrupted") {
          return null;
        }
        let restartCut = false;
        if (turn.state === "interrupted") {
          // HUB-8A: a run the restart cut follows its continuation turn instead of
          // ending the wait; the boot decides first, so a held run keeps waiting.
          if (isRestartContinuationHeld(threadId, turn.turnId)) return null;
          const continuation = (yield* sql<{ eventId: string }>`
            SELECT event_id AS "eventId" FROM orchestration_events
            WHERE stream_id = ${threadId} AND event_type = 'thread.goal-continuation-requested'
              AND json_extract(payload_json, '$.sourceTurnId') = ${turn.turnId}
              AND (command_id GLOB 'restart-continuation:*' OR command_id GLOB 'quit-resume:*')
            ORDER BY sequence LIMIT 1
          `)[0];
          if (continuation && hops < MAX_CONTINUATION_HOPS) {
            const messageId = `${TURN_RESUME_MESSAGE_ID_PREFIX}${continuation.eventId}`;
            const next = (yield* dependencies.projectionTurns.listByThreadId({ threadId })).find(
              (entry) => entry.turnId !== null && entry.pendingMessageId === messageId,
            );
            if (next?.turnId) {
              return yield* read({ threadId, runId: next.turnId, messageId }, hops + 1);
            }
            // Requested but not started yet; once the thread moves on without it, deliver.
            if (child.latestTurn?.turnId === turn.turnId && !(yield* endedLongAgo(turn)))
              return null;
          }
          const cut = (yield* sql<{ restart: number; quit: number }>`
              SELECT
                EXISTS (SELECT 1 FROM orchestration_events
                  WHERE stream_id = ${threadId} AND event_type = 'thread.session-set'
                    AND command_id GLOB 'restart-reconcile:*'
                    AND json_extract(payload_json, '$.session.status') = 'interrupted'
                    AND occurred_at >= ${turn.requestedAt}) AS restart,
                EXISTS (SELECT 1 FROM orchestration_events
                  WHERE stream_id = ${threadId} AND event_type = 'thread.turn-interrupt-requested'
                    AND command_id GLOB 'quit-resume-interrupt:*'
                    AND occurred_at >= ${turn.requestedAt}) AS quit
            `)[0];
          // A quit or update that resumes chats ("Update now") interrupts the run before the
          // process exits and continues it after the relaunch. Until that continuation is
          // requested the run is not over: wait for it while the thread has not moved on.
          if (
            cut?.quit === 1 &&
            !continuation &&
            child.latestTurn?.turnId === turn.turnId &&
            !(yield* endedLongAgo(turn))
          ) {
            return null;
          }
          restartCut = cut?.restart === 1 || cut?.quit === 1;
        }
        const terminal = yield* readNativeCompletion(threadId, turn.turnId);
        if (terminal) {
          const pendingOutput = (yield* sql<{ count: number }>`
            SELECT count(*) AS count FROM provider_runtime_events
            WHERE thread_id = ${threadId} AND turn_id = ${turn.turnId}
              AND sequence > COALESCE((SELECT last_acked_sequence
                FROM provider_runtime_event_consumers
                WHERE consumer_name = ${PROVIDER_RUNTIME_INGESTION_CONSUMER}), 0)
          `)[0]?.count;
          if (pendingOutput !== 0) return null;
        } else if (!(yield* dependencies.repository.isOutputSettled(threadId))) {
          return null;
        }
        const state =
          terminal?.state === "failed"
            ? "error"
            : terminal?.state === "interrupted" || terminal?.state === "cancelled"
              ? "interrupted"
              : turn.state;
        if (
          state === "completed" &&
          terminal?.state !== "completed" &&
          !(yield* dependencies.repository.hasCompletedRun(threadId, turn.turnId)) &&
          !(yield* endedLongAgo(turn))
        ) {
          return null;
        }
        const goal = (yield* sql<{ count: number }>`
          WITH anchor AS (
            SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
            WHERE stream_id = ${threadId} AND event_type = 'thread.turn-start-requested'
              AND json_extract(payload_json, '$.messageId') = ${turn.pendingMessageId ?? pin.messageId}
              AND occurred_at <= ${turn.requestedAt}
          ), goals AS (
            SELECT sequence, json_extract(payload_json, '$.goal') AS goal
            FROM orchestration_events
            WHERE stream_id = ${threadId} AND event_type IN ('thread.created', 'thread.meta-updated')
              AND json_type(payload_json, '$.goal') IS NOT NULL
              AND (${terminal?.sequence ?? null} IS NULL OR sequence <= ${terminal?.sequence ?? null})
              AND occurred_at <= ${turn.completedAt ?? turn.requestedAt}
          )
          SELECT count(*) AS count FROM goals
          WHERE length(trim(COALESCE(goal, ''))) > 0
            AND (sequence >= (SELECT sequence FROM anchor)
              OR sequence = (SELECT MAX(sequence) FROM goals WHERE sequence < (SELECT sequence FROM anchor)))
        `)[0]?.count;
        if (goal) {
          return result(
            "error",
            turn.turnId,
            "Awaiting a run does not establish goal completion. Read the thread for goal progress.",
          );
        }
        const detail = Option.getOrUndefined(
          yield* dependencies.snapshotQuery.getThreadDetailById(threadId),
        );
        if (!detail) return result("interrupted", turn.turnId, AWAITED_TASK_DELETED);
        const messages = detail.messages.filter(
          (message) => message.role === "assistant" && message.turnId === turn.turnId,
        );
        // A flag still marking an ended run's message as streaming must not hold the wait for
        // good: after the grace period the transcript's final assistant message is the result.
        const staleRun = yield* endedLongAgo(turn);
        if (messages.some((message) => message.streaming) && !staleRun) return null;
        const storedRow = (yield* sql`
          SELECT message.text, message.text_json AS "encodedText",
            ${selectPinnedMessageTextChunks(sql, "message")},
            EXISTS (SELECT 1 FROM projection_thread_messages AS pending
              WHERE pending.thread_id = message.thread_id AND pending.turn_id = message.turn_id
                AND pending.role = 'assistant' AND pending.is_streaming = 1) AS "hasStreaming"
          FROM projection_thread_messages AS message
          WHERE message.thread_id = ${threadId} AND message.turn_id = ${turn.turnId}
            AND message.role = 'assistant'
          ORDER BY CASE WHEN message.message_id = ${turn.assistantMessageId} THEN 1 ELSE 0 END DESC,
            CASE WHEN message.sequence IS NULL THEN 0 ELSE 1 END DESC,
            message.sequence DESC, message.created_at DESC, message.message_id DESC
          LIMIT 1
        `)[0];
        const stored = storedRow
          ? yield* Schema.decodeUnknownEffect(PersistedAssistantResult)(storedRow)
          : null;
        if (stored?.hasStreaming === 1 && !staleRun) return null;
        const error =
          state === "error"
            ? (terminal?.error ??
              (child.latestTurn?.turnId === turn.turnId ? child.session?.lastError : null) ??
              "Awaited run failed.")
            : state === "interrupted" && restartCut
              ? WAIT_TARGET_RESTART_CUT_ERROR
              : null;
        return result(
          state,
          turn.turnId,
          error,
          stored ? joinMessageTextChunks(stored) : messages.at(-1)?.text,
        );
      });
    return (pin: PinnedThreadTarget) => read(pin, 0);
  });
