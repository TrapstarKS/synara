import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  EXTERNAL_MCP_PUSH_EVENT_TYPE,
  type OrchestrationEvent,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { pushCursorConsumerName } from "./destinations.ts";
import {
  classifyPushOutboxHealth,
  isPushDestinationSendPaused,
  makePushConsumer,
  PUSH_OUTBOX_STUCK_PENDING_MS,
  type PushConsumerOptions,
} from "./pushConsumer.ts";
import { makePushOutbox, PushOutbox } from "./pushOutbox.ts";

const AT = "2026-12-09T00:00:00.000Z";
const DONE = "2026-12-09T00:01:00.000Z";
const CURSOR = pushCursorConsumerName("d1");

let eventIds = 0;

const sessionSet = (threadId: string) =>
  ({
    type: "thread.session-set",
    eventId: EventId.makeUnsafe(`event-${++eventIds}`),
    aggregateKind: "thread",
    aggregateId: ThreadId.makeUnsafe(threadId),
    occurredAt: DONE,
    commandId: CommandId.makeUnsafe(`command-${eventIds}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: ThreadId.makeUnsafe(threadId),
      session: {
        threadId: ThreadId.makeUnsafe(threadId),
        status: "ready",
        providerName: null,
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: DONE,
      },
    },
  }) as unknown as Omit<OrchestrationEvent, "sequence">;

const approvalRequested = (threadId: string, requestId: string) =>
  ({
    type: "thread.activity-appended",
    eventId: EventId.makeUnsafe(`event-${++eventIds}`),
    aggregateKind: "thread",
    aggregateId: ThreadId.makeUnsafe(threadId),
    occurredAt: AT,
    commandId: CommandId.makeUnsafe(`command-${eventIds}`),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: ThreadId.makeUnsafe(threadId),
      activity: {
        id: EventId.makeUnsafe(`activity-${eventIds}`),
        tone: "approval",
        kind: "approval.requested",
        summary: "Run a command",
        payload: { requestId },
        turnId: TurnId.makeUnsafe("turn-1"),
        createdAt: AT,
      },
    },
  }) as unknown as Omit<OrchestrationEvent, "sequence">;

const userMessage = (threadId: string, messageId: string) =>
  ({
    type: "thread.message-sent",
    eventId: EventId.makeUnsafe(`event-${++eventIds}`),
    aggregateKind: "thread",
    aggregateId: ThreadId.makeUnsafe(threadId),
    occurredAt: AT,
    commandId: CommandId.makeUnsafe(
      messageId.startsWith("external:") ? messageId : `command-${eventIds}`,
    ),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: ThreadId.makeUnsafe(threadId),
      messageId,
      role: "user",
      text: "W25 is Serena's",
      turnId: null,
      streaming: false,
      source: "native",
      createdAt: AT,
      updatedAt: AT,
    },
  }) as unknown as Omit<OrchestrationEvent, "sequence">;

const thread = (threadId: string, owner: string | null, callerAgentId: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json,
        runtime_mode, interaction_mode, env_mode, latest_turn_id, created_at, updated_at,
        deleted_at)
      VALUES (${threadId}, 'p1', 'Title', '{"provider":"codex","model":"gpt-5-codex"}',
        'full-access', 'default', 'local', 'turn-1', ${AT}, ${AT}, NULL)`;
    yield* sql`INSERT INTO projection_turns (thread_id, turn_id, state, requested_at,
        completed_at, checkpoint_files_json)
      VALUES (${threadId}, 'turn-1', 'completed', ${AT}, ${DONE}, '[]')`;
    if (owner !== null) {
      yield* sql`INSERT INTO external_mcp_integrations (integration_id, name, client_kind,
          audience, capabilities_json, created_at, expires_at, rate_limit_per_minute,
          concurrency_limit)
        VALUES (${owner}, 'Bot', 'other', 'synara.external-mcp', '[]', ${AT},
          '2027-12-09T00:00:00.000Z', 60, 1)
        ON CONFLICT (integration_id) DO NOTHING`;
      yield* sql`INSERT INTO external_mcp_operations (operation_id, integration_id, request_id,
          fingerprint, requested_count, plan_json, status, created_at, updated_at)
        VALUES (${`op-${threadId}`}, ${owner}, ${`req-${threadId}`}, 'fingerprint', 1, '[]',
          'completed', ${AT}, ${AT})`;
      yield* sql`INSERT INTO external_mcp_tasks (integration_id, operation_id, request_id,
          thread_id, project_id, status, created_at, updated_at, caller_agent_id)
        VALUES (${owner}, ${`op-${threadId}`}, ${`req-${threadId}`}, ${threadId}, 'p1',
          'created', ${AT}, ${AT}, ${callerAgentId})`;
    }
  });

/** Appends events and moves the hot projection cursor to `hot` (default: the last event). */
const append = (events: ReadonlyArray<Omit<OrchestrationEvent, "sequence">>, hot?: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* OrchestrationEventStore;
    let last = 0;
    for (const event of events) last = (yield* store.append(event)).sequence;
    yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
      VALUES ('projection.hot', ${hot ?? last}, ${AT})
      ON CONFLICT (projector) DO UPDATE SET last_applied_sequence = excluded.last_applied_sequence`;
    return last;
  });

const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
      project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
    VALUES ('d1', 'i1', '["p1"]', 'own-threads', 'active', ${AT}, ${AT}, 'external-mcp-push:d1')`;
  yield* sql`INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence,
      created_at, updated_at)
    VALUES (${CURSOR}, 0, ${AT}, ${AT})`;
  yield* sql`INSERT INTO projection_pending_interactions (interaction_kind, request_id,
      thread_id, turn_id, status, created_at)
    VALUES ('approval', 'r-open', 'own', 'turn-1', 'pending', ${AT}),
      ('approval', 'r-answered', 'own', 'turn-1', 'confirmed', ${AT})`;
  yield* thread("own", "i1");
  yield* thread("other", "i2");
  yield* thread("manual", null);
});

