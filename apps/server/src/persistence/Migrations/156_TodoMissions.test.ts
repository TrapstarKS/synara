import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe } from "vitest";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import TodoMissions from "./156_TodoMissions.ts";

describe("156_TodoMissions", () => {
  it.effect("adds missions without changing existing to-dos, and replays as a no-op", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 174 });
      yield* sql`INSERT INTO todos (todo_id, title, notes, priority, created_at, updated_at)
        VALUES ('todo-1', 'Keep me', 'n', 'high', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`;
      // A partially applied earlier attempt must not make the migration fail.
      yield* sql`ALTER TABLE todos ADD COLUMN mission_id TEXT`;
      const before = yield* sql`SELECT * FROM todos`;

      yield* runMigrations({ toMigrationInclusive: 175 });
      yield* TodoMissions;

      // Different statement text from `before`: a cached `SELECT *` keeps its old column list.
      const after = yield* sql`SELECT todo_id, title, notes, priority, project_id, due_date,
        thread_id, delegation_base_turn_id, linked_at, completed_at, created_at, updated_at,
        mission_id FROM todos`;
      assert.deepStrictEqual(after, before);
      const added = yield* sql`SELECT mission_id, result_summary, result_turn_id, result_recorded_at
        FROM todos`;
      assert.deepStrictEqual(added, [
        { mission_id: null, result_summary: null, result_turn_id: null, result_recorded_at: null },
      ]);
      const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('todos') WHERE name = 'mission_id'`;
      assert.strictEqual(columns.length, 1);
      const missionColumns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('todo_missions')`;
      assert.deepStrictEqual(
        missionColumns.map((column) => column.name),
        ["mission_id", "title", "notes", "project_id", "completed_at", "created_at", "updated_at"],
      );
      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_todos_mission_id'`;
      assert.strictEqual(indexes.length, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
});
