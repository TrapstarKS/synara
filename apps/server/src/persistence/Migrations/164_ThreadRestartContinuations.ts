/**
 * Additive #154 state for continuing turns cut by a server restart:
 * - `thread_restart_continuations`: one row per interrupted `(thread_id, turn_id)` with how many
 *   boots already tried to continue it (`attempts`, capped at 3) and the last boot that tried.
 * Older builds ignore the new table.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS thread_restart_continuations (
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_boot_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, turn_id)
  )`;
});
