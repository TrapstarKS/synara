import { makeCompletionRepository } from "../completionRepository.ts";
import { makeNoticeRepository } from "../noticeRepository.ts";
import { SYNARA_GATEWAY_MAX_THREADS_PER_TURN } from "@synara/contracts";
import { Effect, Layer } from "effect";
import { withCommitNotifications } from "../../persistence/commitNotifications.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  AgentGatewayOperationRepository,
  type AgentGatewayOperationRecord,
  type AgentGatewayOperationRepositoryShape,
  type OrchestraReservationLimits,
  type ReserveAgentGatewayOperationInput,
  type ReserveAgentGatewayOperationResult,
} from "../Services/AgentGatewayOperationRepository.ts";
import { recordCreatedWorktreeInPlan } from "../operationPlan.ts";

interface OperationRow {
  readonly operationId: string;
  readonly callerThreadId: string;
  readonly callerTurnId: string;
  readonly operationKind: "create_threads";
  readonly requestId: string;
  readonly fingerprint: string;
  readonly requestedCount: number;
  readonly planJson: string;
  readonly status: AgentGatewayOperationRecord["status"];
  readonly resultJson: string | null;
  readonly errorJson: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const mapSqlError = (operation: string) => (cause: unknown) =>
  new Error(`Agent gateway operation repository failed during ${operation}.`, { cause });

export const makeAgentGatewayOperationRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const completions = yield* makeCompletionRepository;
  const notices = yield* makeNoticeRepository;

  const readByScope = (input: {
    readonly callerThreadId: string;
    readonly callerTurnId: string;
    readonly operationKind: "create_threads";
    readonly requestId?: string;
  }) =>
    sql<OperationRow>`
      SELECT
        operation_id AS "operationId",
        caller_thread_id AS "callerThreadId",
        caller_turn_id AS "callerTurnId",
        operation_kind AS "operationKind",
        request_id AS "requestId",
        fingerprint,
        requested_count AS "requestedCount",
        plan_json AS "planJson",
        status,
        result_json AS "resultJson",
        error_json AS "errorJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM agent_gateway_operations
      WHERE caller_thread_id = ${input.callerThreadId}
        AND caller_turn_id = ${input.callerTurnId}
        AND operation_kind = ${input.operationKind}
        ${input.requestId === undefined ? sql`` : sql`AND request_id = ${input.requestId}`}
      ORDER BY created_at ASC, operation_id ASC
      LIMIT 1
    `;

  // Orchestra workers are the plan entries an orchestra-delegation operation
  // marks with orchestraRole "worker". A worker stays active until its
  // projected thread is deleted or its latest turn ends with no live session;
  // an unprojected child of a live operation counts as active, so projection
  // lag never frees a slot early. Projected workers whose operation row was
  // already pruned still count.
  const countActiveWorkers = (callerThreadId: string, operationKind: "create_threads") =>
    Effect.gen(function* () {
      const [active] = yield* sql<{ readonly activeCount: number }>`
        WITH worker_threads AS (
          SELECT json_extract(entry.value, '$.ids.threadId') AS thread_id
          FROM agent_gateway_operations AS operation, json_each(operation.plan_json) AS entry
          WHERE operation.caller_thread_id = ${callerThreadId}
            AND operation.operation_kind = ${operationKind}
            AND operation.status <> 'failed'
            AND json_extract(entry.value, '$.orchestraRole') = 'worker'
          UNION
          SELECT thread_id
          FROM projection_threads
          WHERE source_thread_id = ${callerThreadId}
            AND orchestra_role = 'worker'
        )
        SELECT COUNT(*) AS "activeCount"
        FROM worker_threads AS worker
        LEFT JOIN projection_threads AS thread ON thread.thread_id = worker.thread_id
        WHERE thread.thread_id IS NULL
          OR (
            thread.deleted_at IS NULL
            AND (
              EXISTS (
                SELECT 1 FROM projection_thread_sessions AS session
                WHERE session.thread_id = thread.thread_id
                  AND session.status IN ('starting', 'running')
              )
              OR NOT EXISTS (
                SELECT 1 FROM projection_turns AS turn
                WHERE turn.thread_id = thread.thread_id
                  AND turn.turn_id = thread.latest_turn_id
                  AND turn.state IN ('completed', 'interrupted', 'error')
              )
            )
          )
      `;
      return active?.activeCount ?? 0;
    });

