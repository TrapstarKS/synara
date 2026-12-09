/**
 * Additive M0 for durable gateway notices and wait controls:
 * - `agent_gateway_notices`: one-shot notices (a wait or wave closed) that a caller
 *   thread consumes once; `dedupe_key` keeps a notice from being written twice.
 * - `agent_gateway_waits.delivery_attempts` / `deadline_at`: quarantine and deadline.
 * - `agent_gateway_waits.anchor_turn_id`: the turn a wait is re-anchored to (D16).
 * Older builds ignore the new table and columns.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { columnExists } from "./schemaHelpers.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS agent_gateway_notices (
    notice_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    consumed_turn_id TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_agent_gateway_notices_pending
    ON agent_gateway_notices(thread_id, consumed_turn_id)`;
  if (!(yield* columnExists(sql, "agent_gateway_waits", "delivery_attempts"))) {
    yield* sql`ALTER TABLE agent_gateway_waits ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0`;
  }
  if (!(yield* columnExists(sql, "agent_gateway_waits", "deadline_at"))) {
    yield* sql`ALTER TABLE agent_gateway_waits ADD COLUMN deadline_at TEXT`;
  }
  if (!(yield* columnExists(sql, "agent_gateway_waits", "anchor_turn_id"))) {
    yield* sql`ALTER TABLE agent_gateway_waits ADD COLUMN anchor_turn_id TEXT`;
  }
});
