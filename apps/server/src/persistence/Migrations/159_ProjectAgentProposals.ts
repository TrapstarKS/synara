/**
 * Additive table for durable hub-change proposals (D-HMCP-3). A proposal survives
 * restarts and is resolved at most once: `request_key` (`callerThreadId:requestId`)
 * makes a replayed request return the same row, and resolution is a CAS on `state`.
 * No existing table is altered; older builds ignore the new table.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS project_agent_proposals (
    proposal_id TEXT PRIMARY KEY,
    request_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    caller_thread_id TEXT NOT NULL,
    target_project_id TEXT,
    payload_json TEXT NOT NULL,
    base_revision INTEGER,
    failure TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    expires_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_project_agent_proposals_caller_state
    ON project_agent_proposals(caller_thread_id, state)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_project_agent_proposals_target_state
    ON project_agent_proposals(target_project_id, state)`;
});
