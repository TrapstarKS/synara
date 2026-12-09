import { assert, describe, it } from "@effect/vitest";
import { CommandId, EventId, type OrchestrationEvent, ThreadId, TurnId } from "@synara/contracts";
import { Effect, Exit, Layer, Scope } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import {
  pushCursorConsumerName,
  pushSigningSecretName,
  pushUrlSecretName,
} from "./destinations.ts";
import { makePushConsumer, PushConsumer } from "./pushConsumer.ts";
import { makePushOutbox, PushOutbox } from "./pushOutbox.ts";
import { makePushSender, PushSender } from "./pushSender.ts";
import { makeExternalMcpPush } from "./pushWiring.ts";

const AT = "2026-12-09T00:00:00.000Z";
const DONE = "2026-12-09T00:01:00.000Z";
const HOOK_URL = "https://bots.example.test/api/hooks/h1";

interface Sent {
  readonly url: string;
  readonly body: string;
}

const encode = (value: string) => new TextEncoder().encode(value);

const turnCompleted = () =>
  ({
    type: "thread.session-set",
    eventId: EventId.makeUnsafe("event-1"),
    aggregateKind: "thread",
    aggregateId: ThreadId.makeUnsafe("own"),
    occurredAt: DONE,
    commandId: CommandId.makeUnsafe("command-1"),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: ThreadId.makeUnsafe("own"),
      session: {
        threadId: ThreadId.makeUnsafe("own"),
        status: "ready",
        providerName: null,
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: DONE,
      },
    },
  }) as unknown as Omit<OrchestrationEvent, "sequence">;

/** An integration-owned thread whose latest turn completed. */
const seedThread = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json,
      runtime_mode, interaction_mode, env_mode, latest_turn_id, created_at, updated_at,
      deleted_at)
    VALUES ('own', 'p1', 'Title', '{"provider":"codex","model":"gpt-5-codex"}',
      'full-access', 'default', 'local', 'turn-1', ${AT}, ${AT}, NULL)`;
  yield* sql`INSERT INTO projection_turns (thread_id, turn_id, state, requested_at,
      completed_at, checkpoint_files_json)
    VALUES ('own', 'turn-1', 'completed', ${AT}, ${DONE}, '[]')`;
  yield* sql`INSERT INTO external_mcp_integrations (integration_id, name, client_kind,
      audience, capabilities_json, created_at, expires_at, rate_limit_per_minute,
      concurrency_limit)
    VALUES ('i1', 'Bot', 'other', 'synara.external-mcp', '[]', ${AT},
      '2027-12-09T00:00:00.000Z', 60, 1)`;
  yield* sql`INSERT INTO external_mcp_operations (operation_id, integration_id, request_id,
      fingerprint, requested_count, plan_json, status, created_at, updated_at)
    VALUES ('op-own', 'i1', 'req-own', 'fingerprint', 1, '[]', 'completed', ${AT}, ${AT})`;
  yield* sql`INSERT INTO external_mcp_tasks (integration_id, operation_id, request_id,
      thread_id, project_id, status, created_at, updated_at)
    VALUES ('i1', 'op-own', 'req-own', 'own', 'p1', 'created', ${AT}, ${AT})`;
});

const seedDestination = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
      project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
    VALUES ('d1', 'i1', '["p1"]', 'own-threads', 'active', ${AT}, ${AT}, 'external-mcp-push:d1')`;
  yield* sql`INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence,
      created_at, updated_at)
    VALUES (${pushCursorConsumerName("d1")}, 0, ${AT}, ${AT})`;
});

