/**
 * Verifies the push destinations migration is additive: existing rows survive, the new
 * table accepts metadata (with and without a binding), and replay keeps stored rows.
 */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import migration from "./154_ExternalMcpPushDestinations.ts";

it.effect("adds push destinations without touching existing data and replays safely", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 168 });
    yield* sql`INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence,
        created_at, updated_at) VALUES ('external-mcp-push.v1:d1', 7, 'c0', 'u0')`;
    const existing = sql`SELECT * FROM orchestration_consumer_state ORDER BY consumer_name`;
    const before = yield* existing;

    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 173 }), [
      [173, "ExternalMcpPushDestinations"],
    ]);
    assert.deepEqual(yield* existing, before);

    yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
        project_ids_json, origin_filter, status, created_at, updated_at, secret_ref, binding_id)
      VALUES
        ('d1', 'i1', '["p1"]', 'own-threads', 'active', 'c1', 'u1', 'keychain:d1', NULL),
        ('d2', 'i1', '[]', 'own-threads', 'needs-reconfigure', 'c2', 'u2', 'keychain:d2', 'b1')`;
    const destinations = sql`SELECT * FROM external_mcp_push_destinations ORDER BY destination_id`;
    const stored = yield* destinations;
    assert.lengthOf(stored, 2);

    yield* migration;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 173`;
    yield* runMigrations();
    assert.deepEqual(yield* destinations, stored);
    assert.deepEqual(yield* existing, before);
    assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
