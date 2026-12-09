/**
 * Verifies the decision outcome migration is additive: stored requests keep every
 * column, a settled row is marked delivered once, a pending row stays owed, and a
 * replay (including a lineage re-run from a lower gap) changes nothing.
 */
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import migration from "./227_DecisionRequestOutcome.ts";

it.effect("adds outcome and delivery columns without touching stored requests", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 183 });
    const insert = (decisionId: string, status: string, resolvedAt: string | null) =>
      sql`INSERT INTO decision_requests (decision_id, project_id, caller_kind, resolver_id,
          type, question, spec_json, context_digest, status, deadline_at, created_at, resolved_at)
        VALUES (${decisionId}, 'p1', 'agent', 'r1', 'boolean', 'q?', '{}', 'd', ${status},
          'z', 'c0', ${resolvedAt})`;
    yield* insert("settled", "resolved", "r0");
    yield* insert("pending", "pending", null);
    // A provisional row counts as delivered (a later settle rewrites delivered_at), and a
    // settled row without resolved_at falls back to created_at.
    yield* insert("provisional", "provisional", null);
    yield* insert("settled-no-time", "expired", null);
    const original = sql`SELECT decision_id, project_id, caller_kind, resolver_id, type,
        question, spec_json, context_digest, status, deadline_at, created_at, resolved_at
      FROM decision_requests ORDER BY decision_id`;
    const before = yield* original;

    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 184 }), [
      [184, "DecisionRequestOutcome"],
    ]);
    assert.deepEqual(yield* original, before);
    const added = sql`SELECT decision_id, error_code, on_timeout, recommendation_json, delivered_at
      FROM decision_requests ORDER BY decision_id`;
    const after = yield* added;
    assert.deepEqual(after, [
      {
        decision_id: "pending",
        error_code: null,
        on_timeout: null,
        recommendation_json: null,
        delivered_at: null,
      },
      {
        decision_id: "provisional",
        error_code: null,
        on_timeout: null,
        recommendation_json: null,
        delivered_at: "c0",
      },
      {
        decision_id: "settled",
        error_code: null,
        on_timeout: null,
        recommendation_json: null,
        delivered_at: "r0",
      },
      {
        decision_id: "settled-no-time",
        error_code: null,
        on_timeout: null,
        recommendation_json: null,
        delivered_at: "c0",
      },
    ]);

    // A direct replay and a lineage re-run from a lower gap are both no-ops.
    yield* sql`UPDATE decision_requests SET status = 'resolved', resolved_at = 'r1'
      WHERE decision_id = 'pending'`;
    const settledLater = yield* added;
    yield* migration;
    assert.deepEqual(yield* added, settledLater);
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 179`;
    const rerun = yield* runMigrations();
    assert.deepEqual(rerun[0], [179, "DecisionResolvers"]);
    assert.deepInclude(rerun, [184, "DecisionRequestOutcome"]);
    assert.deepEqual(yield* added, settledLater);
    assert.deepEqual(yield* sql`PRAGMA integrity_check`, [{ integrity_check: "ok" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
