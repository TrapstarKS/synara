import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import Migration0155 from "./155_ExternalMcpBotBindings.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

const T = "2026-12-09T00:00:00.000Z";

layer("155_ExternalMcpBotBindings", (it) => {
  it.effect("adds bindings and caller columns, survives a 2x replay without data loss", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 173 });

      yield* sql`
        INSERT INTO external_mcp_integrations (
          integration_id, name, client_kind, audience, credential_hash,
          capabilities_json, created_at, expires_at, rate_limit_per_minute, concurrency_limit
        ) VALUES ('int-1', 'Bot', 'other', 'synara.external-mcp', 'hash-1', '["read"]', ${T}, ${T}, 60, 1)
      `;
      yield* sql`
        INSERT INTO external_mcp_operations (
          operation_id, integration_id, request_id, fingerprint, requested_count,
          plan_json, status, created_at, updated_at
        ) VALUES ('op-1', 'int-1', 'req-1', 'fp-1', 1, '[]', 'completed', ${T}, ${T})
      `;
      yield* sql`
        INSERT INTO external_mcp_tasks (
          integration_id, operation_id, request_id, thread_id, project_id, status, created_at, updated_at
        ) VALUES ('int-1', 'op-1', 'req-1', 'thread-1', 'project-1', 'created', ${T}, ${T})
      `;
      yield* sql`
        INSERT INTO external_mcp_audit_log (audit_id, integration_id, tool, outcome, created_at)
        VALUES ('audit-1', 'int-1', 'create_task', 'ok', ${T})
      `;

      yield* runMigrations();
      yield* Migration0155;
      yield* Migration0155;

      const integration = yield* sql<{
        readonly credentialHash: string;
        readonly callerIdentityJson: string | null;
      }>`SELECT credential_hash AS "credentialHash", caller_identity_json AS "callerIdentityJson"
         FROM external_mcp_integrations`;
      assert.deepStrictEqual(integration, [{ credentialHash: "hash-1", callerIdentityJson: null }]);
      const task = yield* sql<{ readonly threadId: string; readonly agent: string | null }>`
        SELECT thread_id AS "threadId", caller_agent_id AS "agent" FROM external_mcp_tasks`;
      assert.deepStrictEqual(task, [{ threadId: "thread-1", agent: null }]);
      const audit = yield* sql<{ readonly auditId: string; readonly agent: string | null }>`
        SELECT audit_id AS "auditId", caller_agent_id AS "agent" FROM external_mcp_audit_log`;
      assert.deepStrictEqual(audit, [{ auditId: "audit-1", agent: null }]);

      yield* sql`
        INSERT INTO external_mcp_bot_bindings (
          binding_id, integration_id, caller_org, caller_agent_id, agent_label, project_id,
          capabilities_json, write_grants_json, runtime_ceiling, env_ceiling, created_at, updated_at
        ) VALUES ('b-1', 'int-1', 'org-1', 'agent-1', 'BCB', 'project-1', '[]', '{}',
          'full-access', 'local', ${T}, ${T})
      `;
      const duplicate = yield* Effect.exit(sql`
        INSERT INTO external_mcp_bot_bindings (
          binding_id, integration_id, caller_org, caller_agent_id, agent_label, project_id,
          capabilities_json, write_grants_json, runtime_ceiling, env_ceiling, created_at, updated_at
        ) VALUES ('b-2', 'int-1', 'org-1', 'agent-1', 'BCB', 'project-1', '[]', '{}',
          'full-access', 'local', ${T}, ${T})
      `);
      assert.isTrue(duplicate._tag === "Failure");

      const index = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index'
          AND name = 'idx_external_mcp_bot_bindings_agent'`;
      assert.strictEqual(index.length, 1);
    }),
  );
});