const consumer = (options: PushConsumerOptions = {}) =>
  makePushConsumer({ now: () => new Date(DONE), ...options });

const cursor = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly sequence: number }>`
    SELECT last_acked_sequence AS sequence FROM orchestration_consumer_state
    WHERE consumer_name = ${CURSOR}`;
  return rows[0]?.sequence;
});

const outboxKeys = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly dedupeKey: string; readonly envelopeJson: string }>`
    SELECT dedupe_key AS "dedupeKey", envelope_json AS "envelopeJson"
    FROM external_mcp_push_outbox ORDER BY rowid`;
  return rows;
});

const layer = () => {
  let ids = 0;
  const persistence = OrchestrationEventStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));
  return Layer.effect(
    PushOutbox,
    makePushOutbox({ now: () => new Date(DONE), makeId: () => `del-${++ids}` }),
  ).pipe(Layer.provideMerge(persistence));
};

describe("push consumer", () => {
  it.effect("enqueues from the high-water and advances the cursor in one transaction", () =>
    Effect.gen(function* () {
      yield* setup;
      const last = yield* append([
        sessionSet("own"),
        sessionSet("other"),
        sessionSet("manual"),
        approvalRequested("own", "r-open"),
        approvalRequested("own", "r-answered"),
      ]);
      const push = yield* consumer();
      assert.deepEqual(yield* push.consumeBatch("d1"), {
        outcome: "advanced",
        fromSequence: 0,
        throughSequence: last,
        enqueued: 2,
        caughtUp: true,
      });
      assert.strictEqual(yield* cursor, last);

      const rows = yield* outboxKeys;
      assert.deepEqual(
        rows.map((row) => row.dedupeKey),
        ["own:turn-1:turn-completed", "own:r-open:blocked"],
      );
      assert.deepEqual(JSON.parse(rows[0]!.envelopeJson), {
        type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
        kind: "turn-completed",
        threadId: "own",
        projectId: "p1",
        turnId: "turn-1",
        occurredAt: DONE,
        deliveryId: "del-1",
      });
    }).pipe(Effect.provide(layer())),
  );

  it.effect("resumes from the high-water after a restart and reprocessing does not duplicate", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* append([sessionSet("own")]);
      assert.strictEqual(yield* (yield* consumer()).drain("d1"), 1);

      // A fresh consumer (restart) starts at the stored high-water.
      const restarted = yield* consumer();
      const caughtUpAt = yield* cursor;
      assert.deepEqual(yield* restarted.consumeBatch("d1"), {
        outcome: "idle",
        sequence: caughtUpAt!,
      });

      const next = yield* append([approvalRequested("own", "r-open")]);
      assert.strictEqual(yield* restarted.drain("d1"), 1);
      assert.strictEqual(yield* cursor, next);

      // Rewinding the cursor replays every event; the dedupe keys keep it a no-op.
      yield* sql`UPDATE orchestration_consumer_state SET last_acked_sequence = 0
        WHERE consumer_name = ${CURSOR}`;
      assert.strictEqual(yield* restarted.drain("d1"), 0);
      assert.strictEqual(yield* cursor, next);
      assert.strictEqual((yield* outboxKeys).length, 2);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("waits for the hot projection cursor and splits work into bounded batches", () =>
    Effect.gen(function* () {
      yield* setup;
      const last = yield* append([sessionSet("other"), sessionSet("manual"), sessionSet("own")], 2);
      const push = yield* consumer({ batchSize: 1 });
      assert.deepEqual(yield* push.consumeBatch("d1"), {
        outcome: "advanced",
        fromSequence: 0,
        throughSequence: 1,
        enqueued: 0,
        caughtUp: false,
      });
      assert.strictEqual(yield* push.drain("d1"), 0);
      // Not past the fence: the own-thread event is not projected yet.
      assert.strictEqual(yield* cursor, 2);

      yield* append([], last);
      assert.strictEqual(yield* push.drain("d1"), 1);
      assert.strictEqual(yield* cursor, last);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("routes a bound agent's threads to its binding destination only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      // d2 is the BCB binding's destination; the Radar binding has none and falls back to d1.
      yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
          project_ids_json, origin_filter, status, created_at, updated_at, secret_ref, binding_id)
        VALUES ('d2', 'i1', '["p1"]', 'own-threads', 'active', ${AT}, ${AT},
          'external-mcp-push:d2', 'b-bcb')`;
      yield* sql`INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence,
          created_at, updated_at)
        VALUES (${pushCursorConsumerName("d2")}, 0, ${AT}, ${AT})`;
      for (const [bindingId, agent] of [
        ["b-bcb", "agent-bcb"],
        ["b-radar", "agent-radar"],
      ] as const) {
        yield* sql`INSERT INTO external_mcp_bot_bindings (binding_id, integration_id, caller_org,
            caller_agent_id, agent_label, project_id, capabilities_json, write_grants_json,
            runtime_ceiling, env_ceiling, created_at, updated_at)
          VALUES (${bindingId}, 'i1', 'org-fake', ${agent}, 'Bot', 'p1', '[]', '{}',
            'full-access', 'local', ${AT}, ${AT})`;
      }
      yield* thread("bcb", "i1", "agent-bcb");
      yield* thread("radar", "i1", "agent-radar");
      yield* append([sessionSet("bcb"), sessionSet("radar"), sessionSet("own")]);

      const push = yield* consumer();
      assert.strictEqual(yield* push.drainAll, 3);
      const delivered = yield* sql<{ readonly destinationId: string; readonly dedupeKey: string }>`
        SELECT destination_id AS "destinationId", dedupe_key AS "dedupeKey"
        FROM external_mcp_push_outbox ORDER BY destination_id, dedupe_key`;
      assert.deepEqual(delivered, [
        { destinationId: "d1", dedupeKey: "own:turn-1:turn-completed" },
        { destinationId: "d1", dedupeKey: "radar:turn-1:turn-completed" },
        { destinationId: "d2", dedupeKey: "bcb:turn-1:turn-completed" },
      ]);

      // Without its destination the binding's threads fall back to the integration route.
      yield* sql`DELETE FROM external_mcp_push_destinations WHERE destination_id = 'd2'`;
      yield* sql`UPDATE orchestration_consumer_state SET last_acked_sequence = 0
        WHERE consumer_name = ${CURSOR}`;
      assert.strictEqual(yield* push.drain("d1"), 1);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("pushes an owner message in a bot thread once, to the bot's destination", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
          project_ids_json, origin_filter, status, created_at, updated_at, secret_ref, binding_id)
        VALUES ('d2', 'i1', '["p1"]', 'own-threads', 'active', ${AT}, ${AT},
          'external-mcp-push:d2', 'b-bcb')`;
      yield* sql`INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence,
          created_at, updated_at)
        VALUES (${pushCursorConsumerName("d2")}, 0, ${AT}, ${AT})`;
      yield* sql`INSERT INTO external_mcp_bot_bindings (binding_id, integration_id, caller_org,
          caller_agent_id, agent_label, project_id, capabilities_json, write_grants_json,
          runtime_ceiling, env_ceiling, created_at, updated_at)
        VALUES ('b-bcb', 'i1', 'org-fake', 'agent-bcb', 'Bot', 'p1', '[]', '{}',
          'full-access', 'local', ${AT}, ${AT})`;
      yield* thread("bcb", "i1", "agent-bcb");
      const ownerMessage = userMessage("bcb", "message-owner");
      yield* append([
        userMessage("bcb", "external:op-1:message"),
        ownerMessage,
        // A replayed or re-projected message keeps its id and stays one push.
        { ...ownerMessage, eventId: EventId.makeUnsafe("event-replayed") },
        // Legacy thread without a creator agent: no owner-intervened.
        userMessage("own", "message-legacy"),
      ]);

      const push = yield* consumer();
      assert.strictEqual(yield* push.drainAll, 1);
      const delivered = yield* sql<{
        readonly destinationId: string;
        readonly dedupeKey: string;
        readonly envelopeJson: string;
      }>`
        SELECT destination_id AS "destinationId", dedupe_key AS "dedupeKey",
          envelope_json AS "envelopeJson"
        FROM external_mcp_push_outbox`;
      assert.deepEqual(
        delivered.map(({ destinationId, dedupeKey }) => ({ destinationId, dedupeKey })),
        [{ destinationId: "d2", dedupeKey: "bcb:message-owner:owner-intervened" }],
      );
      assert.deepEqual(JSON.parse(delivered[0]!.envelopeJson), {
        type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
        kind: "owner-intervened",
        threadId: "bcb",
        projectId: "p1",
        occurredAt: AT,
        deliveryId: "del-1",
      });
    }).pipe(Effect.provide(layer())),
  );

  it.effect("skips destinations without a cursor and drains every destination", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* append([sessionSet("own")]);
      const push = yield* consumer();
      assert.deepEqual(yield* push.consumeBatch("gone"), { outcome: "no-cursor" });
      assert.strictEqual(yield* push.drainAll, 1);

      yield* sql`DELETE FROM external_mcp_push_destinations WHERE destination_id = 'd1'`;
      assert.deepEqual(yield* push.consumeBatch("d1"), { outcome: "no-cursor" });
    }).pipe(Effect.provide(layer())),
  );

  it.effect("pause keeps events: needs-reconfigure stops the send but keeps enqueuing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* sql`UPDATE external_mcp_push_destinations SET status = 'needs-reconfigure'
        WHERE destination_id = 'd1'`;
      const last = yield* append([sessionSet("own"), approvalRequested("own", "r-open")]);
      const push = yield* consumer();

      assert.deepEqual(yield* push.sendableDestinationIds, []);
      assert.strictEqual(yield* push.drainAll, 2);
      assert.strictEqual(yield* cursor, last);
      const pending = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM external_mcp_push_outbox
        WHERE destination_id = 'd1' AND state = 'pending'`;
      assert.strictEqual(pending[0]!.count, 2);

      // Reconfigured: the same pending items become sendable, none lost.
      yield* sql`UPDATE external_mcp_push_destinations SET status = 'active'
        WHERE destination_id = 'd1'`;
      assert.deepEqual(yield* push.sendableDestinationIds, ["d1"]);
      assert.strictEqual((yield* outboxKeys).length, 2);
      assert.strictEqual(isPushDestinationSendPaused("needs-reconfigure"), true);
      assert.strictEqual(isPushDestinationSendPaused("active"), false);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("stuck outbox alert fires past the threshold without the URL", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setup;
      yield* sql`UPDATE external_mcp_push_destinations SET status = 'needs-reconfigure'
        WHERE destination_id = 'd1'`;
      yield* append([sessionSet("own")]);
      let nowMs = Date.parse(DONE);
      const push = yield* consumer({ now: () => new Date(nowMs) });
      yield* push.drain("d1");

      assert.deepEqual(yield* push.inspectOutboxHealth, []);
      nowMs += PUSH_OUTBOX_STUCK_PENDING_MS + 1;
      const signals = yield* push.inspectOutboxHealth;
      assert.deepEqual(signals, [
        {
          type: "push.outbox-stuck",
          destinationId: "d1",
          status: "needs-reconfigure",
          pendingCount: 1,
          oldestPendingAt: DONE,
          oldestPendingAgeMs: PUSH_OUTBOX_STUCK_PENDING_MS + 1,
        },
      ]);
      assert.notInclude(JSON.stringify(signals), "http");

      // Draining the item clears the signal.
      yield* sql`UPDATE external_mcp_push_outbox SET state = 'received'`;
      assert.deepEqual(yield* push.inspectOutboxHealth, []);

      assert.strictEqual(
        classifyPushOutboxHealth({
          destinationId: "d1",
          status: "active",
          pendingCount: 0,
          oldestPendingAt: null,
          nowMs,
        }),
        null,
      );
    }).pipe(Effect.provide(layer())),
  );
});
