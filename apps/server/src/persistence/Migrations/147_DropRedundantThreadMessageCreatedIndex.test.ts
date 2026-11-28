/**
 * Verifies the redundant ascending message index is dropped, re-running is harmless, and the
 * ascending per-thread message read still uses the descending index without a temp sort.
 */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import migration from "./147_DropRedundantThreadMessageCreatedIndex.ts";

it.effect("drops the ascending index and keeps ascending reads index-ordered", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexes = sql`SELECT name FROM sqlite_master WHERE type = 'index'
      AND name LIKE 'idx_projection_thread_messages_thread_created%' ORDER BY name`;
    yield* runMigrations({ toMigrationInclusive: 165 });
    assert.lengthOf(yield* indexes, 2);
    yield* runMigrations();
    yield* migration;
    assert.deepEqual(yield* indexes, [
      { name: "idx_projection_thread_messages_thread_created_desc" },
    ]);
    const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
      SELECT message_id FROM projection_thread_messages WHERE thread_id = 't'
      ORDER BY created_at ASC, message_id ASC`;
    const details = plan.map((row) => row.detail).join("\n");
    assert.include(details, "idx_projection_thread_messages_thread_created_desc");
    assert.notInclude(details, "TEMP B-TREE");
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
