/**
 * Additive columns on `decision_requests` for the resolution engine (DEC-13) and
 * the asynchronous delivery of human decisions (DEC-15):
 * - `error_code`: why a decision failed or expired (a `DecisionErrorCode`).
 * - `on_timeout`: the caller's `onTimeout` policy, applied when a human deadline passes.
 * - `recommendation_json`: the caller's recommended value, the provisional answer
 *   when the deadline passes with `onTimeout` other than `fail`.
 * - `delivered_at`: when the settled outcome reached the caller thread (or was
 *   returned synchronously). NULL on a settled row means it still owes a delivery.
 * Every column is nullable, so existing rows keep their meaning and older builds
 * ignore the columns. Rows already settled are marked delivered once, when the
 * column is added, so upgrading never re-sends an old decision. The index only covers rows still
 * owing a delivery.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { columnExists } from "./schemaHelpers.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* columnExists(sql, "decision_requests", "error_code"))) {
    yield* sql`ALTER TABLE decision_requests ADD COLUMN error_code TEXT`;
  }
  if (!(yield* columnExists(sql, "decision_requests", "on_timeout"))) {
    yield* sql`ALTER TABLE decision_requests ADD COLUMN on_timeout TEXT`;
  }
  if (!(yield* columnExists(sql, "decision_requests", "recommendation_json"))) {
    yield* sql`ALTER TABLE decision_requests ADD COLUMN recommendation_json TEXT`;
  }
  if (!(yield* columnExists(sql, "decision_requests", "delivered_at"))) {
    yield* sql`ALTER TABLE decision_requests ADD COLUMN delivered_at TEXT`;
    // Rows settled before this migration were never owed a delivery; only a row
    // still pending will be delivered when it settles. Runs once, with the column.
    yield* sql`UPDATE decision_requests SET delivered_at = COALESCE(resolved_at, created_at)
      WHERE status <> 'pending'`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS idx_decision_requests_undelivered
    ON decision_requests(status, deadline_at) WHERE delivered_at IS NULL`;
});
