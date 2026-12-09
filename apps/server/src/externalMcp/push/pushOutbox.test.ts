import { assert, describe, it } from "@effect/vitest";
import { EXTERNAL_MCP_PUSH_EVENT_TYPE, ProjectId, ThreadId, TurnId } from "@synara/contracts";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { makePushOutbox, type PushOutboxOptions } from "./pushOutbox.ts";

const NOW = new Date("2026-12-09T00:00:00.000Z");

const envelope = (threadId: string, projectId = "p1") => ({
  type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
  kind: "turn-completed" as const,
  threadId: ThreadId.makeUnsafe(threadId),
  projectId: ProjectId.makeUnsafe(projectId),
  turnId: TurnId.makeUnsafe("turn1"),
  occurredAt: "2026-12-09T00:00:00.000Z",
});

const setup = (options: PushOutboxOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
        project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
      VALUES
        ('d1', 'i1', '["p1"]', 'own-threads', 'active', 'c', 'u', 'external-mcp-push:d1'),
        ('d2', 'i1', '["p1"]', 'own-threads', 'active', 'c', 'u', 'external-mcp-push:d2')`;
    let ids = 0;
    const outbox = yield* makePushOutbox({
      now: () => NOW,
      makeId: () => `del-${++ids}`,
      ...options,
    });
    const rows = sql<{
      readonly deliveryId: string;
      readonly destinationId: string;
      readonly state: string;
      readonly envelopeJson: string;
      readonly expiresAt: string;
    }>`SELECT delivery_id AS "deliveryId", destination_id AS "destinationId", state,
        envelope_json AS "envelopeJson", expires_at AS "expiresAt"
      FROM external_mcp_push_outbox ORDER BY rowid`;
    return { outbox, rows };
  });

describe("push outbox", () => {
  it.effect("dedupes per destination and stores a content-free envelope", () =>
    Effect.gen(function* () {
      const { outbox, rows } = yield* setup();
      const first = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "t1:turn1:turn-completed",
        envelope: envelope("t1"),
      });
      assert.deepEqual(first, { outcome: "enqueued", deliveryId: "del-1", expiredByCap: 0 });
      const replay = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "t1:turn1:turn-completed",
        envelope: envelope("t1"),
      });
      assert.deepEqual(replay, { outcome: "duplicate" });
      const otherDestination = yield* outbox.enqueue({
        destinationId: "d2",
        dedupeKey: "t1:turn1:turn-completed",
        envelope: envelope("t1"),
      });
      assert.strictEqual(otherDestination.outcome, "enqueued");

      const stored = yield* rows;
      assert.deepEqual(
        stored.map((row) => [row.deliveryId, row.destinationId, row.state]),
        [
          ["del-1", "d1", "pending"],
          ["del-3", "d2", "pending"],
        ],
      );
      assert.deepEqual(JSON.parse(stored[0]!.envelopeJson), {
        ...envelope("t1"),
        deliveryId: "del-1",
      });
      assert.strictEqual(stored[0]!.expiresAt, "2026-12-10T00:00:00.000Z");
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("expires the oldest pending rows above the cap and counts them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { outbox, rows } = yield* setup({ maxPending: 2 });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      // In-flight rows are BOT-40's; the cap never touches them.
      yield* sql`UPDATE external_mcp_push_outbox SET state = 'sending' WHERE delivery_id = 'del-1'`;
      yield* outbox.enqueue({ destinationId: "d2", dedupeKey: "k1", envelope: envelope("t1") });
      const third = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k3",
        envelope: envelope("t3"),
      });
      assert.deepEqual(third, { outcome: "enqueued", deliveryId: "del-4", expiredByCap: 0 });
      const fourth = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k4",
        envelope: envelope("t4"),
      });
      assert.deepEqual(fourth, { outcome: "enqueued", deliveryId: "del-5", expiredByCap: 1 });

      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.destinationId, row.state]),
        [
          ["del-1", "d1", "sending"],
          ["del-2", "d1", "expired"],
          ["del-3", "d2", "pending"],
          ["del-4", "d1", "pending"],
          ["del-5", "d1", "pending"],
        ],
      );
      assert.strictEqual(yield* outbox.expiredByCapCount, 1);
      // An expired fact keeps its dedupe key: replay does not resurrect it.
      assert.deepEqual(
        yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") }),
        { outcome: "duplicate" },
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("cancels events outside the destination scope and skips removed destinations", () =>
    Effect.gen(function* () {
      const { outbox, rows } = yield* setup({ maxPending: 1 });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      const outside = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k2",
        envelope: envelope("t2", "p9"),
      });
      assert.deepEqual(outside, { outcome: "canceled", deliveryId: "del-2" });
      assert.deepEqual(
        yield* outbox.enqueue({
          destinationId: "d1",
          dedupeKey: "k2",
          envelope: envelope("t2", "p9"),
        }),
        { outcome: "duplicate" },
      );
      assert.deepEqual(
        yield* outbox.enqueue({ destinationId: "gone", dedupeKey: "k1", envelope: envelope("t1") }),
        { outcome: "destination-missing" },
      );
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "pending"],
          ["del-2", "canceled"],
        ],
      );
      assert.strictEqual(yield* outbox.expiredByCapCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
});