/** Appends the turn-completed event and lets the hot projection catch up to it. */
const appendTurnCompleted = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* OrchestrationEventStore;
  const { sequence } = yield* store.append(turnCompleted());
  yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
    VALUES ('projection.hot', ${sequence}, ${AT})
    ON CONFLICT (projector) DO UPDATE SET last_applied_sequence = excluded.last_applied_sequence`;
});

const outboxRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly deliveryId: string; readonly state: string }>`
    SELECT delivery_id AS "deliveryId", state FROM external_mcp_push_outbox ORDER BY rowid`;
});

const cursorSequence = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly sequence: number }>`
    SELECT last_acked_sequence AS sequence FROM orchestration_consumer_state
    WHERE consumer_name = ${pushCursorConsumerName("d1")}`;
  return rows[0]?.sequence;
});

/**
 * Builds the wiring in `scope` with a fake fetch (no network). The loop interval is far beyond
 * the test, so only explicit `tick`s run.
 */
const makeWiring = (
  scope: Scope.Scope,
  config: { readonly host?: string; readonly publicUrl?: URL },
  sent: Array<Sent>,
) =>
  Effect.gen(function* () {
    const outbox = yield* makePushOutbox();
    const consumer = yield* makePushConsumer().pipe(Effect.provideService(PushOutbox, outbox));
    const secrets = new Map([
      [pushUrlSecretName("d1"), encode(HOOK_URL)],
      [pushSigningSecretName("d1"), encode("test-signing-secret-0000")],
    ]);
    const sender = yield* makePushSender({
      secretStore: { get: (name) => Effect.succeed(secrets.get(name) ?? null) },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        sent.push({
          url: String(input),
          body: String(init?.body ? Buffer.from(init.body as Uint8Array) : ""),
        });
        return new Response(null, { status: 202 });
      }) as typeof globalThis.fetch,
    });
    return yield* makeExternalMcpPush({ tickIntervalMs: 60 * 60 * 1000 }).pipe(
      Effect.provideService(ServerConfig, {
        host: config.host ?? "127.0.0.1",
        publicUrl: config.publicUrl,
      } as never),
      Effect.provideService(PushOutbox, outbox),
      Effect.provideService(PushConsumer, consumer),
      Effect.provideService(PushSender, sender),
      Effect.provideService(Scope.Scope, scope),
    );
  });

const layer = OrchestrationEventStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));

describe("external MCP push wiring", () => {
  it.effect("publicUrl não enfileira", () =>
    Effect.gen(function* () {
      yield* seedThread;
      yield* seedDestination;
      yield* appendTurnCompleted;
      const scope = yield* Scope.make();
      const sent: Array<Sent> = [];
      const push = yield* makeWiring(
        scope,
        { publicUrl: new URL("https://synara.example.test") },
        sent,
      );

      assert.deepEqual(yield* push.status, {
        enabled: false,
        running: false,
        consumerActive: false,
      });
      assert.deepEqual(yield* push.tick, { outcome: "disabled" });
      assert.deepEqual(yield* outboxRows, []);
      assert.strictEqual(yield* cursorSequence, 0);
      assert.deepEqual(sent, []);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a non-loopback host keeps the push off too", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const push = yield* makeWiring(scope, { host: "0.0.0.0" }, []);
      assert.isFalse((yield* push.status).enabled);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("sem destino sem consumer", () =>
    Effect.gen(function* () {
      yield* seedThread;
      yield* appendTurnCompleted;
      const scope = yield* Scope.make();
      const sent: Array<Sent> = [];
      const push = yield* makeWiring(scope, {}, sent);

      assert.deepEqual(yield* push.tick, { outcome: "no-destination" });
      assert.deepEqual(yield* push.status, {
        enabled: true,
        running: true,
        consumerActive: false,
      });
      assert.deepEqual(yield* outboxRows, []);
      assert.deepEqual(sent, []);

      // The first destination starts the consumer on the next tick; removing it stops it.
      yield* seedDestination;
      const ran = yield* push.tick;
      assert.strictEqual(ran.outcome, "ran");
      assert.isTrue((yield* push.status).consumerActive);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM external_mcp_push_destinations`;
      assert.deepEqual(yield* push.tick, { outcome: "no-destination" });
      assert.isFalse((yield* push.status).consumerActive);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("turno terminal gera entrega", () =>
    Effect.gen(function* () {
      yield* seedThread;
      yield* seedDestination;
      const scope = yield* Scope.make();
      const sent: Array<Sent> = [];
      const push = yield* makeWiring(scope, {}, sent);
      yield* appendTurnCompleted;

      assert.deepEqual(yield* push.tick, { outcome: "ran", enqueued: 1, sent: 1 });
      const rows = yield* outboxRows;
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0]!.state, "received");
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0]!.url, HOOK_URL);
      const envelope = JSON.parse(sent[0]!.body) as Record<string, unknown>;
      assert.strictEqual(envelope.deliveryId, rows[0]!.deliveryId);
      assert.strictEqual(envelope.kind, "turn-completed");
      assert.strictEqual(envelope.threadId, "own");

      // Replaying the same events neither enqueues nor sends again.
      assert.deepEqual(yield* push.tick, { outcome: "ran", enqueued: 0, sent: 0 });
      assert.strictEqual(sent.length, 1);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("o shutdown encerra os fibers e deixa sending para o reclaim", () =>
    Effect.gen(function* () {
      yield* seedThread;
      yield* seedDestination;
      const scope = yield* Scope.make();
      const push = yield* makeWiring(scope, {}, []);
      assert.isTrue((yield* push.status).running);

      // A row caught mid-send when the server stops keeps its lease.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO external_mcp_push_outbox (delivery_id, destination_id, dedupe_key,
          envelope_json, state, next_attempt_at, expires_at, created_at, updated_at,
          claim_owner, lease_until)
        VALUES ('del-x', 'd1', 'k-x', '{}', 'sending', ${AT}, '2026-12-10T00:00:00.000Z',
          ${AT}, ${AT}, 'claim-x', '2026-12-09T00:05:00.000Z')`;

      yield* Scope.close(scope, Exit.void);
      assert.deepEqual(yield* push.status, {
        enabled: true,
        running: false,
        consumerActive: false,
      });
      const rows = yield* outboxRows;
      assert.deepEqual(rows, [{ deliveryId: "del-x", state: "sending" }]);
    }).pipe(Effect.provide(layer)),
  );
});
