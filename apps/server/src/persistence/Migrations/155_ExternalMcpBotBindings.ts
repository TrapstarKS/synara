/**
 * Additive: per-agent bot bindings for external MCP integrations (BOT-91).
 * - `external_mcp_bot_bindings`: one row per (integration, caller agent, project) with the
 *   agent's capability subset, write grants, runtime/environment ceilings and defaults.
 *   Field shapes are validated by the contracts schemas, not by SQL checks.
 * - `external_mcp_integrations.caller_identity_json`: `{required, issuer, audience, org}`.
 *   The signing secret never lives in SQLite.
 * - `external_mcp_tasks.caller_agent_id` / `external_mcp_audit_log.caller_agent_id`: which
 *   bot agent made the call. Existing rows stay NULL.
 * Older builds ignore the new table and columns.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { columnExists } from "./schemaHelpers.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS external_mcp_bot_bindings (
    binding_id TEXT PRIMARY KEY,
    integration_id TEXT NOT NULL REFERENCES external_mcp_integrations(integration_id)
      ON DELETE CASCADE,
    caller_org TEXT NOT NULL,
    caller_agent_id TEXT NOT NULL,
    agent_label TEXT NOT NULL,
    project_id TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    write_grants_json TEXT NOT NULL,
    runtime_ceiling TEXT NOT NULL,
    env_ceiling TEXT NOT NULL,
    defaults_json TEXT NOT NULL DEFAULT '{}',
    thread_title_template TEXT,
    doc_paths_json TEXT NOT NULL DEFAULT '[]',
    owner_notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (integration_id, caller_agent_id, project_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_external_mcp_bot_bindings_agent
    ON external_mcp_bot_bindings(integration_id, caller_agent_id)`;
  if (!(yield* columnExists(sql, "external_mcp_integrations", "caller_identity_json"))) {
    yield* sql`ALTER TABLE external_mcp_integrations ADD COLUMN caller_identity_json TEXT`;
  }
  if (!(yield* columnExists(sql, "external_mcp_tasks", "caller_agent_id"))) {
    yield* sql`ALTER TABLE external_mcp_tasks ADD COLUMN caller_agent_id TEXT`;
  }
  if (!(yield* columnExists(sql, "external_mcp_audit_log", "caller_agent_id"))) {
    yield* sql`ALTER TABLE external_mcp_audit_log ADD COLUMN caller_agent_id TEXT`;
  }
});
