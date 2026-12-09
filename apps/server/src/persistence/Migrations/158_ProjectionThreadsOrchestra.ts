/**
 * Additive Orchestra mode columns on `projection_threads`:
 * - `orchestra_worker_json`: the chat's chosen worker model selection (JSON); NULL means off.
 * - `orchestra_role`: `worker` on threads created by an Orchestra coordinator; NULL otherwise.
 * No backfill. Older builds ignore both columns.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(projection_threads)`;
  if (!columns.some((column) => column.name === "orchestra_worker_json")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN orchestra_worker_json TEXT`;
  }
  if (!columns.some((column) => column.name === "orchestra_role")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN orchestra_role TEXT`;
  }
});
