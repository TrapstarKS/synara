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
 * - Owner intervention (BOT-108): in a bot-created thread (`caller_agent_id` set), a user
 *   message, Stop or approval/user-input answer the integration did not send raises
 *   `owner-intervened` once per message, stop event or request, on the same route.
 * - Pause (BOT-43): a destination in `needs-reconfigure` is consumed too, so reconfiguring
 *   loses no events (the outbox pending cap still bounds it) and its cursor never holds back
 *   event pruning. Only the send pauses: the sender takes `sendableDestinationIds`, which
 *   lists `active` destinations only.
 * - Stuck alert (BOT-43): `inspectOutboxHealth` flags a destination whose oldest `pending`
 *   item is older than `PUSH_OUTBOX_STUCK_PENDING_MS`, in the `projectAgent/workerHealth`
 *   pattern (threshold constant + pure classifier). The signal carries ids and counts only,
 *   never the destination URL or an envelope.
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
import { type ExternalMcpPushDestinationStatus, pushCursorConsumerName } from "./destinations";
import {
  deriveExternalPushKinds,
  EXTERNAL_PUSH_BLOCKING_ACTIVITY_KINDS,
  EXTERNAL_PUSH_EVENT_TYPES,
  type ExternalPushEvent,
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

/** Oldest `pending` age past which a destination's outbox counts as stuck (BOT-43). */
export const PUSH_OUTBOX_STUCK_PENDING_MS = 15 * 60_000;

/** Content-free health signal for a destination whose outbox stopped draining. */
export interface PushOutboxStuckSignal {
  readonly type: "push.outbox-stuck";
  readonly destinationId: string;
  readonly status: ExternalMcpPushDestinationStatus;
  readonly pendingCount: number;
  readonly oldestPendingAt: string;
  readonly oldestPendingAgeMs: number;
}

/** A paused destination keeps enqueuing; only the sender skips it. */
export function isPushDestinationSendPaused(status: ExternalMcpPushDestinationStatus): boolean {
  return status === "needs-reconfigure";
}

/** Pure stuck check (workerHealth pattern): null while the oldest pending item is fresh. */
export function classifyPushOutboxHealth(input: {
  readonly destinationId: string;
  readonly status: ExternalMcpPushDestinationStatus;
  readonly pendingCount: number;
  readonly oldestPendingAt: string | null;
  readonly nowMs: number;
  readonly stuckAfterMs?: number;
}): PushOutboxStuckSignal | null {
  if (input.pendingCount <= 0 || input.oldestPendingAt === null) return null;
  const oldestMs = Date.parse(input.oldestPendingAt);
  if (!Number.isFinite(oldestMs)) return null;
  const ageMs = input.nowMs - oldestMs;
  if (ageMs <= (input.stuckAfterMs ?? PUSH_OUTBOX_STUCK_PENDING_MS)) return null;
  return {
    type: "push.outbox-stuck",
    destinationId: input.destinationId,
    status: input.status,
    pendingCount: input.pendingCount,
    oldestPendingAt: input.oldestPendingAt,
    oldestPendingAgeMs: ageMs,
  };
}

export interface PushConsumerShape {
  /** Consumes at most one batch for a destination. */
  readonly consumeBatch: (
    destinationId: string,
  ) => Effect.Effect<PushConsumeBatchResult, ExternalMcpError>;
  /** Consumes batches until the destination is caught up; returns the items enqueued. */
  readonly drain: (destinationId: string) => Effect.Effect<number, ExternalMcpError>;
  /** Drains every destination, paused ones included (BOT-43). */
  readonly drainAll: Effect.Effect<number, ExternalMcpError>;
  /** Destinations the sender may deliver to: `active` only; `needs-reconfigure` is paused. */
  readonly sendableDestinationIds: Effect.Effect<ReadonlyArray<string>, ExternalMcpError>;
  /**
   * Stuck-outbox signals, one per destination whose oldest pending item passed the threshold.
   * Each new stuck episode (oldest pending delivery) is logged once per process.
   */
  readonly inspectOutboxHealth: Effect.Effect<
    ReadonlyArray<PushOutboxStuckSignal>,
    ExternalMcpError
  >;
}

export class PushConsumer extends ServiceMap.Service<PushConsumer, PushConsumerShape>()(
  "synara/externalMcp/push/PushConsumer",
) {}

export interface PushConsumerOptions {
  readonly batchSize?: number;
  readonly now?: () => Date;
  readonly stuckAfterMs?: number;
}

class PushCursorConflict extends Data.TaggedError("PushCursorConflict")<{}> {}

interface ThreadProjectionRow {
  readonly projectId: string;
  readonly turnId: string | null;
  readonly turnState: string | null;
  readonly completedAt: string | null;
  readonly routedBindingId: string | null;
  readonly createdByAgent: number;
}

const PUSH_EVENT_TYPES: ReadonlySet<string> = new Set(EXTERNAL_PUSH_EVENT_TYPES);
const isExternalPushEvent = (event: OrchestrationEvent): event is ExternalPushEvent =>
  PUSH_EVENT_TYPES.has(event.type);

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
                    AND routed.binding_id = bindings.binding_id)) AS "routedBindingId",
            tasks.caller_agent_id IS NOT NULL AS "createdByAgent"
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
          createdByAgent: row.createdByAgent === 1,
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
              if (!isExternalPushEvent(event)) continue;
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

    const sendableDestinationIds: PushConsumerShape["sendableDestinationIds"] = sql<{
      readonly destinationId: string;
    }>`
      SELECT destination_id AS "destinationId" FROM external_mcp_push_destinations
      WHERE status = 'active'
      ORDER BY destination_id`.pipe(
      Effect.map((rows) => rows.map((row) => row.destinationId)),
      Effect.mapError(storageError),
    );

    // Last alerted stuck episode per destination, so the health loop logs each one once.
    const alertedEpisodes = new Map<string, string>();

    const inspectOutboxHealth: PushConsumerShape["inspectOutboxHealth"] = Effect.gen(function* () {
      const rows = yield* sql<{
        readonly destinationId: string;
        readonly status: string;
        readonly pendingCount: number;
        readonly oldestPendingAt: string | null;
        readonly oldestDeliveryId: string | null;
      }>`
        SELECT destinations.destination_id AS "destinationId", destinations.status,
          COUNT(outbox.delivery_id) AS "pendingCount",
          MIN(outbox.created_at) AS "oldestPendingAt",
          (SELECT oldest.delivery_id FROM external_mcp_push_outbox AS oldest
            WHERE oldest.destination_id = destinations.destination_id
              AND oldest.state = 'pending'
            ORDER BY oldest.created_at, oldest.rowid LIMIT 1) AS "oldestDeliveryId"
        FROM external_mcp_push_destinations AS destinations
        LEFT JOIN external_mcp_push_outbox AS outbox
          ON outbox.destination_id = destinations.destination_id AND outbox.state = 'pending'
        GROUP BY destinations.destination_id
        ORDER BY destinations.destination_id`.pipe(Effect.mapError(storageError));
      const nowMs = now().getTime();
      const signals: Array<PushOutboxStuckSignal> = [];
      for (const row of rows) {
        const signal = classifyPushOutboxHealth({
          destinationId: row.destinationId,
          status: row.status === "active" ? "active" : "needs-reconfigure",
          pendingCount: row.pendingCount,
          oldestPendingAt: row.oldestPendingAt,
          nowMs,
          ...(options.stuckAfterMs === undefined ? {} : { stuckAfterMs: options.stuckAfterMs }),
        });
        if (signal === null) {
          alertedEpisodes.delete(row.destinationId);
          continue;
        }
        signals.push(signal);
        const episode = row.oldestDeliveryId ?? signal.oldestPendingAt;
        if (alertedEpisodes.get(row.destinationId) === episode) continue;
        alertedEpisodes.set(row.destinationId, episode);
        // Ids and counts only: never the destination URL, secret or envelope.
        yield* Effect.logWarning("external MCP push outbox stuck", {
          destinationId: signal.destinationId,
          status: signal.status,
          pendingCount: signal.pendingCount,
          oldestPendingAgeMs: signal.oldestPendingAgeMs,
        });
      }
      // Forget removed destinations.
      const present = new Set(rows.map((row) => row.destinationId));
      for (const destinationId of alertedEpisodes.keys()) {
        if (!present.has(destinationId)) alertedEpisodes.delete(destinationId);
      }
      return signals;
    });

    return {
      consumeBatch,
      drain,
      drainAll,
      sendableDestinationIds,
      inspectOutboxHealth,
    } satisfies PushConsumerShape;
  });

export const PushConsumerLive = Layer.effect(PushConsumer, makePushConsumer());