  const checkOrchestraLimits = (
    input: ReserveAgentGatewayOperationInput,
    limits: OrchestraReservationLimits,
  ) =>
    Effect.gen(function* () {
      const activeCount = yield* countActiveWorkers(input.callerThreadId, input.operationKind);
      const [delegated] = yield* sql<{ readonly delegatedCount: number }>`
        SELECT COUNT(*) AS "delegatedCount"
        FROM agent_gateway_operations AS operation, json_each(operation.plan_json) AS entry
        WHERE operation.caller_thread_id = ${input.callerThreadId}
          AND operation.operation_kind = ${input.operationKind}
          AND operation.status <> 'failed'
          AND json_extract(entry.value, '$.orchestraRole') = 'worker'
          AND operation.created_at >= COALESCE(
            (
              SELECT MAX(message.created_at)
              FROM projection_thread_messages AS message
              WHERE message.thread_id = ${input.callerThreadId}
                AND message.role = 'user'
                AND COALESCE(message.dispatch_origin, 'user') <> 'agent'
            ),
            ''
          )
      `;
      const delegatedCount = delegated?.delegatedCount ?? 0;
      const reason =
        activeCount + input.requestedCount > limits.maxActiveWorkers
          ? "active_workers"
          : delegatedCount + input.requestedCount > limits.maxDelegationsPerUserTurn
            ? "user_turn_delegations"
            : null;
      if (reason === null) return null;
      return {
        kind: "orchestra_limit",
        reason,
        activeCount,
        delegatedCount,
        maxActiveWorkers: limits.maxActiveWorkers,
        maxDelegationsPerUserTurn: limits.maxDelegationsPerUserTurn,
      } satisfies ReserveAgentGatewayOperationResult;
    });

