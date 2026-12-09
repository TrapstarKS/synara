import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const TODO_COLUMNS = ["mission_id", "result_summary", "result_turn_id", "result_recorded_at"];

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Missions group to-dos. Like `todos`, no foreign keys: deleting a mission only
  // detaches its to-dos (`mission_id` back to NULL), which the service does itself.
  yield* sql`CREATE TABLE IF NOT EXISTS todo_missions (
    mission_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    project_id TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;

  const existing = new Set(
    (yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('todos')`).map(
      (column) => column.name,
    ),
  );
  // Nullable with no default: existing rows keep every value and read the new fields as null.
  for (const column of TODO_COLUMNS) {
    if (!existing.has(column)) {
      yield* sql.unsafe(`ALTER TABLE todos ADD COLUMN ${column} TEXT`);
    }
  }
  yield* sql`CREATE INDEX IF NOT EXISTS idx_todos_mission_id
    ON todos(mission_id) WHERE mission_id IS NOT NULL`;
});
