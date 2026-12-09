/**
 * Verifies the push outbox migration is additive, enforces per-destination dedupe and the
 * state set, and replays without losing stored rows.
 */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import migration from "./163_ExternalMcpPushOutbox.ts";

it.effect("adds the push outbox with dedupe, state check and safe replay", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 179 });
    yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
        project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
      VALUES ('d1', 'i1', '["p1"]', 'own-threads', 'active', 'c0', 'u0', 'keychain:d1')`;
    const existing = sql`SELECT * FROM external_mcp_push_destinations`;
    const before = yield* existing;

    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 182 }), [
      [182, "ExternalMcpPushOutbox"],
    ]);
    assert.deepEqual(yield* existing, before);

    const insert = (
      deliveryId: string,
      destinationId: string,
      dedupeKey: string,
      state = "pending",
    ) =>
      sql`INSERT INTO external_mcp_push_outbox (delivery_id, destination_id, dedupe_key,
          envelope_json, state, next_attempt_at, expires_at, created_at, updated_at)
        VALUES (${deliveryId}, ${destinationId}, ${dedupeKey}, '{}', ${state}, 'n', 'e', 'c', 'u')`;
    yield* insert("a", "d1", "t1:turn1:turn-completed");
    yield* insert("b", "d2", "t1:turn1:turn-completed");
    const duplicate = yield* Effect.exit(insert("c", "d1", "t1:turn1:turn-completed"));
    assert.isTrue(duplicate._tag === "Failure");
    const badState = yield* Effect.exit(insert("d", "d1", "other", "inflight"));
    assert.isTrue(badState._tag === "Failure");

    const outbox = sql`SELECT * FROM external_mcp_push_outbox ORDER BY delivery_id`;
    const stored = yield* outbox;
    assert.lengthOf(stored, 2);
    assert.strictEqual(stored[0]?.attempts, 0);

    yield* migration;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 182`;
    yield* runMigrations();
    assert.deepEqual(yield* outbox, stored);
    assert.deepEqual(yield* existing, before);

    // A tracker gap below the high-water mark (a lower reserved ID merged later) makes the
    // lineage reconciler re-run from the gap; both push migrations must survive that.
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 173`;
    // Every registered migration from the gap upward re-runs; later IDs vary with the registry.
    const rerun = yield* runMigrations();
    assert.deepEqual(rerun[0], [173, "ExternalMcpPushDestinations"]);
    assert.deepInclude(rerun, [182, "ExternalMcpPushOutbox"]);
    assert.isTrue(rerun.every(([id]) => id >= 173));
    assert.deepEqual(yield* outbox, stored);
    assert.deepEqual(yield* existing, before);
    assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