  const reserve: AgentGatewayOperationRepositoryShape["reserve"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* readByScope(
            input.allowAdditionalPlans
              ? input
              : {
                  callerThreadId: input.callerThreadId,
                  callerTurnId: input.callerTurnId,
                  operationKind: input.operationKind,
                },
          );
          if (existing) {
            const kind =
              existing.requestId !== input.requestId
                ? "creation_plan_locked"
                : existing.fingerprint !== input.fingerprint
                  ? "idempotency_conflict"
                  : "replay";
            return { kind, operation: existing } satisfies ReserveAgentGatewayOperationResult;
          }
          if (input.allowAdditionalPlans) {
            // Check the aggregate budget inside the same transaction as reservation.
            const [total] = yield* sql<{ readonly usedCount: number }>`
              SELECT COALESCE(SUM(requested_count), 0) AS "usedCount"
              FROM agent_gateway_operations
              WHERE caller_thread_id = ${input.callerThreadId}
                AND caller_turn_id = ${input.callerTurnId}
                AND operation_kind = ${input.operationKind}
            `;
            const usedCount = total?.usedCount ?? 0;
            if (usedCount + input.requestedCount > SYNARA_GATEWAY_MAX_THREADS_PER_TURN) {
              return {
                kind: "turn_creation_limit",
                usedCount,
                limit: SYNARA_GATEWAY_MAX_THREADS_PER_TURN,
              } satisfies ReserveAgentGatewayOperationResult;
            }
          }
          if (input.orchestraLimits) {
            const limited = yield* checkOrchestraLimits(input, input.orchestraLimits);
            if (limited) return limited;
          }
          yield* sql`
            INSERT INTO agent_gateway_operations (
              operation_id,
              caller_thread_id,
              caller_turn_id,
              operation_kind,
              request_id,
              fingerprint,
              requested_count,
              plan_json,
              status,
              result_json,
              error_json,
              resume_context_json,
              created_at,
              updated_at
            ) VALUES (
              ${input.operationId},
              ${input.callerThreadId},
              ${input.callerTurnId},
              ${input.operationKind},
              ${input.requestId},
              ${input.fingerprint},
              ${input.requestedCount},
              ${input.planJson},
              'reserved',
              NULL,
              NULL,
              ${input.resumeContextJson ?? null},
              ${input.now},
              ${input.now}
            )
          `;
          const [operation] = yield* readByScope(input);
          if (!operation) {
            return yield* Effect.fail(
              new Error("Reserved gateway operation could not be read back."),
            );
          }
          return { kind: "reserved", operation } satisfies ReserveAgentGatewayOperationResult;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("reserve")));

  const markDispatching: AgentGatewayOperationRepositoryShape["markDispatching"] = (input) =>
    sql<{ readonly operationId: string }>`
      UPDATE agent_gateway_operations
      SET status = 'dispatching', updated_at = ${input.now}
      WHERE operation_id = ${input.operationId} AND status = 'reserved'
      RETURNING operation_id AS "operationId"
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(mapSqlError("markDispatching")),
    );

  const recordWorktreeCreated: AgentGatewayOperationRepositoryShape["recordWorktreeCreated"] = (
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly planJson: string;
            readonly status: AgentGatewayOperationRecord["status"];
          }>`
            SELECT plan_json AS "planJson", status
            FROM agent_gateway_operations
            WHERE operation_id = ${input.operationId}
            LIMIT 1
          `;
          const operation = rows[0];
          if (!operation || operation.status !== "dispatching") return false;
          const planJson = recordCreatedWorktreeInPlan({
            planJson: operation.planJson,
            operationId: input.operationId,
            index: input.index,
            workspaceRoot: input.workspaceRoot,
            path: input.path,
            branch: input.branch,
            token: input.token,
            gitDir: input.gitDir,
            head: input.head,
            ...(input.stateHash ? { stateHash: input.stateHash } : {}),
            recordedAt: input.now,
          });
          const updated = yield* sql<{ readonly operationId: string }>`
            UPDATE agent_gateway_operations
            SET plan_json = ${planJson}, updated_at = ${input.now}
            WHERE operation_id = ${input.operationId}
              AND status = 'dispatching'
              AND plan_json = ${operation.planJson}
            RETURNING operation_id AS "operationId"
          `;
          return updated.length > 0;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("recordWorktreeCreated")));

  const complete: AgentGatewayOperationRepositoryShape["complete"] = (
    input,
    beforeCommit = Effect.void,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* beforeCommit;
          yield* sql`
            UPDATE agent_gateway_operations
            SET status = 'completed', result_json = ${input.resultJson}, error_json = NULL,
                updated_at = ${input.now}
            WHERE operation_id = ${input.operationId}
          `;
          yield* sql`
            INSERT OR IGNORE INTO agent_gateway_completions
              (child_thread_id, creator_thread_id, initial_message_id, created_at)
            SELECT json_extract(entry.value, '$.ids.threadId'), op.caller_thread_id,
              json_extract(entry.value, '$.ids.messageId'), op.created_at
            FROM agent_gateway_operations AS op, json_each(op.plan_json) AS entry
            WHERE op.operation_id = ${input.operationId}
              AND (op.resume_context_json IS NOT NULL
                OR json_extract(entry.value, '$.notifyCreatorOnComplete') = 1)
          `;
          yield* sql`
            DELETE FROM agent_gateway_operations
            WHERE operation_id = ${input.operationId}
              AND caller_purged_at IS NOT NULL
          `;
        }),
      )
      .pipe(withCommitNotifications, Effect.mapError(mapSqlError("complete")));

  const markCompensating: AgentGatewayOperationRepositoryShape["markCompensating"] = (input) =>
    sql`
      UPDATE agent_gateway_operations
      SET status = 'compensating', updated_at = ${input.now}
      WHERE operation_id = ${input.operationId}
        AND status IN ('reserved', 'dispatching', 'compensating')
    `.pipe(Effect.asVoid, Effect.mapError(mapSqlError("markCompensating")));

  const recordCompensationFailure: AgentGatewayOperationRepositoryShape["recordCompensationFailure"] =
    (input) =>
      sql`
        UPDATE agent_gateway_operations
        SET status = 'compensating',
            error_json = CASE
              WHEN caller_purged_at IS NULL THEN ${input.errorJson}
              ELSE '{"code":"cleanup_pending"}'
            END,
            updated_at = ${input.now}
        WHERE operation_id = ${input.operationId}
          AND status IN ('dispatching', 'compensating')
      `.pipe(Effect.asVoid, Effect.mapError(mapSqlError("recordCompensationFailure")));

  const fail: AgentGatewayOperationRepositoryShape["fail"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE agent_gateway_operations
            SET status = 'failed', error_json = ${input.errorJson}, updated_at = ${input.now}
            WHERE operation_id = ${input.operationId}
          `;
          yield* sql`
            DELETE FROM agent_gateway_operations
            WHERE operation_id = ${input.operationId}
              AND caller_purged_at IS NOT NULL
          `;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("fail")));

  const getById: AgentGatewayOperationRepositoryShape["getById"] = (operationId) =>
    sql<OperationRow>`
      SELECT
        operation_id AS "operationId",
        caller_thread_id AS "callerThreadId",
        caller_turn_id AS "callerTurnId",
        operation_kind AS "operationKind",
        request_id AS "requestId",
        fingerprint,
        requested_count AS "requestedCount",
        plan_json AS "planJson",
        status,
        result_json AS "resultJson",
        error_json AS "errorJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM agent_gateway_operations
      WHERE operation_id = ${operationId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(mapSqlError("getById")),
    );

  const getByScope: AgentGatewayOperationRepositoryShape["getByScope"] = (input) =>
    readByScope(input).pipe(
      Effect.map((rows) => rows[0] ?? null),
      Effect.mapError(mapSqlError("getByScope")),
    );

  const listNonTerminal: AgentGatewayOperationRepositoryShape["listNonTerminal"] = () =>
    sql<OperationRow>`
      SELECT
        operation_id AS "operationId",
        caller_thread_id AS "callerThreadId",
        caller_turn_id AS "callerTurnId",
        operation_kind AS "operationKind",
        request_id AS "requestId",
        fingerprint,
        requested_count AS "requestedCount",
        plan_json AS "planJson",
        status,
        result_json AS "resultJson",
        error_json AS "errorJson",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM agent_gateway_operations
      WHERE status IN ('reserved', 'dispatching', 'compensating')
      ORDER BY created_at ASC, operation_id ASC
    `.pipe(Effect.mapError(mapSqlError("listNonTerminal")));

  return {
    completions,
    notices,
    reserve,
    markDispatching,
    recordWorktreeCreated,
    markCompensating,
    recordCompensationFailure,
    complete,
    fail,
    getById,
    getByScope,
    listNonTerminal,
    countActiveOrchestraWorkers: (callerThreadId) =>
      countActiveWorkers(callerThreadId, "create_threads").pipe(
        Effect.mapError(mapSqlError("countActiveOrchestraWorkers")),
      ),
  } satisfies AgentGatewayOperationRepositoryShape;
});

export const AgentGatewayOperationRepositoryLive = Layer.effect(
  AgentGatewayOperationRepository,
  makeAgentGatewayOperationRepository,
);
