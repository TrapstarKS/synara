/**
 * Additive tables for decision resolvers (DEC-04, D-148):
 * - `decision_resolvers`: resolver registry. Secrets never live here; they stay in
 *   the ServerSecretStore and only `secret_hint` (last 4 chars) is persisted.
 * - `decision_resolver_projects`: which projects a resolver is granted to.
 * - `decision_requests`: audit log. The caller context is stored only as a sha256
 *   digest (`context_digest`), never in full.
 * No existing table is touched; older builds ignore the new tables.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS decision_resolvers (
    resolver_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    config_json TEXT NOT NULL,
    grant_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    monthly_cap_usd_micros INTEGER,
    secret_hint TEXT,
    state TEXT NOT NULL DEFAULT 'unchecked',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  )`;
  yield* sql`CREATE TABLE IF NOT EXISTS decision_resolver_projects (
    resolver_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    PRIMARY KEY (resolver_id, project_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_decision_resolver_projects_project
    ON decision_resolver_projects(project_id)`;
  yield* sql`CREATE TABLE IF NOT EXISTS decision_requests (
    decision_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    caller_thread_id TEXT,
    caller_kind TEXT NOT NULL CHECK (caller_kind IN ('agent', 'bot')),
    caller_agent_id TEXT,
    resolver_id TEXT NOT NULL,
    type TEXT NOT NULL,
    question TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    context_digest TEXT NOT NULL,
    status TEXT NOT NULL,
    value_json TEXT,
    probabilities_json TEXT,
    confidence REAL,
    resolved_by_json TEXT,
    cost_nano_usd INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT,
    deadline_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    UNIQUE (project_id, idempotency_key)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_decision_requests_project_created
    ON decision_requests(project_id, created_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_decision_requests_resolver_created
    ON decision_requests(resolver_id, created_at)`;
});
