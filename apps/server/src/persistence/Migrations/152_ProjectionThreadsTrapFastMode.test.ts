import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import migration from "./152_ProjectionThreadsTrapFastMode.ts";

it.effect("adds trap_fast_mode off for existing threads and preserves it across replay", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 170 });
    yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
    VALUES ('existing', 'project', 'Keep this', '2026-12-09T10:00:00.000Z', '2026-12-09T10:00:00.000Z')`;
    yield* runMigrations({ toMigrationInclusive: 171 });
    const read = () =>
      sql<{ title: string; trapFastMode: number }>`
      SELECT title, trap_fast_mode AS "trapFastMode" FROM projection_threads WHERE thread_id='existing'`;
    assert.deepStrictEqual(yield* read(), [{ title: "Keep this", trapFastMode: 0 }]);
    yield* sql`UPDATE projection_threads SET trap_fast_mode = 1`;
    yield* migration;
    assert.deepStrictEqual(yield* read(), [{ title: "Keep this", trapFastMode: 1 }]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
