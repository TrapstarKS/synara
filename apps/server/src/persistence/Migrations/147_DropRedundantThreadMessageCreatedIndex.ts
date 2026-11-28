// Purpose: Drops `idx_projection_thread_messages_thread_created (thread_id, created_at)`.
//          `idx_projection_thread_messages_thread_created_desc (thread_id, created_at DESC,
//          message_id DESC)` has the same leading columns, serves the same equality and range
//          lookups, and SQLite scans it in either direction. Every message query that orders by
//          `created_at` also orders by `message_id`, so result order does not change.
//
//          Forward-only and re-runnable. Migrations 005 and 057 are left untouched so lineage
//          stays intact; a fresh database creates the index there and drops it here.

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS idx_projection_thread_messages_thread_created`;
});
