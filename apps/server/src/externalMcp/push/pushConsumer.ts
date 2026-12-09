/**
 * External MCP push consumer (BOT-42): reads orchestration events per destination from a
 * durable high-water and enqueues content-free pushes in the same transaction.
 *
 * Per the BOT-31 review the cursor is the destination's row in `orchestration_consumer_state`
 * (`external-mcp-push.v1:<destinationId>`), created and deleted with the destination (BOT-36).
 * One batch is one transaction: read events after the cursor, derive kinds (BOT-38), enqueue
 * them (BOT-39), and advance the cursor with a compare-and-set on the previous value. A crash
 * rolls the whole batch back; a replay re-derives the same dedupe keys, so the outbox stays
 * a no-op for facts it already holds.
 *
 * - Fence: a batch never reads past the `projection.hot` cursor. Derivation reads the thread
 *   projections, so an event the projections have not applied yet waits instead of being
 *   skipped with stale state.
 * - Origin filter (D8, the only value BOT-36 accepts): only threads the destination's
 *   integration created (`external_mcp_tasks`). Other threads advance the cursor silently.
 * - Route (BOT-107): a thread whose creator agent (`external_mcp_tasks.caller_agent_id`) has
 *   a binding for the task's project, and that binding has a destination, goes only to the
 *   binding's destinations. Every other owned thread, legacy ones without a caller agent
 *   included, goes to the integration destinations (no `binding_id`).
 * - A destination in `needs-reconfigure` is consumed too, so its cursor never holds back
 *   event pruning; pausing the send is the sender's job (BOT-43).
 *
 * Scheduling and server wiring belong to BOT-49.
 */
import {
  type OrchestrationEvent,
  type OrchestrationLatestTurn,
  ProjectId,
  TurnId,
} from "@synara/contracts";
import { isPendingInteractionAwaitingResponse } from "@synara/shared/pendingInteractions";
import { Data, Effect, Layer, ServiceMap, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ORCHESTRATION_PROJECTOR_NAMES } from "../../orchestration/Layers/ProjectionPipeline";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore";
import { ExternalMcpError } from "../Services/ExternalMcpService";
import { pushCursorConsumerName } from "./destinations";
import {
  deriveExternalPushKinds,
  EXTERNAL_PUSH_BLOCKING_ACTIVITY_KINDS,
  EXTERNAL_PUSH_EVENT_TYPES,
  type ExternalPushThreadProjection,
} from "./eventKinds";
import { PushOutbox } from "./pushOutbox";

/** Sequence span one transaction covers; bounds the write lock hold time. */
export const PUSH_CONSUMER_BATCH_SIZE = 500;

export type PushConsumeBatchResult =
  /** The destination (and its cursor) is gone; nothing to do. */
  | { readonly outcome: "no-cursor" }
  /** Nothing to read below the fence. */
  | { readonly outcome: "idle"; readonly sequence: number }
  | {
      readonly outcome: "advanced";
      readonly fromSequence: number;
      readonly throughSequence: number;
      readonly enqueued: number;
      /** True when the cursor reached the fence; false means another batch is ready. */
      readonly caughtUp: boolean;
    }
  /** Another runner moved the cursor first; this batch was rolled back. */
  | { readonly outcome: "conflict" };

export interface PushConsumerShape {
  /** Consumes at most one batch for a destination. */
  readonly consumeBatch: (
    destinationId: string,
  ) => Effect.Effect<PushConsumeBatchResult, ExternalMcpError>;
  /** Consumes batches until the destination is caught up; returns the items enqueued. */
  readonly drain: (destinationId: string) => Effect.Effect<number, ExternalMcpError>;
  /** Drains every destination. */
  readonly drainAll: Effect.Effect<number, ExternalMcpError>;
}

export class PushConsumer extends ServiceMap.Service<PushConsumer, PushConsumerShape>()(
  "synara/externalMcp/push/PushConsumer",
) {}

export interface PushConsumerOptions {
  readonly batchSize?: number;
  readonly now?: () => Date;
}

