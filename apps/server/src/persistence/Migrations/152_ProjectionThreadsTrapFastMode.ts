/**
 * Additive `projection_threads.trap_fast_mode` column: the per-thread TrapFastMode toggle.
 * Existing rows and replays of older events read 0 (off). Older builds ignore the column.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threadColumns = yield* sql<{ name: string }>`PRAGMA table_info(projection_threads)`;
  if (!threadColumns.some((column) => column.name === "trap_fast_mode")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN trap_fast_mode INTEGER NOT NULL DEFAULT 0`;
  }
});
