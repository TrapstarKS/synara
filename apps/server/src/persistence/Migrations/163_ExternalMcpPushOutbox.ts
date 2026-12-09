/**
 * Additive durable outbox for external MCP push (BOT-34). One row per fact per destination,
 * deduplicated by `(destination_id, dedupe_key)` so a replayed event never enqueues twice.
 * `envelope_json` holds only the `synara.event.v1` metadata envelope (no titles, text or
 * paths). `claim_owner` + `lease_until` back the CAS-guarded claim and lease reclaim
 * (BOT-40), per the BOT-31 review. Older builds refuse the newer database
 * (MigrationSchemaTooNewError); must stay idempotent for gap replays (see 154).
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS external_mcp_push_outbox (
    delivery_id TEXT PRIMARY KEY,
    destination_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    envelope_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN
      ('pending', 'sending', 'received', 'done', 'failed', 'canceled', 'expired')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    claim_owner TEXT,
    lease_until TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (destination_id, dedupe_key)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_external_mcp_push_outbox_state_next_attempt
    ON external_mcp_push_outbox(state, next_attempt_at)`;
});