class PushCursorConflict extends Data.TaggedError("PushCursorConflict")<{}> {}

interface ThreadProjectionRow {
  readonly projectId: string;
  readonly turnId: string | null;
  readonly turnState: string | null;
  readonly completedAt: string | null;
  readonly routedBindingId: string | null;
}

// Same mapping as `toProjectedLatestTurn` in ProjectionSnapshotQuery.
const toLatestTurnState = (state: string): OrchestrationLatestTurn["state"] =>
  state === "error" || state === "interrupted" || state === "completed" ? state : "running";

export const makePushConsumer = (options: PushConsumerOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventStore = yield* OrchestrationEventStore;
    const outbox = yield* PushOutbox;
    const batchSize = Math.max(1, Math.floor(options.batchSize ?? PUSH_CONSUMER_BATCH_SIZE));
    const now = options.now ?? (() => new Date());

    const storageError = (cause: unknown) =>
      new ExternalMcpError({
        code: "repository_error",
        message: "Could not consume orchestration events for push.",
        status: 500,
        cause,
      });

    /**
     * Current durable state of an integration-owned thread, or null when out of scope or
     * routed to another destination of the integration.
     */
    const loadProjection = (
      threadId: string,
      destination: { readonly integrationId: string; readonly bindingId: string | null },
    ) =>
      Effect.gen(function* () {
        const integrationId = destination.integrationId;
        const rows = yield* sql<ThreadProjectionRow>`
          SELECT threads.project_id AS "projectId", turns.turn_id AS "turnId",
            turns.state AS "turnState", turns.completed_at AS "completedAt",
            (SELECT bindings.binding_id FROM external_mcp_bot_bindings AS bindings
              WHERE bindings.integration_id = tasks.integration_id
                AND bindings.caller_agent_id = tasks.caller_agent_id
                AND bindings.project_id = tasks.project_id
                AND EXISTS (SELECT 1 FROM external_mcp_push_destinations AS routed
                  WHERE routed.integration_id = tasks.integration_id
                    AND routed.binding_id = bindings.binding_id)) AS "routedBindingId"
          FROM projection_threads AS threads
          INNER JOIN external_mcp_tasks AS tasks
            ON tasks.thread_id = threads.thread_id AND tasks.integration_id = ${integrationId}
          LEFT JOIN projection_turns AS turns
            ON turns.thread_id = threads.thread_id AND turns.turn_id = threads.latest_turn_id
          WHERE threads.thread_id = ${threadId} AND threads.deleted_at IS NULL`;
        const row = rows[0];
        if (!row || row.routedBindingId !== destination.bindingId) return null;
        const interactions = yield* sql<{ readonly requestId: string; readonly status: string }>`
          SELECT request_id AS "requestId", status
          FROM projection_pending_interactions
          WHERE thread_id = ${threadId}`;
        return {
          projectId: ProjectId.makeUnsafe(row.projectId),
          latestTurn:
            row.turnId === null || row.turnState === null
              ? null
              : {
                  turnId: TurnId.makeUnsafe(row.turnId),
                  state: toLatestTurnState(row.turnState),
                  completedAt: row.completedAt,
                },
          awaitingRequestIds: new Set(
            interactions
              .filter((interaction) =>
                isPendingInteractionAwaitingResponse(
                  interaction.status as Parameters<typeof isPendingInteractionAwaitingResponse>[0],
                ),
              )
              .map((interaction) => interaction.requestId),
          ),
        };
      });

    const consumeBatch: PushConsumerShape["consumeBatch"] = (destinationId) => {
      const consumerName = pushCursorConsumerName(destinationId);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            const cursors = yield* sql<{
              readonly fromSequence: number;
              readonly integrationId: string | null;
              readonly bindingId: string | null;
              readonly fence: number;
            }>`
              SELECT cursor.last_acked_sequence AS "fromSequence",
                destinations.integration_id AS "integrationId",
                destinations.binding_id AS "bindingId",
                MIN(
                  COALESCE((SELECT last_applied_sequence FROM projection_state
                    WHERE projector = ${ORCHESTRATION_PROJECTOR_NAMES.hot}), 0),
                  COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0)
                ) AS fence
              FROM orchestration_consumer_state AS cursor
              LEFT JOIN external_mcp_push_destinations AS destinations
                ON destinations.destination_id = ${destinationId}
              WHERE cursor.consumer_name = ${consumerName}`;
            const cursor = cursors[0];
            if (!cursor || cursor.integrationId === null) return { outcome: "no-cursor" } as const;
            const destination = {
              integrationId: cursor.integrationId,
              bindingId: cursor.bindingId,
            };

            const fromSequence = cursor.fromSequence;
            const throughSequence = Math.min(cursor.fence, fromSequence + batchSize);
            if (throughSequence <= fromSequence) {
              return { outcome: "idle", sequence: fromSequence } as const;
            }

            const events = yield* Stream.runCollect(
              eventStore.readFromSequence(fromSequence, batchSize, throughSequence, {
                eventTypes: EXTERNAL_PUSH_EVENT_TYPES,
                activityKinds: EXTERNAL_PUSH_BLOCKING_ACTIVITY_KINDS,
              }),
            );

            // Projections are current state, so one read per thread serves the whole batch.
            const projections = new Map<string, ExternalPushThreadProjection | null>();
            let enqueued = 0;
            for (const event of events as Iterable<OrchestrationEvent>) {
              if (
                event.type !== "thread.session-set" &&
                event.type !== "thread.activity-appended"
              ) {
                continue;
              }
              const threadId = event.payload.threadId;
              let projection = projections.get(threadId);
              if (projection === undefined) {
                projection = yield* loadProjection(threadId, destination);
                projections.set(threadId, projection);
              }
              if (projection === null) continue;
              for (const derived of deriveExternalPushKinds(event, projection)) {
                const result = yield* outbox.enqueue({
                  destinationId,
                  dedupeKey: derived.dedupeKey,
                  envelope: derived.envelope,
                });
                if (result.outcome === "enqueued") enqueued += 1;
              }
            }

            const advanced = yield* sql<{ readonly consumerName: string }>`
              UPDATE orchestration_consumer_state
              SET last_acked_sequence = ${throughSequence}, updated_at = ${now().toISOString()}
              WHERE consumer_name = ${consumerName} AND last_acked_sequence = ${fromSequence}
              RETURNING consumer_name AS "consumerName"`;
            if (advanced.length === 0) return yield* new PushCursorConflict();

            return {
              outcome: "advanced",
              fromSequence,
              throughSequence,
              enqueued,
              caughtUp: throughSequence >= cursor.fence,
            } as const;
          }),
        )
        .pipe(
          Effect.catchTag("PushCursorConflict", () =>
            Effect.succeed({ outcome: "conflict" } as const),
          ),
          Effect.mapError((cause) =>
            cause instanceof ExternalMcpError ? cause : storageError(cause),
          ),
        );
    };

    const drain: PushConsumerShape["drain"] = (destinationId) =>
      Effect.gen(function* () {
        let total = 0;
        while (true) {
          const result = yield* consumeBatch(destinationId);
          if (result.outcome !== "advanced") return total;
          total += result.enqueued;
          if (result.caughtUp) return total;
        }
      });

    const drainAll: PushConsumerShape["drainAll"] = Effect.gen(function* () {
      const destinations = yield* sql<{ readonly destinationId: string }>`
        SELECT destination_id AS "destinationId" FROM external_mcp_push_destinations
        ORDER BY destination_id`.pipe(Effect.mapError(storageError));
      let total = 0;
      for (const { destinationId } of destinations) total += yield* drain(destinationId);
      return total;
    });

    return { consumeBatch, drain, drainAll } satisfies PushConsumerShape;
  });

export const PushConsumerLive = Layer.effect(PushConsumer, makePushConsumer());
