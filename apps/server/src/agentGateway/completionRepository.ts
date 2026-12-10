import type { ProviderKind, RuntimeMode } from "@synara/contracts";
import { Clock, Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { PROVIDER_RUNTIME_INGESTION_CONSUMER } from "../persistence/Services/ProviderRuntimeEvents.ts";
import { BLOCKED_TARGET_WAKE_AFTER_MS, WAIT_DEFAULT_DEADLINE_MINUTES } from "./awaitThreads.ts";
import { makeNoticeRepository, WAVE_PARTIAL_WAKE_MARKER } from "./noticeRepository.ts";
import { renderThreadResultData } from "./threadSummary.ts";
import { delegatedResultCapacity, renderDelegatedResults } from "./completionContext.ts";
import { gatewayWakeCommandId } from "./gatewayWake.ts";

export interface GatewayCompletionRow {
  readonly childThreadId: string;
  readonly creatorThreadId: string;
  readonly initialMessageId: string;
  readonly resultJson: string | null;
  readonly createdAt: string;
}

export interface GatewayCompletionWake {
  readonly operationId: string;
  readonly threadId: string;
  readonly sourceTurnId: string;
  readonly provider: ProviderKind;
  readonly instanceId: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly latestUserMessageAt: string | null;
  /** Children whose initial run finished and was delivered. */
  readonly childThreadIdsJson: string;
  /** JSON array of each child's frozen result_json string (HUB-53). */
  readonly resultsJson: string;
  /** HUB-54: children still open; non-empty only for a partial wake. */
  readonly pendingChildThreadIdsJson: string;
  /** HUB-54: open children waiting on the user for at least five minutes. */
  readonly blockedChildThreadIdsJson: string;
  readonly createdAt: string;
  /** When the wave was registered; later creator events can revoke it. */
  readonly registeredAt: string;
  /** 1 when the creator already holds every finished result of the wave (read or delivered). */
  readonly allConsumed: number;
}

/** Why a wave wake was dropped; each reason completes appendix A.4 "Onda descartada". */
export const WAVE_DISCARD_REASONS = {
  stopped: "this thread was stopped",
  unavailable: "this thread was archived or deleted",
  rolledBack: "the conversation was rolled back",
  handedOff: "the thread was handed to another provider",
  rejected: "the creator thread could not accept a new turn",
} as const;
export type WaveDiscardReason = (typeof WAVE_DISCARD_REASONS)[keyof typeof WAVE_DISCARD_REASONS];

/** The wake's durable command id (gatewayWake.ts); its receipt proves whether a resume was admitted. */
export { gatewayWakeCommandId };
/** HUB-54: the single partial wake of a wave held by a blocked or overdue child. */
export const gatewayPartialWakeCommandId = (operationId: string) =>
  `${gatewayWakeCommandId(operationId)}:partial`;
const partialWakeMarkerKey = (operationId: string) => `wave:${operationId}:partial-wake`;
/** The (possibly shortened) result JSON inside one `renderDelegatedResults` block. */
const resultJsonOfBlock = (block: string) => block.slice(block.indexOf("\n", 2) + 1, -1);

/** Durable outbox and provider-send assignments, sharing the command ledger's transaction. */
export const makeCompletionRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const notices = yield* makeNoticeRepository;
  const isOutputSettled = (childThreadId: string) =>
    sql<{ count: number }>`
    SELECT count(*) AS count FROM provider_runtime_events
    WHERE thread_id = ${childThreadId} AND sequence > COALESCE((
      SELECT last_acked_sequence FROM provider_runtime_event_consumers
      WHERE consumer_name = ${PROVIDER_RUNTIME_INGESTION_CONSUMER}), 0)
  `.pipe(Effect.map((rows) => rows[0]?.count === 0));
  const hasCompletedRun = (childThreadId: string, turnId: string) =>
    sql<{ count: number }>`
      SELECT count(*) AS count FROM provider_runtime_events AS terminal
      WHERE terminal.thread_id = ${childThreadId} AND terminal.event_type = 'turn.completed'
        AND json_extract(terminal.event_json, '$.payload.state') = 'completed'
        AND (terminal.turn_id = ${turnId} OR (terminal.turn_id IS NULL AND EXISTS (
          SELECT 1 FROM provider_runtime_events AS start
          WHERE start.thread_id = terminal.thread_id AND start.turn_id = ${turnId}
            AND start.event_type = 'turn.started' AND start.sequence < terminal.sequence
            AND NOT EXISTS (SELECT 1 FROM provider_runtime_events AS later
              WHERE later.thread_id = start.thread_id AND later.event_type = 'turn.started'
                AND later.turn_id <> ${turnId} AND later.sequence > start.sequence
                AND later.sequence < terminal.sequence)
        )))
    `.pipe(Effect.map((rows) => (rows[0]?.count ?? 0) > 0));
  const hasGoalHistory = (childThreadId: string, completedAt: string) =>
    sql<{ count: number }>`
    SELECT count(*) AS count FROM orchestration_events
    WHERE stream_id = ${childThreadId} AND event_type = 'thread.meta-updated' AND occurred_at <= ${completedAt}
      AND length(trim(COALESCE(json_extract(payload_json, '$.goal'), ''))) > 0
  `.pipe(Effect.map((rows) => (rows[0]?.count ?? 0) > 0));
  /**
   * The session ending before the initial run's provider turn started, or null. A
   * provider session can close during startup and be recovered for the same request
   * (resumed or started fresh), so an end only counts once nothing restarted the
   * session for this request and it happened at or before `settledBefore`.
   */
  const initialFailure = (childThreadId: string, messageId: string, settledBefore: string) =>
    sql<{ status: string; error: string | null; completedAt: string }>`
    SELECT json_extract(terminal.payload_json, '$.session.status') AS status,
      json_extract(terminal.payload_json, '$.session.lastError') AS error, terminal.occurred_at AS "completedAt"
    FROM orchestration_events AS initial
    JOIN orchestration_events AS terminal ON terminal.stream_id = initial.stream_id
      AND terminal.sequence > initial.sequence AND terminal.event_type = 'thread.session-set'
    WHERE initial.stream_id = ${childThreadId} AND initial.event_type = 'thread.turn-start-requested'
      AND json_extract(initial.payload_json, '$.messageId') = ${messageId}
      AND json_extract(terminal.payload_json, '$.session.status') IN ('error', 'stopped', 'interrupted')
      AND terminal.occurred_at <= ${settledBefore}
      AND NOT EXISTS (SELECT 1 FROM orchestration_events AS later
        WHERE later.stream_id = initial.stream_id AND later.sequence > initial.sequence
          AND later.sequence < terminal.sequence AND later.event_type = 'thread.turn-start-requested')
      AND NOT EXISTS (SELECT 1 FROM orchestration_events AS revived
        WHERE revived.stream_id = initial.stream_id AND revived.sequence > terminal.sequence
          AND revived.event_type = 'thread.session-set'
          AND json_extract(revived.payload_json, '$.session.status') IN ('starting', 'ready', 'running')
          AND NOT EXISTS (SELECT 1 FROM orchestration_events AS next
            WHERE next.stream_id = initial.stream_id AND next.sequence > initial.sequence
              AND next.sequence < revived.sequence AND next.event_type = 'thread.turn-start-requested'))
    ORDER BY terminal.sequence LIMIT 1
  `.pipe(Effect.map((rows) => rows[0] ?? null));
  const pending = () =>
    sql<GatewayCompletionRow>`
    SELECT child_thread_id AS "childThreadId", creator_thread_id AS "creatorThreadId",
      initial_message_id AS "initialMessageId", result_json AS "resultJson", created_at AS "createdAt"
    FROM agent_gateway_completions WHERE delivery_state = 'pending'
    ORDER BY created_at, child_thread_id`.pipe(Effect.map((rows) => rows));
  const saveResult = (childThreadId: string, resultJson: string) =>
    sql`
    UPDATE agent_gateway_completions SET result_json = ${resultJson}
    WHERE child_thread_id = ${childThreadId} AND result_json IS NULL`.pipe(Effect.asVoid);
  const delivered = (childThreadId: string, available: boolean) =>
    sql`
    UPDATE agent_gateway_completions SET delivery_state = ${available ? "delivered" : "unavailable"}
    WHERE child_thread_id = ${childThreadId}`.pipe(Effect.asVoid);

  // Only waves whose initial runs all have durable receipts can resume the creator.
  // HUB-54: a wave held by one child also wakes once with partial results when an open
  // child has waited on the user for five minutes, or the wave passed its D4 deadline
  // with at least one result to read. The wave stays armed for the full wake.
  const pendingWakes = () =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const deadlineCutoff = new Date(nowMs - WAIT_DEFAULT_DEADLINE_MINUTES * 60_000).toISOString();
      const blockedCutoff = new Date(nowMs - BLOCKED_TARGET_WAKE_AFTER_MS).toISOString();
      return yield* sql<GatewayCompletionWake>`
      SELECT wave.operation_id AS "operationId", wave.caller_thread_id AS "threadId",
        wave.caller_turn_id AS "sourceTurnId",
        json_extract(wave.resume_context_json, '$.provider') AS provider,
        json_extract(wave.resume_context_json, '$.instanceId') AS "instanceId",
        json_extract(wave.resume_context_json, '$.runtimeMode') AS "runtimeMode",
        json_extract(wave.resume_context_json, '$.latestUserMessageAt') AS "latestUserMessageAt",
        json_group_array(wave.child_thread_id) FILTER (WHERE wave.finished = 1)
          AS "childThreadIdsJson",
        json_group_array(wave.result_json) FILTER (WHERE wave.finished = 1) AS "resultsJson",
        json_group_array(wave.child_thread_id) FILTER (WHERE wave.finished = 0)
          AS "pendingChildThreadIdsJson",
        json_group_array(wave.child_thread_id) FILTER (WHERE wave.finished = 0 AND wave.blocked = 1)
          AS "blockedChildThreadIdsJson",
        COALESCE(MAX(wave.completed_at) FILTER (WHERE wave.finished = 1), wave.updated_at)
          AS "createdAt",
        wave.created_at AS "registeredAt",
        COALESCE(MIN(wave.context_consumed) FILTER (WHERE wave.finished = 1), 0) AS "allConsumed"
      FROM (
        SELECT op.operation_id, op.caller_thread_id, op.caller_turn_id, op.resume_context_json,
          op.requested_count, op.created_at, op.updated_at, completion.child_thread_id,
          completion.result_json, completion.context_consumed,
          json_extract(completion.result_json, '$.completedAt') AS completed_at,
          CASE WHEN completion.delivery_state <> 'pending' AND completion.result_json IS NOT NULL
            THEN 1 ELSE 0 END AS finished,
          CASE WHEN EXISTS (
            SELECT 1 FROM projection_pending_interactions AS interaction
            JOIN projection_threads AS thread ON thread.thread_id = interaction.thread_id
            WHERE interaction.thread_id = completion.child_thread_id
              AND interaction.status = 'pending' AND interaction.created_at <= ${blockedCutoff}
              AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
          ) THEN 1 ELSE 0 END AS blocked
        FROM agent_gateway_operations AS op
        JOIN json_each(op.plan_json) AS entry
        JOIN agent_gateway_completions AS completion
          ON completion.child_thread_id = json_extract(entry.value, '$.ids.threadId')
        WHERE op.status = 'completed' AND op.resume_context_json IS NOT NULL
      ) AS wave
      GROUP BY wave.operation_id
      HAVING SUM(wave.finished) = wave.requested_count
        OR (NOT EXISTS (SELECT 1 FROM agent_gateway_notices
              WHERE dedupe_key = 'wave:' || wave.operation_id || ':partial-wake')
          AND (SUM(wave.blocked * (1 - wave.finished)) > 0
            OR (SUM(wave.finished) > 0 AND wave.created_at <= ${deadlineCutoff})))
      ORDER BY wave.created_at, wave.operation_id
    `;
    }).pipe(Effect.map((rows) => rows));
  const finishWake = (operationId: string) =>
    sql`UPDATE agent_gateway_operations SET resume_context_json = NULL
      WHERE operation_id = ${operationId}`.pipe(Effect.asVoid);
  // Only explicit user intent ends a wave (D1): a later user message or turn just delays it.
  const wakeRevocation = (wake: GatewayCompletionWake) =>
    sql<{ eventType: string }>`
    SELECT event_type AS "eventType" FROM orchestration_events
    WHERE stream_id = ${wake.threadId} AND occurred_at >= ${wake.registeredAt}
      AND (
        event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested',
          'thread.archived', 'thread.deleted', 'thread.conversation-rollback-requested',
          'thread.conversation-rolled-back', 'thread.message-edit-resend-requested',
          'thread.provider-handoff-requested', 'thread.revert-requested')
        OR (event_type = 'thread.activity-appended'
          AND json_extract(payload_json, '$.activity.kind') = 'checkpoint.revert.started')
      )
    ORDER BY sequence LIMIT 1`.pipe(
      Effect.map((rows): WaveDiscardReason | null => {
        const eventType = rows[0]?.eventType;
        if (eventType === undefined) return null;
        if (eventType === "thread.turn-interrupt-requested") return WAVE_DISCARD_REASONS.stopped;
        if (eventType === "thread.session-stop-requested") return WAVE_DISCARD_REASONS.stopped;
        if (eventType === "thread.archived" || eventType === "thread.deleted")
          return WAVE_DISCARD_REASONS.unavailable;
        if (eventType === "thread.provider-handoff-requested")
          return WAVE_DISCARD_REASONS.handedOff;
        return WAVE_DISCARD_REASONS.rolledBack;
      }),
    );
  const wakeReceiptStatus = (operationId: string, partial = false) =>
    sql<{ status: string }>`SELECT status FROM orchestration_command_receipts
      WHERE command_id = ${
        partial ? gatewayPartialWakeCommandId(operationId) : gatewayWakeCommandId(operationId)
      }`.pipe(Effect.map((rows) => rows[0]?.status ?? null));
  // The final notice and the end of the wake commit together, so the notice is written once.
  const discardWake = (wake: GatewayCompletionWake, reason: WaveDiscardReason) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* notices.insert({
          scope: "wave",
          scopeId: wake.operationId,
          threadId: wake.threadId,
          kind: "wave.discarded",
          dedupeKey: `wave:${wake.operationId}:discarded`,
          payload: { operationId: wake.operationId, reason },
        });
        yield* finishWake(wake.operationId);
      }),
    );
  // The durable marker that ends the single partial wake; the wave itself stays armed.
  const finishPartialWake = (wake: GatewayCompletionWake) =>
    notices
      .insert({
        scope: "wave",
        scopeId: wake.operationId,
        threadId: wake.threadId,
        kind: WAVE_PARTIAL_WAKE_MARKER,
        dedupeKey: partialWakeMarkerKey(wake.operationId),
        payload: { operationId: wake.operationId },
        consumedTurnId: gatewayPartialWakeCommandId(wake.operationId),
      })
      .pipe(Effect.asVoid);

  // The creator took a newer turn while the wave ran. Freeze the turn the wake now
  // follows, and its timestamp, so a replay dispatches the identical command.
  const repinWake = (
    operationId: string,
    pin: {
      readonly sourceTurnId: string;
      readonly latestUserMessageAt: string | null;
      readonly createdAt: string;
    },
  ) =>
    sql`UPDATE agent_gateway_operations
      SET resume_context_json = json_set(resume_context_json,
        '$.sourceTurnId', ${pin.sourceTurnId},
        '$.latestUserMessageAt', ${pin.latestUserMessageAt},
        '$.createdAt', ${pin.createdAt})
      WHERE operation_id = ${operationId} AND resume_context_json IS NOT NULL`.pipe(Effect.asVoid);

  // A creator that read a child's terminal result itself already holds it: delivering it
  // again as context, or resuming for it, would repeat the same work. A thread read counts
  // only once the result is stored, so reading a child that is still running changes nothing.
  const markReadByCreator = (
    creatorThreadId: string,
    childThreadIds: ReadonlyArray<string>,
    requireStoredResult: boolean,
  ) =>
    sql`UPDATE agent_gateway_completions SET context_consumed = 1
      WHERE creator_thread_id = ${creatorThreadId}
        AND context_consumed = 0 AND context_event_sequence IS NULL
        AND child_thread_id IN (SELECT value FROM json_each(${JSON.stringify(childThreadIds)}))
        AND (${requireStoredResult ? 1 : 0} = 0 OR result_json IS NOT NULL)`.pipe(Effect.asVoid);

  const claimContext = (creatorThreadId: string, eventSequence: number, maxChars: number) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<GatewayCompletionRow>`
        SELECT child_thread_id AS "childThreadId", creator_thread_id AS "creatorThreadId",
          initial_message_id AS "initialMessageId", result_json AS "resultJson", created_at AS "createdAt"
        FROM agent_gateway_completions
        WHERE creator_thread_id = ${creatorThreadId} AND result_json IS NOT NULL
          AND (delivery_state = 'delivered' OR (delivery_state = 'pending' AND EXISTS (
            SELECT 1 FROM projection_thread_activities AS activity
            WHERE activity.activity_id = 'gateway-completion:' || child_thread_id
              AND activity.thread_id = ${creatorThreadId} AND activity.kind = 'synara.task.completed'
          )))
          AND context_consumed = 0
          AND (context_event_sequence = ${eventSequence} OR (context_event_sequence IS NULL
            AND NOT EXISTS (SELECT 1 FROM agent_gateway_completions AS assigned
              WHERE assigned.context_event_sequence = ${eventSequence})))
        ORDER BY created_at, child_thread_id`;
        // Results beyond one send's capacity wait for the next one.
        const taken = rows.slice(0, delegatedResultCapacity(maxChars));
        const blocks = renderDelegatedResults(
          taken.map((row) => row.resultJson ?? ""),
          maxChars,
        );
        let text = "";
        for (const [index, row] of taken.entries()) {
          // HUB-01: results stay framed as delimited untrusted data; upstream's shortening
          // keeps every result of a large wave inside one send's budget.
          const block = `\n\nDelegated task result:\n${renderThreadResultData(resultJsonOfBlock(blocks[index]!))}\n`;
          if (text.length + block.length > maxChars) break;
          yield* sql`UPDATE agent_gateway_completions SET context_event_sequence = ${eventSequence}
          WHERE child_thread_id = ${row.childThreadId}`;
          text += block;
        }
        return text;
      }),
    );

  // Settle consumption and the existing provider-command receipt atomically.
  // Rejection releases the results; safe retries retain the exact assignment.
  // Uncertain sends remain held behind the existing reconciliation gate.
  const settleContext = <E, R>(
    eventSequence: number,
    accepted: boolean,
    settle: Effect.Effect<boolean, E, R>,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const completed = yield* settle;
        if (completed) {
          yield* notices.settle(eventSequence, accepted);
          yield* sql`UPDATE agent_gateway_completions
          SET context_consumed = ${accepted ? 1 : 0},
              context_event_sequence = ${accepted ? eventSequence : null}
          WHERE context_event_sequence = ${eventSequence}`;
        }
        return completed;
      }),
    );
  return {
    hasCompletedRun,
    isOutputSettled,
    initialFailure,
    hasGoalHistory,
    pending,
    saveResult,
    delivered,
    pendingWakes,
    finishWake,
    finishPartialWake,
    wakeRevocation,
    wakeReceiptStatus,
    discardWake,
    repinWake,
    markReadByCreator,
    claimContext,
    settleContext,
  };
});

export type CompletionRepository = Effect.Success<typeof makeCompletionRepository>;
