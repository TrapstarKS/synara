/**
 * Additive columns for PR babysitting and auto-archive on merge/close:
 * - `pull_request_auto_fix.watch_json`: the watcher's review/conflict cursor, so a restart
 *   does not re-wake a chat for comments it was already told about.
 * - `projection_threads.auto_archive_disabled_at`: the per-chat "Never auto-archive" override.
 * Older builds ignore both columns.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const autoFixColumns = yield* sql<{ name: string }>`PRAGMA table_info(pull_request_auto_fix)`;
  if (!autoFixColumns.some((column) => column.name === "watch_json")) {
    yield* sql`ALTER TABLE pull_request_auto_fix ADD COLUMN watch_json TEXT`;
  }
  const threadColumns = yield* sql<{ name: string }>`PRAGMA table_info(projection_threads)`;
  if (!threadColumns.some((column) => column.name === "auto_archive_disabled_at")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN auto_archive_disabled_at TEXT`;
  }
});
