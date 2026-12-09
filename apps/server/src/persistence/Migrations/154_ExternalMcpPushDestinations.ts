/**
 * Additive table for external MCP push destinations (BOT-33). Metadata only: the
 * delivery URL and signing secret stay outside SQLite; `secret_ref` names where the
 * secret lives. `binding_id` is the optional per-agent binding route (BOT-107).
 * Older builds never see the table: they refuse a database whose schema is newer
 * (MigrationSchemaTooNewError), as for every migration. Must stay idempotent: a
 * lower ID merged later makes reconcileMigrationLineage re-run from that gap.
 *
 * BOT-31 reuse review:
 * - Cursor: reuse `orchestration_consumer_state`, one row per destination with
 *   `consumer_name = "external-mcp-push.v1:<destinationId>"`. No migration needed. The
 *   row is created with the destination (seeded at MAX(orchestration_events.sequence),
 *   no backfill), advanced in batches with a CAS guard on `last_acked_sequence`, and
 *   deleted with the destination, because StorageMaintenance prunes deltas by the
 *   MIN cursor over all rows.
 * - Outbox: new `external_mcp_push_outbox` table (BOT-34). `orchestration_event_deliveries`
 *   does not fit: one row per (consumer, event) while push has 0..N facts per event, its
 *   state CHECK cannot grow additively, it lacks next_attempt_at/expires_at/envelope, and
 *   a push backlog there would block event pruning for every consumer.
 * - `agent_gateway_completions` does not fit either (one row per child thread, no
 *   lease/attempts/TTL, carries content). Only its idempotency idea is reused.
 * - Destinations: nothing existing covers them, hence this table.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS external_mcp_push_destinations (
    destination_id TEXT PRIMARY KEY,
    integration_id TEXT NOT NULL,
    project_ids_json TEXT NOT NULL,
    origin_filter TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    secret_ref TEXT NOT NULL,
    binding_id TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_external_mcp_push_destinations_integration
    ON external_mcp_push_destinations(integration_id)`;
});
