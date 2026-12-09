import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import migration from "./159_ProjectAgentProposals.ts";

it.effect("creates the table idempotently on a database with existing project agent rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 168 });
    yield* sql`
      INSERT INTO project_agent_configs (
        project_id, coordinator_thread_id, coordinator_name, coordinator_model_selection_json,
        limits_json, capture_enabled, enabled, revision, created_at, updated_at
      ) VALUES ('hub', 'coordinator', 'Coordinator', '{}', '{}', 1, 1, 3, 'created', 'updated')
    `;
    const configs = sql`SELECT * FROM project_agent_configs`;
    const before = yield* configs;

    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 178 }), [
      [178, "ProjectAgentProposals"],
    ]);
    yield* migration;
    assert.deepEqual(yield* configs, before);

    yield* sql`
      INSERT INTO project_agent_proposals (
        proposal_id, request_key, kind, state, caller_thread_id, payload_json, created_at, expires_at
      ) VALUES ('p1', 'coordinator:r1', 'configure', 'pending', 'coordinator', '{}', 'now', 'later')
    `;
    yield* migration;
    assert.deepEqual(
      yield* sql`SELECT proposal_id, target_project_id, base_revision FROM project_agent_proposals`,
      [{ proposal_id: "p1", target_project_id: null, base_revision: null }],
    );
    const duplicate = yield* Effect.flip(sql`
      INSERT INTO project_agent_proposals (
        proposal_id, request_key, kind, state, caller_thread_id, payload_json, created_at, expires_at
      ) VALUES ('p2', 'coordinator:r1', 'configure', 'pending', 'coordinator', '{}', 'now', 'later')
    `);
    assert.ok(duplicate);
    assert.deepEqual(
      yield* sql`SELECT name FROM pragma_index_list('project_agent_proposals')
        WHERE name LIKE 'idx_%' ORDER BY name`,
      [
        { name: "idx_project_agent_proposals_caller_state" },
        { name: "idx_project_agent_proposals_target_state" },
      ],
    );
    assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
