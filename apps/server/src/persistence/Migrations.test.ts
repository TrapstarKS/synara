import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  MIGRATION_LINEAGE_ALIASES,
  migrationEntries,
  RETIRED_MIGRATION_IDS,
  planMigrationLineageAliasRepairs,
  runMigrations,
} from "./Migrations.ts";
import { MigrationSchemaTooNewError } from "./Errors.ts";
import * as NodeSqliteClient from "./NodeSqliteClient.ts";
import DurableProviderCommandDeliveryMigration from "./Migrations/064_DurableProviderCommandDelivery.ts";
import ProjectionThreadsGatewayProvenanceMigration from "./Migrations/071_ProjectionThreadsGatewayProvenance.ts";
import ProjectPullRequestPinsMigration from "./Migrations/069_ProjectPullRequestPins.ts";
import PullRequestAutoFixMigration from "./Migrations/130_PullRequestAutoFix.ts";
import UsageLimitRecoveryMigration from "./Migrations/141_ProjectionThreadsUsageLimitRecovery.ts";
import SessionSteeringMigration from "./Migrations/145_ProjectionThreadSessionSteering.ts";
import ForkSourceMessageMigration from "./Migrations/134_ProjectionThreadsForkSourceMessage.ts";
import WorkspaceInitializationMigration from "./Migrations/133_ProjectionTurnsWorkspaceInitialization.ts";
import SpacesMigration from "./Migrations/079_Spaces.ts";
import AgentGatewayNoticesMigration from "./Migrations/149_AgentGatewayNotices.ts";
import ProjectAgentDeliveryAttemptsMigration from "./Migrations/150_ProjectAgentDeliveryAttempts.ts";
import ProjectionThreadsOrchestraMigration from "./Migrations/158_ProjectionThreadsOrchestra.ts";
import DecisionResolversMigration from "./Migrations/160_DecisionResolvers.ts";
import ThreadRestartContinuationsMigration from "./Migrations/164_ThreadRestartContinuations.ts";
import ManagedAttachmentThumbnailQuotaMigration from "./Migrations/147_ManagedAttachmentThumbnailQuota.ts";
import SynMateMigration from "./Migrations/148_SynMate.ts";
import SynMateMessageStateMigration from "./Migrations/149_SynMateMessageState.ts";
import SynMateApprovalRulesMigration from "./Migrations/150_SynMateApprovalRules.ts";
import InboxChatRecapsMigration from "./Migrations/151_InboxChatRecaps.ts";
import { SqlitePersistenceMemory } from "./Layers/Sqlite.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

const trackerRows = (sql: SqlClient.SqlClient) =>
  sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
  `;

it("keeps migration ids increasing and never reuses a retired id", () => {
  const ids = migrationEntries.map(([id]) => id);
  assert.deepStrictEqual(
    ids,
    ids.toSorted((a, b) => a - b),
  );
  assert.deepStrictEqual(
    ids.filter((id) => RETIRED_MIGRATION_IDS.has(id)),
    [],
  );
});

it.effect("gives warmed in-memory clients the migrated schema and independent state", () =>
  Effect.gen(function* () {
    const readSchema = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return {
        schema: yield* sql.unsafe("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name"),
        migrations: yield* trackerRows(sql),
        foreignKeys: yield* sql.unsafe("PRAGMA foreign_keys"),
        sequences: yield* sql.unsafe("SELECT name, seq FROM sqlite_sequence ORDER BY name, seq"),
        commandCursors: yield* sql.unsafe(
          "SELECT consumer_name, last_acked_sequence FROM orchestration_consumer_state ORDER BY consumer_name",
        ),
        runtimeCursors: yield* sql.unsafe(
          "SELECT consumer_name, last_acked_sequence FROM provider_runtime_event_consumers ORDER BY consumer_name",
        ),
      };
    });
    const migrated = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe("PRAGMA foreign_keys = ON");
      yield* runMigrations();
      return yield* readSchema;
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory()));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe("CREATE TABLE snapshot_isolation_probe (id INTEGER PRIMARY KEY)");
    }).pipe(Effect.provide(Layer.fresh(SqlitePersistenceMemory)));
    const replayed = yield* readSchema.pipe(Effect.provide(Layer.fresh(SqlitePersistenceMemory)));
    assert.deepStrictEqual(replayed, migrated);
  }),
);

const projectionThreadsColumnNames = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('projection_threads')
  `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

const tableColumnNames = (sql: SqlClient.SqlClient, tableName: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info(${tableName})
  `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

const tableIndexNames = (sql: SqlClient.SqlClient, tableName: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM pragma_index_list(${tableName})
  `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

it.effect(
  "preserves existing provider sessions and negotiated values when the steering migration replays",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`INSERT INTO projection_thread_sessions (thread_id, status, provider_name, updated_at)
      VALUES ('original-thread', 'ready', 'antigravity', '2026-11-22')`;
      yield* runMigrations();
      const read = () => sql`SELECT thread_id, status, supports_native_turn_steering
      FROM projection_thread_sessions WHERE thread_id = 'original-thread'`;
      assert.deepStrictEqual(yield* read(), [
        { thread_id: "original-thread", status: "ready", supports_native_turn_steering: null },
      ]);
      yield* sql`UPDATE projection_thread_sessions SET supports_native_turn_steering = 1 WHERE thread_id = 'original-thread'`;
      yield* SessionSteeringMigration;
      assert.deepStrictEqual(yield* read(), [
        { thread_id: "original-thread", status: "ready", supports_native_turn_steering: 1 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

layer("reconcileMigrationLineage", (it) => {
  // An imported database whose tracker high-water
  // mark is at or beyond Synara's latest migration ID. The migrator's max-ID
  // gate then skips every Synara migration — including the #032 self-heal —
  // and startup crashes on the missing env_mode column.
  it.effect("re-runs skipped migrations when an imported tracker outruns Synara's latest ID", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // Bring the schema to the last shared migration.
      yield* runMigrations({ toMigrationInclusive: 16 });

      // Record a foreign lineage from 17 through past Synara's latest ID.
      const latestSynaraId = Math.max(...migrationEntries.map(([id]) => id));
      for (let id = 17; id <= latestSynaraId + 3; id++) {
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${id}, ${`ForeignMigration${id}`})
        `;
      }

      // The foreign lineage added some of the same columns, so the
      // re-run must tolerate columns that already exist.
      yield* sql`ALTER TABLE projection_threads ADD COLUMN archived_at TEXT`;

      const beforeColumns = yield* projectionThreadsColumnNames(sql);
      assert.notInclude(beforeColumns, "env_mode");

      const executed = yield* runMigrations();
      assert.deepStrictEqual(
        executed.map(([id]) => id),
        migrationEntries.map(([id]) => id).filter((id) => id >= 17),
      );

      const afterColumns = yield* projectionThreadsColumnNames(sql);
      assert.include(afterColumns, "env_mode");
      assert.include(afterColumns, "archived_at");

      // The tracker now mirrors the Synara lineage exactly; foreign rows are gone.
      const rows = yield* trackerRows(sql);
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name]),
        migrationEntries.map(([id, name]) => [id, name]),
      );
    }),
  );

  it.effect(
    "adds workspace classification without changing existing turns or erasing it on replay",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 150 });
        yield* sql`INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, checkpoint_files_json)
        VALUES ('old-workspace-thread', 'old-workspace-turn', 'completed', '2026-10-10T10:00:00.000Z', '[]')`;
        yield* runMigrations();
        const read = () => sql<{
          state: string;
          marker: number;
        }>`SELECT state, started_without_git_workspace AS marker
        FROM projection_turns WHERE turn_id = 'old-workspace-turn'`;
        assert.deepStrictEqual(yield* read(), [{ state: "completed", marker: 0 }]);
        yield* sql`UPDATE projection_turns SET started_without_git_workspace = 1 WHERE turn_id = 'old-workspace-turn'`;
        yield* WorkspaceInitializationMigration;
        assert.deepStrictEqual(yield* read(), [{ state: "completed", marker: 1 }]);
      }),
  );

  it.effect(
    "adds a nullable fork cutoff without modifying legacy threads or clearing it on replay",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 151 });
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
        VALUES ('legacy-fork', 'project', 'Keep this', '2026-10-10T10:00:00.000Z', '2026-10-10T10:00:00.000Z')`;
        yield* runMigrations();
        const read = () => sql<{
          title: string;
          cutoff: string | null;
        }>`SELECT title, fork_source_message_id AS cutoff
        FROM projection_threads WHERE thread_id = 'legacy-fork'`;
        assert.deepStrictEqual(yield* read(), [{ title: "Keep this", cutoff: null }]);
        yield* sql`UPDATE projection_threads SET fork_source_message_id = 'chosen-message' WHERE thread_id = 'legacy-fork'`;
        yield* ForkSourceMessageMigration;
        assert.deepStrictEqual(yield* read(), [{ title: "Keep this", cutoff: "chosen-message" }]);
      }),
  );

  it.effect("upgrades the released main tracker gap without losing usage-limit recovery", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      // Released main reserved Remote's slots 136–140 and applied the common migration at 141.
      yield* UsageLimitRecoveryMigration;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (141, 'ProjectionThreadsUsageLimitRecovery')`;
      yield* sql`INSERT INTO projection_threads (
        thread_id, project_id, title, created_at, updated_at, usage_limit_recovery_json,
        usage_limit_recovery_source_json, usage_limit_recovery_cancelled_at,
        usage_limit_recovery_cancelled_turn_id, usage_limit_recovery_last_reset_at
      ) VALUES ('main-upgrade', 'project', 'Keep this', '2026-10-31', '2026-10-31',
        '{"id":"recovery-sentinel"}', '{"turnId":"turn-sentinel"}',
        'cancelled-sentinel', 'turn-sentinel', 'reset-sentinel')`;
      const read = () => sql`SELECT title, usage_limit_recovery_json,
        usage_limit_recovery_source_json, usage_limit_recovery_cancelled_at,
        usage_limit_recovery_cancelled_turn_id, usage_limit_recovery_last_reset_at
        FROM projection_threads WHERE thread_id = 'main-upgrade'`;
      const before = yield* read();

      const executed = yield* runMigrations();
      assert.deepStrictEqual(
        executed.map(([id]) => id),
        migrationEntries.filter(([id]) => id >= 136).map(([id]) => id),
      );
      assert.deepStrictEqual(yield* read(), before);
      assert.deepStrictEqual(
        (yield* trackerRows(sql)).map((row) => [row.migration_id, row.name]),
        migrationEntries.map(([id, name]) => [id, name]),
      );
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("leaves a healthy tracker alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations();
      assert.include(
        yield* tableColumnNames(sql, "projection_turns"),
        "started_without_git_workspace",
      );
      const executed = yield* runMigrations();
      assert.lengthOf(executed, 0);

      const rows = yield* trackerRows(sql);
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name]),
        migrationEntries.map(([id, name]) => [id, name]),
      );
    }),
  );

  it.effect("canonicalizes migration 32 when the preceding lineage is exact", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations();
      yield* sql`
        UPDATE effect_sql_migrations
        SET name = 'PreviousMigration32Name'
        WHERE migration_id = 32
      `;

      const executed = yield* runMigrations();
      assert.lengthOf(executed, 0);
      const rows = yield* trackerRows(sql);
      assert.strictEqual(
        rows.find((row) => row.migration_id === 32)?.name,
        "ReconcileImportedSchemaLineage",
      );
    }),
  );

  it.effect("refuses writable migration startup for a newer Synara schema", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations();
      const futureId = Math.max(...migrationEntries.map(([id]) => id)) + 1;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${futureId}, 'FutureSynaraMigration')
      `;

      const rowsBefore = yield* trackerRows(sql);
      const error = yield* Effect.flip(runMigrations());
      assert.instanceOf(error, MigrationSchemaTooNewError);
      assert.strictEqual(error.databaseMigrationId, futureId);
      assert.strictEqual(error.latestSupportedMigrationId, futureId - 1);

      const rows = yield* trackerRows(sql);
      assert.deepStrictEqual(rows, rowsBefore);

      // The suite shares one in-memory database through the layer.
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${futureId}`;
    }),
  );

  it.effect("refuses to run when the divergence is inside the shared lineage prefix", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations();
      yield* sql`
        UPDATE effect_sql_migrations
        SET name = 'NotAKnownLineage'
        WHERE migration_id = 5
      `;
      const rowsBefore = yield* trackerRows(sql);

      const error = yield* Effect.flip(runMigrations());
      assert.strictEqual(error._tag, "MigrationLineageError");

      // Nothing was deleted on the unrecognized database.
      const rowsAfter = yield* trackerRows(sql);
      assert.deepStrictEqual(rowsAfter, rowsBefore);
    }),
  );

  it.effect("continues when provider instance columns were partially migrated", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 132 });
      const now = new Date().toISOString();
      yield* sql`
        ALTER TABLE projection_thread_sessions
        ADD COLUMN provider_instance_id TEXT
      `;
      yield* sql`
        ALTER TABLE provider_session_runtime
        ADD COLUMN provider_instance_id TEXT
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          env_mode,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-codex-work',
          'project-provider-instance',
          'Work Account Thread',
          ${JSON.stringify({ instanceId: "codex_work", model: "gpt-5.4" })},
          'full-access',
          'default',
          'local',
          ${now},
          ${now},
          NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_instance_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-codex-work',
            'running',
            'codex',
            NULL,
            'full-access',
            NULL,
            NULL,
            ${now}
          ),
          (
            'thread-no-model-selection',
            'running',
            'codex',
            NULL,
            'full-access',
            NULL,
            NULL,
            ${now}
          )
      `;
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          provider_instance_id,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json
        )
        VALUES
          (
            'thread-codex-work',
            'codex',
            NULL,
            'codex',
            'full-access',
            'running',
            ${now},
            NULL,
            ${JSON.stringify({ modelSelection: { instanceId: "codex_bound", model: "gpt-5.4" } })}
          ),
          (
            'runtime-codex-work',
            'codex',
            NULL,
            'codex',
            'full-access',
            'running',
            ${now},
            NULL,
            ${JSON.stringify({ modelSelection: { instanceId: "codex_work", model: "gpt-5.4" } })}
          ),
          (
            'runtime-no-instance',
            'codex',
            NULL,
            'codex',
            'full-access',
            'running',
            ${now},
            NULL,
            ${JSON.stringify({})}
          )
      `;

      const executed = yield* runMigrations({ toMigrationInclusive: 134 });
      assert.deepStrictEqual(
        executed.map(([id]) => id),
        [133, 134],
      );

      const projectionSessionColumns = yield* tableColumnNames(sql, "projection_thread_sessions");
      const runtimeColumns = yield* tableColumnNames(sql, "provider_session_runtime");
      assert.include(projectionSessionColumns, "provider_instance_id");
      assert.include(runtimeColumns, "provider_instance_id");

      const projectionSessionIndexes = yield* tableIndexNames(sql, "projection_thread_sessions");
      const runtimeIndexes = yield* tableIndexNames(sql, "provider_session_runtime");
      assert.include(projectionSessionIndexes, "idx_projection_thread_sessions_provider_instance");
      assert.include(runtimeIndexes, "idx_provider_session_runtime_provider_instance");

      const projectionRows = yield* sql<{
        readonly threadId: string;
        readonly providerInstanceId: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          provider_instance_id AS "providerInstanceId"
        FROM projection_thread_sessions
        WHERE thread_id IN ('thread-codex-work', 'thread-no-model-selection')
        ORDER BY thread_id ASC
      `;
      assert.deepStrictEqual(projectionRows, [
        { threadId: "thread-codex-work", providerInstanceId: "codex_bound" },
        { threadId: "thread-no-model-selection", providerInstanceId: "codex" },
      ]);

      const runtimeRows = yield* sql<{
        readonly threadId: string;
        readonly providerInstanceId: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          provider_instance_id AS "providerInstanceId"
        FROM provider_session_runtime
        WHERE thread_id IN ('runtime-codex-work', 'runtime-no-instance', 'thread-codex-work')
        ORDER BY thread_id ASC
      `;
      assert.deepStrictEqual(runtimeRows, [
        { threadId: "runtime-codex-work", providerInstanceId: "codex_work" },
        { threadId: "runtime-no-instance", providerInstanceId: "codex" },
        { threadId: "thread-codex-work", providerInstanceId: "codex_bound" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("backfills provider instances without parsing malformed legacy JSON", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();

      yield* runMigrations({ toMigrationInclusive: 132 });
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          env_mode,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES
          (
            'thread-malformed-runtime',
            'project-provider-instance',
            'Malformed Legacy Runtime',
            'not-json',
            'full-access',
            'default',
            'local',
            ${now},
            ${now},
            NULL
          ),
          (
            'thread-invalid-instance',
            'project-provider-instance',
            'Invalid Legacy Instance',
            ${JSON.stringify({ instanceId: "invalid instance!", model: "gpt-5.4" })},
            'full-access',
            'default',
            'local',
            ${now},
            ${now},
            NULL
          )
      `;
      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES
          (
            'thread-malformed-runtime',
            'stopped',
            'codex',
            'full-access',
            NULL,
            NULL,
            ${now}
          ),
          (
            'thread-invalid-instance',
            'stopped',
            'codex',
            'full-access',
            NULL,
            NULL,
            ${now}
          )
      `;
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id,
          provider_name,
          adapter_key,
          runtime_mode,
          status,
          last_seen_at,
          resume_cursor_json,
          runtime_payload_json
        )
        VALUES
          (
            'thread-malformed-runtime',
            'codex',
            'codex',
            'full-access',
            'stopped',
            ${now},
            NULL,
            'not-json'
          ),
          (
            'thread-invalid-instance',
            'codex',
            'codex',
            'full-access',
            'stopped',
            ${now},
            NULL,
            ${JSON.stringify({
              providerInstanceId: "also invalid!",
              modelSelection: { instanceId: "invalid instance!", model: "gpt-5.4" },
            })}
          )
      `;

      yield* runMigrations({ toMigrationInclusive: 134 });

      const [projectionSession] = yield* sql<{
        readonly providerInstanceId: string | null;
      }>`
        SELECT provider_instance_id AS "providerInstanceId"
        FROM projection_thread_sessions
        WHERE thread_id = 'thread-malformed-runtime'
      `;
      const [runtime] = yield* sql<{
        readonly providerInstanceId: string | null;
        readonly runtimePayloadJson: string | null;
      }>`
        SELECT
          provider_instance_id AS "providerInstanceId",
          runtime_payload_json AS "runtimePayloadJson"
        FROM provider_session_runtime
        WHERE thread_id = 'thread-malformed-runtime'
      `;

      assert.deepStrictEqual(projectionSession, { providerInstanceId: "codex" });
      assert.deepStrictEqual(runtime, {
        providerInstanceId: "codex",
        runtimePayloadJson: "not-json",
      });

      const [invalidProjectionSession] = yield* sql<{
        readonly providerInstanceId: string | null;
      }>`
        SELECT provider_instance_id AS "providerInstanceId"
        FROM projection_thread_sessions
        WHERE thread_id = 'thread-invalid-instance'
      `;
      const [invalidRuntime] = yield* sql<{
        readonly providerInstanceId: string | null;
      }>`
        SELECT provider_instance_id AS "providerInstanceId"
        FROM provider_session_runtime
        WHERE thread_id = 'thread-invalid-instance'
      `;

      assert.deepStrictEqual(invalidProjectionSession, { providerInstanceId: "codex" });
      assert.deepStrictEqual(invalidRuntime, { providerInstanceId: "codex" });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
});

const providerDeliveryCutoverLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

providerDeliveryCutoverLayer(
  "registered DurableProviderCommandDelivery cutover migration",
  (it) => {
    it.effect("initializes at the event high-water mark when cutover explicitly runs", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 53 });
        const now = new Date().toISOString();

        const inserted = yield* sql<{ readonly sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          'evt-before-durable-delivery', 'thread', 'thread-before-durable-delivery', 0,
          'thread.turn-start-requested', ${now}, 'cmd-before-durable-delivery',
          NULL, NULL, 'user', '{"threadId":"thread-before-durable-delivery"}', '{}'
        )
        RETURNING sequence
      `;

        yield* DurableProviderCommandDeliveryMigration;
        const rows = yield* sql<{ readonly lastAckedSequence: number }>`
        SELECT last_acked_sequence AS "lastAckedSequence"
        FROM orchestration_consumer_state
        WHERE consumer_name = 'provider-command-reactor.v1'
      `;
        assert.strictEqual(rows[0]?.lastAckedSequence, inserted[0]?.sequence);

        yield* DurableProviderCommandDeliveryMigration;
        const idempotentRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM orchestration_consumer_state
        WHERE consumer_name = 'provider-command-reactor.v1'
      `;
        assert.strictEqual(idempotentRows[0]?.count, 1);
      }),
    );
  },
);

const managedAttachmentsFreshLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

managedAttachmentsFreshLayer("managed attachment migration on a fresh database", (it) => {
  it.effect("reserves legacy migration 54 and creates the managed ledger on a fresh database", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const executed = yield* runMigrations();
      assert.deepInclude(executed, [54, "DurableProviderCommandDelivery"]);
      assert.deepInclude(executed, [55, "ManagedAttachments"]);
      assert.deepInclude(executed, [64, "DurableProviderCommandDeliveryCutover"]);
      assert.deepInclude(executed, [65, "DurableQueuedTurnPromotions"]);
      assert.deepInclude(executed, [66, "DurableProviderRuntimeEvents"]);
      assert.deepInclude(executed, [67, "ProviderDeliveryReconciliation"]);
      assert.deepInclude(executed, [79, "Spaces"]);
      assert.deepInclude(executed, [123, "ProjectionThreadsGoalBlockStreak"]);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('managed_attachment_blobs', 'managed_attachment_cleanup_jobs')
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((row) => row.name),
        ["managed_attachment_blobs", "managed_attachment_cleanup_jobs"],
      );

      const providerDeliveryTables = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count
        FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('orchestration_consumer_state', 'orchestration_event_deliveries')
      `;
      assert.strictEqual(providerDeliveryTables[0]?.count, 2);
    }),
  );
});

const managedAttachmentsLegacyLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

managedAttachmentsLegacyLayer("managed attachment migration after private migration 54", (it) => {
  it.effect("keeps a private database that already recorded old migration 54 compatible", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 53 });
      yield* DurableProviderCommandDeliveryMigration;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (54, 'DurableProviderCommandDelivery')
      `;

      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [55, "ManagedAttachments"],
        [56, "CommandReceiptFingerprints"],
        [57, "ThreadScopedProjectionMessageIdentity"],
        [58, "ThreadScopedPendingApprovalIdentity"],
        [59, "ProviderSessionLifecycleGeneration"],
        [60, "PendingApprovalLifecycleGeneration"],
        [61, "PendingApprovalSettlementState"],
        [62, "PendingInteractionSettlementParity"],
        [63, "ProjectionMessageCausalSequence"],
        [64, "DurableProviderCommandDeliveryCutover"],
        [65, "DurableQueuedTurnPromotions"],
        [66, "DurableProviderRuntimeEvents"],
        [67, "ProviderDeliveryReconciliation"],
        [68, "GitHandoffOperations"],
        [69, "ProjectPullRequestPins"],
        [70, "AgentGatewayOperations"],
        [71, "ProjectionThreadsGatewayProvenance"],
        [72, "AgentGatewayOperationRetention"],
        [73, "OperationalDiagnostics"],
        [74, "ExternalMcpIntegrations"],
        [75, "ExternalMcpActiveCapacity"],
        [76, "ExternalMcpHardening"],
        [77, "ExternalMcpCompensatingCapacity"],
        [78, "ExternalMcpLiveTurnCapacity"],
        [79, "Spaces"],
        [80, "ExternalMcpProjectScope"],
        [81, "AutomationProposals"],
        [82, "AutomationMemory"],
        [83, "AutomationHeartbeatEligibility"],
        [84, "AutomationNotificationPolicy"],
        [85, "AutomationSettings"],
        [86, "NormalizeStudioThreadWorkspaces"],
        [87, "DropUnusedOrchestrationEventIndexes"],
        [88, "ProjectionThreadsSettledAt"],
        [89, "RecoverRetentionHiddenThreads"],
        [90, "ProjectionThreadMessageTextSegments"],
        [91, "AutomationFailureTolerance"],
        [92, "BackfillAutomationRunThreadSource"],
        [93, "BackfillMaxIterationsDisabledReason"],
        [94, "ProjectionThreadsGoal"],
        [95, "ProjectionThreadsGoalTiming"],
        [96, "ProjectionThreadsGoalAchievements"],
        [97, "ProjectionThreadsSidechatLifecycle"],
        [98, "MigrateKiloToOpenCode"],
        [99, "InvalidateProjectionThreadsCursor"],
        [100, "MessageTextChunks"],
        [101, "RemoveTranscriptMarkers"],
        [102, "ProjectionThreadMessagesTurnBoundary"],
        [103, "ClaudeTokenAccounting"],
        [104, "RecoverCodexThreadProfiles"],
        [105, "AsyncUserInput"],
        [106, "Mind"],
        [107, "MindRuntimeIntegrity"],
        [108, "MindTextRevisions"],
        [109, "MindProfiles"],
        [110, "MindProjectionDecoupling"],
        [111, "PendingAsyncUserInputIndex"],
        [112, "ProfileStatsDeletedCosts"],
        [113, "ProfileStatsDeletedTokenPricing"],
        [114, "ProjectionThreadsClaudeCacheReview"],
        [115, "ProjectImportOrigins"],
        [116, "ProjectionThreadsHumanMessage"],
        [117, "GatewayCompletions"],
        [118, "GatewayWaits"],
        [119, "AwaitedDispatches"],
        [120, "CoordinatorQuestions"],
        [121, "BackfillClaudeNativeSubagentEffort"],
        [122, "QueuedSteerReplacementTurns"],
        [123, "ProjectionThreadsGoalBlockStreak"],
        [124, "ProjectAgent"],
        [125, "Groups"],
        [126, "GroupLibraryHosting"],
        [127, "CoordinatorAppearance"],
        [128, "ProjectAgentWakeCursor"],
        [129, "ProjectAgentLifecycle"],
        [130, "ProjectAgentManagedWorkers"],
        [131, "ProjectAgentWorkerRecovery"],
        [132, "WorkerMonitoringLiveness"],
        [133, "ProjectionThreadSessionProviderInstance"],
        [134, "ProviderSessionRuntimeInstanceId"],
        [135, "ProfileStatsDeletedProviderInstances"],
        [136, "ClearAutomationDefinitionProviderOptions"],
        [137, "ClearAutomationRunProviderOptions"],
        [138, "ScrubOrchestrationEventProviderOptions"],
        [139, "ProjectionTurnsPendingMessageIndex"],
        [140, "Todos"],
        [141, "ProjectionThreadsSidechatContext"],
        [142, "ProjectImportHistory"],
        [143, "HubWork"],
        [144, "ProjectionThreadsSnooze"],
        [145, "PullRequestAutoFix"],
        [146, "OrchestrationEventsForeignThreadIndex"],
        [147, "OrchestrationThreadTitleIndex"],
        [148, "ProjectionActivityReadIndexes"],
        [149, "ProjectSourceFolders"],
        [150, "ExternalMcpTurnCapacityRecovery"],
        [151, "ProjectionTurnsWorkspaceInitialization"],
        [152, "ProjectionThreadsForkSourceMessage"],
        [153, "ProjectionMessageTurnActivityIndex"],
        [154, "AccountUsageSync"],
        [155, "AccountUsageSyncIdentity"],
        [156, "RemoteDeviceTrust"],
        [157, "RemoteConnectionPreferences"],
        [158, "RemoteAccessControls"],
        [159, "ProjectionThreadsUsageLimitRecovery"],
        [160, "AuthAccessOrigin"],
        [161, "ProjectAgentConnectorGrants"],
        [162, "UsageAnalyticsDeletedTokens"],
        [163, "ProjectionThreadsPullRequestLinks"],
        [164, "ProjectionThreadSessionSteering"],
        [165, "AgentGatewayOperationWaves"],
        [166, "DropRedundantThreadMessageCreatedIndex"],
        [167, "PullRequestWatchAutoArchive"],
        [168, "AgentGatewayNotices"],
        [169, "ProjectAgentDeliveryAttempts"],
        [170, "BackfillClaudeNativeSubagentEffortModelUpdate"],
        [171, "ProjectionThreadsTrapFastMode"],
        [173, "ExternalMcpPushDestinations"],
        [174, "ExternalMcpBotBindings"],
        [175, "TodoMissions"],
        [177, "ProjectionThreadsOrchestra"],
        [178, "ProjectAgentProposals"],
        [179, "DecisionResolvers"],
        [182, "ExternalMcpPushOutbox"],
        [183, "ThreadRestartContinuations"],
        [184, "DecisionRequestOutcome"],
        [187, "ManagedAttachmentThumbnailQuota"],
        [188, "SynMate"],
        [189, "SynMateMessageState"],
        [190, "SynMateApprovalRules"],
        [191, "InboxChatRecaps"],
        [192, "ImportedScopedAuth"],
        [193, "ArchivedAntigravityUsageIdentity"],
        [194, "AutomationWatchGate"],
        [195, "MateMemoryCapture"],
        [196, "ShellSnapshotRevision"],
        [197, "MateParallelTasks"],
      ]);

      const tracker = yield* trackerRows(sql);
      assert.deepStrictEqual(
        tracker.filter((row) => row.migration_id >= 55),
        [
          { migration_id: 55, name: "ManagedAttachments" },
          { migration_id: 56, name: "CommandReceiptFingerprints" },
          { migration_id: 57, name: "ThreadScopedProjectionMessageIdentity" },
          { migration_id: 58, name: "ThreadScopedPendingApprovalIdentity" },
          { migration_id: 59, name: "ProviderSessionLifecycleGeneration" },
          { migration_id: 60, name: "PendingApprovalLifecycleGeneration" },
          { migration_id: 61, name: "PendingApprovalSettlementState" },
          { migration_id: 62, name: "PendingInteractionSettlementParity" },
          { migration_id: 63, name: "ProjectionMessageCausalSequence" },
          { migration_id: 64, name: "DurableProviderCommandDeliveryCutover" },
          { migration_id: 65, name: "DurableQueuedTurnPromotions" },
          { migration_id: 66, name: "DurableProviderRuntimeEvents" },
          { migration_id: 67, name: "ProviderDeliveryReconciliation" },
          { migration_id: 68, name: "GitHandoffOperations" },
          { migration_id: 69, name: "ProjectPullRequestPins" },
          { migration_id: 70, name: "AgentGatewayOperations" },
          { migration_id: 71, name: "ProjectionThreadsGatewayProvenance" },
          { migration_id: 72, name: "AgentGatewayOperationRetention" },
          { migration_id: 73, name: "OperationalDiagnostics" },
          { migration_id: 74, name: "ExternalMcpIntegrations" },
          { migration_id: 75, name: "ExternalMcpActiveCapacity" },
          { migration_id: 76, name: "ExternalMcpHardening" },
          { migration_id: 77, name: "ExternalMcpCompensatingCapacity" },
          { migration_id: 78, name: "ExternalMcpLiveTurnCapacity" },
          { migration_id: 79, name: "Spaces" },
          { migration_id: 80, name: "ExternalMcpProjectScope" },
          { migration_id: 81, name: "AutomationProposals" },
          { migration_id: 82, name: "AutomationMemory" },
          { migration_id: 83, name: "AutomationHeartbeatEligibility" },
          { migration_id: 84, name: "AutomationNotificationPolicy" },
          { migration_id: 85, name: "AutomationSettings" },
          { migration_id: 86, name: "NormalizeStudioThreadWorkspaces" },
          { migration_id: 87, name: "DropUnusedOrchestrationEventIndexes" },
          { migration_id: 88, name: "ProjectionThreadsSettledAt" },
          { migration_id: 89, name: "RecoverRetentionHiddenThreads" },
          { migration_id: 90, name: "ProjectionThreadMessageTextSegments" },
          { migration_id: 91, name: "AutomationFailureTolerance" },
          { migration_id: 92, name: "BackfillAutomationRunThreadSource" },
          { migration_id: 93, name: "BackfillMaxIterationsDisabledReason" },
          { migration_id: 94, name: "ProjectionThreadsGoal" },
          { migration_id: 95, name: "ProjectionThreadsGoalTiming" },
          { migration_id: 96, name: "ProjectionThreadsGoalAchievements" },
          { migration_id: 97, name: "ProjectionThreadsSidechatLifecycle" },
          { migration_id: 98, name: "MigrateKiloToOpenCode" },
          { migration_id: 99, name: "InvalidateProjectionThreadsCursor" },
          { migration_id: 100, name: "MessageTextChunks" },
          { migration_id: 101, name: "RemoveTranscriptMarkers" },
          { migration_id: 102, name: "ProjectionThreadMessagesTurnBoundary" },
          { migration_id: 103, name: "ClaudeTokenAccounting" },
          { migration_id: 104, name: "RecoverCodexThreadProfiles" },
          { migration_id: 105, name: "AsyncUserInput" },
          { migration_id: 106, name: "Mind" },
          { migration_id: 107, name: "MindRuntimeIntegrity" },
          { migration_id: 108, name: "MindTextRevisions" },
          { migration_id: 109, name: "MindProfiles" },
          { migration_id: 110, name: "MindProjectionDecoupling" },
          { migration_id: 111, name: "PendingAsyncUserInputIndex" },
          { migration_id: 112, name: "ProfileStatsDeletedCosts" },
          { migration_id: 113, name: "ProfileStatsDeletedTokenPricing" },
          { migration_id: 114, name: "ProjectionThreadsClaudeCacheReview" },
          { migration_id: 115, name: "ProjectImportOrigins" },
          { migration_id: 116, name: "ProjectionThreadsHumanMessage" },
          { migration_id: 117, name: "GatewayCompletions" },
          { migration_id: 118, name: "GatewayWaits" },
          { migration_id: 119, name: "AwaitedDispatches" },
          { migration_id: 120, name: "CoordinatorQuestions" },
          { migration_id: 121, name: "BackfillClaudeNativeSubagentEffort" },
          { migration_id: 122, name: "QueuedSteerReplacementTurns" },
          { migration_id: 123, name: "ProjectionThreadsGoalBlockStreak" },
          { migration_id: 124, name: "ProjectAgent" },
          { migration_id: 125, name: "Groups" },
          { migration_id: 126, name: "GroupLibraryHosting" },
          { migration_id: 127, name: "CoordinatorAppearance" },
          { migration_id: 128, name: "ProjectAgentWakeCursor" },
          { migration_id: 129, name: "ProjectAgentLifecycle" },
          { migration_id: 130, name: "ProjectAgentManagedWorkers" },
          { migration_id: 131, name: "ProjectAgentWorkerRecovery" },
          { migration_id: 132, name: "WorkerMonitoringLiveness" },
          { migration_id: 133, name: "ProjectionThreadSessionProviderInstance" },
          { migration_id: 134, name: "ProviderSessionRuntimeInstanceId" },
          { migration_id: 135, name: "ProfileStatsDeletedProviderInstances" },
          { migration_id: 136, name: "ClearAutomationDefinitionProviderOptions" },
          { migration_id: 137, name: "ClearAutomationRunProviderOptions" },
          { migration_id: 138, name: "ScrubOrchestrationEventProviderOptions" },
          { migration_id: 139, name: "ProjectionTurnsPendingMessageIndex" },
          { migration_id: 140, name: "Todos" },
          { migration_id: 141, name: "ProjectionThreadsSidechatContext" },
          { migration_id: 142, name: "ProjectImportHistory" },
          { migration_id: 143, name: "HubWork" },
          { migration_id: 144, name: "ProjectionThreadsSnooze" },
          { migration_id: 145, name: "PullRequestAutoFix" },
          { migration_id: 146, name: "OrchestrationEventsForeignThreadIndex" },
          { migration_id: 147, name: "OrchestrationThreadTitleIndex" },
          { migration_id: 148, name: "ProjectionActivityReadIndexes" },
          { migration_id: 149, name: "ProjectSourceFolders" },
          { migration_id: 150, name: "ExternalMcpTurnCapacityRecovery" },
          { migration_id: 151, name: "ProjectionTurnsWorkspaceInitialization" },
          { migration_id: 152, name: "ProjectionThreadsForkSourceMessage" },
          { migration_id: 153, name: "ProjectionMessageTurnActivityIndex" },
          { migration_id: 154, name: "AccountUsageSync" },
          { migration_id: 155, name: "AccountUsageSyncIdentity" },
          { migration_id: 156, name: "RemoteDeviceTrust" },
          { migration_id: 157, name: "RemoteConnectionPreferences" },
          { migration_id: 158, name: "RemoteAccessControls" },
          { migration_id: 159, name: "ProjectionThreadsUsageLimitRecovery" },
          { migration_id: 160, name: "AuthAccessOrigin" },
          { migration_id: 161, name: "ProjectAgentConnectorGrants" },
          { migration_id: 162, name: "UsageAnalyticsDeletedTokens" },
          { migration_id: 163, name: "ProjectionThreadsPullRequestLinks" },
          { migration_id: 164, name: "ProjectionThreadSessionSteering" },
          { migration_id: 165, name: "AgentGatewayOperationWaves" },
          { migration_id: 166, name: "DropRedundantThreadMessageCreatedIndex" },
          { migration_id: 167, name: "PullRequestWatchAutoArchive" },
          { migration_id: 168, name: "AgentGatewayNotices" },
          { migration_id: 169, name: "ProjectAgentDeliveryAttempts" },
          { migration_id: 170, name: "BackfillClaudeNativeSubagentEffortModelUpdate" },
          { migration_id: 171, name: "ProjectionThreadsTrapFastMode" },
          { migration_id: 173, name: "ExternalMcpPushDestinations" },
          { migration_id: 174, name: "ExternalMcpBotBindings" },
          { migration_id: 175, name: "TodoMissions" },
          { migration_id: 177, name: "ProjectionThreadsOrchestra" },
          { migration_id: 178, name: "ProjectAgentProposals" },
          { migration_id: 179, name: "DecisionResolvers" },
          { migration_id: 182, name: "ExternalMcpPushOutbox" },
          { migration_id: 183, name: "ThreadRestartContinuations" },
          { migration_id: 184, name: "DecisionRequestOutcome" },
          { migration_id: 187, name: "ManagedAttachmentThumbnailQuota" },
          { migration_id: 188, name: "SynMate" },
          { migration_id: 189, name: "SynMateMessageState" },
          { migration_id: 190, name: "SynMateApprovalRules" },
          { migration_id: 191, name: "InboxChatRecaps" },
          { migration_id: 192, name: "ImportedScopedAuth" },
          { migration_id: 193, name: "ArchivedAntigravityUsageIdentity" },
          { migration_id: 194, name: "AutomationWatchGate" },
          { migration_id: 195, name: "MateMemoryCapture" },
          { migration_id: 196, name: "ShellSnapshotRevision" },
          { migration_id: 197, name: "MateParallelTasks" },
        ],
      );
      const groupConfigColumns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('project_agent_configs')
      `;
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "goal",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "icon",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "auto_memory_enabled",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "connector_ids_json",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "library_path",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "library_remote_url",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "library_push_on_change",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "coordinator_icon",
      );
      assert.include(
        groupConfigColumns.map((row) => row.name),
        "coordinator_color",
      );
      const linkedTables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_agent_linked_projects'
      `;
      assert.equal(linkedTables.length, 1);
      const preserved = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_consumer_state
      `;
      assert.strictEqual(preserved[0]?.count, 1);
    }),
  );
});

const agentGatewayRetentionLegacyLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

agentGatewayRetentionLegacyLayer(
  "agent gateway retention migration after legacy migration 71",
  (it) => {
    it.effect("adds caller purge tracking without losing legacy operation rows", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 69 });
        yield* sql`
        CREATE TABLE agent_gateway_operations (
          operation_id TEXT PRIMARY KEY,
          caller_thread_id TEXT NOT NULL,
          caller_turn_id TEXT NOT NULL,
          operation_kind TEXT NOT NULL CHECK (operation_kind IN ('create_threads')),
          request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 256),
          fingerprint TEXT NOT NULL,
          requested_count INTEGER NOT NULL CHECK (requested_count BETWEEN 1 AND 20),
          plan_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('reserved', 'dispatching', 'completed', 'failed', 'compensating')
          ),
          result_json TEXT,
          error_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (caller_thread_id, caller_turn_id, operation_kind)
        )
      `;
        yield* sql`
        CREATE INDEX idx_agent_gateway_operations_status
        ON agent_gateway_operations (status, updated_at)
      `;
        yield* ProjectionThreadsGatewayProvenanceMigration;
        yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES
          (70, 'AgentGatewayOperations'),
          (71, 'ProjectionThreadsGatewayProvenance')
      `;
        yield* sql`
        INSERT INTO agent_gateway_operations (
          operation_id, caller_thread_id, caller_turn_id, operation_kind,
          request_id, fingerprint, requested_count, plan_json, status,
          result_json, error_json, created_at, updated_at
        ) VALUES (
          'legacy-operation', 'legacy-thread', 'legacy-turn', 'create_threads',
          'legacy-request', 'legacy-fingerprint', 1, '[{"legacy":true}]', 'dispatching',
          NULL, NULL, '2026-07-18T00:00:00.000Z', '2026-07-18T00:00:00.000Z'
        )
      `;

        const executed = yield* runMigrations();
        assert.deepStrictEqual(executed, [
          [72, "AgentGatewayOperationRetention"],
          [73, "OperationalDiagnostics"],
          [74, "ExternalMcpIntegrations"],
          [75, "ExternalMcpActiveCapacity"],
          [76, "ExternalMcpHardening"],
          [77, "ExternalMcpCompensatingCapacity"],
          [78, "ExternalMcpLiveTurnCapacity"],
          [79, "Spaces"],
          [80, "ExternalMcpProjectScope"],
          [81, "AutomationProposals"],
          [82, "AutomationMemory"],
          [83, "AutomationHeartbeatEligibility"],
          [84, "AutomationNotificationPolicy"],
          [85, "AutomationSettings"],
          [86, "NormalizeStudioThreadWorkspaces"],
          [87, "DropUnusedOrchestrationEventIndexes"],
          [88, "ProjectionThreadsSettledAt"],
          [89, "RecoverRetentionHiddenThreads"],
          [90, "ProjectionThreadMessageTextSegments"],
          [91, "AutomationFailureTolerance"],
          [92, "BackfillAutomationRunThreadSource"],
          [93, "BackfillMaxIterationsDisabledReason"],
          [94, "ProjectionThreadsGoal"],
          [95, "ProjectionThreadsGoalTiming"],
          [96, "ProjectionThreadsGoalAchievements"],
          [97, "ProjectionThreadsSidechatLifecycle"],
          [98, "MigrateKiloToOpenCode"],
          [99, "InvalidateProjectionThreadsCursor"],
          [100, "MessageTextChunks"],
          [101, "RemoveTranscriptMarkers"],
          [102, "ProjectionThreadMessagesTurnBoundary"],
          [103, "ClaudeTokenAccounting"],
          [104, "RecoverCodexThreadProfiles"],
          [105, "AsyncUserInput"],
          [106, "Mind"],
          [107, "MindRuntimeIntegrity"],
          [108, "MindTextRevisions"],
          [109, "MindProfiles"],
          [110, "MindProjectionDecoupling"],
          [111, "PendingAsyncUserInputIndex"],
          [112, "ProfileStatsDeletedCosts"],
          [113, "ProfileStatsDeletedTokenPricing"],
          [114, "ProjectionThreadsClaudeCacheReview"],
          [115, "ProjectImportOrigins"],
          [116, "ProjectionThreadsHumanMessage"],
          [117, "GatewayCompletions"],
          [118, "GatewayWaits"],
          [119, "AwaitedDispatches"],
          [120, "CoordinatorQuestions"],
          [121, "BackfillClaudeNativeSubagentEffort"],
          [122, "QueuedSteerReplacementTurns"],
          [123, "ProjectionThreadsGoalBlockStreak"],
          [124, "ProjectAgent"],
          [125, "Groups"],
          [126, "GroupLibraryHosting"],
          [127, "CoordinatorAppearance"],
          [128, "ProjectAgentWakeCursor"],
          [129, "ProjectAgentLifecycle"],
          [130, "ProjectAgentManagedWorkers"],
          [131, "ProjectAgentWorkerRecovery"],
          [132, "WorkerMonitoringLiveness"],
          [133, "ProjectionThreadSessionProviderInstance"],
          [134, "ProviderSessionRuntimeInstanceId"],
          [135, "ProfileStatsDeletedProviderInstances"],
          [136, "ClearAutomationDefinitionProviderOptions"],
          [137, "ClearAutomationRunProviderOptions"],
          [138, "ScrubOrchestrationEventProviderOptions"],
          [139, "ProjectionTurnsPendingMessageIndex"],
          [140, "Todos"],
          [141, "ProjectionThreadsSidechatContext"],
          [142, "ProjectImportHistory"],
          [143, "HubWork"],
          [144, "ProjectionThreadsSnooze"],
          [145, "PullRequestAutoFix"],
          [146, "OrchestrationEventsForeignThreadIndex"],
          [147, "OrchestrationThreadTitleIndex"],
          [148, "ProjectionActivityReadIndexes"],
          [149, "ProjectSourceFolders"],
          [150, "ExternalMcpTurnCapacityRecovery"],
          [151, "ProjectionTurnsWorkspaceInitialization"],
          [152, "ProjectionThreadsForkSourceMessage"],
          [153, "ProjectionMessageTurnActivityIndex"],
          [154, "AccountUsageSync"],
          [155, "AccountUsageSyncIdentity"],
          [156, "RemoteDeviceTrust"],
          [157, "RemoteConnectionPreferences"],
          [158, "RemoteAccessControls"],
          [159, "ProjectionThreadsUsageLimitRecovery"],
          [160, "AuthAccessOrigin"],
          [161, "ProjectAgentConnectorGrants"],
          [162, "UsageAnalyticsDeletedTokens"],
          [163, "ProjectionThreadsPullRequestLinks"],
          [164, "ProjectionThreadSessionSteering"],
          [165, "AgentGatewayOperationWaves"],
          [166, "DropRedundantThreadMessageCreatedIndex"],
          [167, "PullRequestWatchAutoArchive"],
          [168, "AgentGatewayNotices"],
          [169, "ProjectAgentDeliveryAttempts"],
          [170, "BackfillClaudeNativeSubagentEffortModelUpdate"],
          [171, "ProjectionThreadsTrapFastMode"],
          [173, "ExternalMcpPushDestinations"],
          [174, "ExternalMcpBotBindings"],
          [175, "TodoMissions"],
          [177, "ProjectionThreadsOrchestra"],
          [178, "ProjectAgentProposals"],
          [179, "DecisionResolvers"],
          [182, "ExternalMcpPushOutbox"],
          [183, "ThreadRestartContinuations"],
          [184, "DecisionRequestOutcome"],
          [187, "ManagedAttachmentThumbnailQuota"],
          [188, "SynMate"],
          [189, "SynMateMessageState"],
          [190, "SynMateApprovalRules"],
          [191, "InboxChatRecaps"],
          [192, "ImportedScopedAuth"],
          [193, "ArchivedAntigravityUsageIdentity"],
          [194, "AutomationWatchGate"],
          [195, "MateMemoryCapture"],
          [196, "ShellSnapshotRevision"],
          [197, "MateParallelTasks"],
        ]);

        const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('agent_gateway_operations')
      `;
        assert.include(
          columns.map(({ name }) => name),
          "caller_purged_at",
        );
        const rows = yield* sql<{
          readonly operationId: string;
          readonly callerThreadId: string;
          readonly callerTurnId: string;
          readonly planJson: string;
          readonly status: string;
          readonly callerPurgedAt: string | null;
        }>`
        SELECT
          operation_id AS "operationId", caller_thread_id AS "callerThreadId",
          caller_turn_id AS "callerTurnId", plan_json AS "planJson", status,
          caller_purged_at AS "callerPurgedAt"
        FROM agent_gateway_operations
      `;
        assert.deepStrictEqual(rows, [
          {
            operationId: "legacy-operation",
            callerThreadId: "legacy-thread",
            callerTurnId: "legacy-turn",
            planJson: '[{"legacy":true}]',
            status: "dispatching",
            callerPurgedAt: null,
          },
        ]);
      }),
    );
  },
);

const spacesMigrationCollisionLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

spacesMigrationCollisionLayer("Spaces migration after the private migration 70 collision", (it) => {
  it.effect("reconciles the tracker and preserves pre-existing Spaces data", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 69 });

      // Private builds of the original Spaces branch claimed migration 70 before
      // current main assigned that ID to AgentGatewayOperations.
      yield* SpacesMigration;
      yield* sql`
        INSERT INTO projection_spaces (
          space_id, name, icon, sort_order, created_at, updated_at, deleted_at
        ) VALUES (
          'space-private-70', 'Private Space', 'bag', 0,
          '2026-07-17T00:00:00.000Z', '2026-07-17T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (70, 'Spaces')
      `;

      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [70, "AgentGatewayOperations"],
        [71, "ProjectionThreadsGatewayProvenance"],
        [72, "AgentGatewayOperationRetention"],
        [73, "OperationalDiagnostics"],
        [74, "ExternalMcpIntegrations"],
        [75, "ExternalMcpActiveCapacity"],
        [76, "ExternalMcpHardening"],
        [77, "ExternalMcpCompensatingCapacity"],
        [78, "ExternalMcpLiveTurnCapacity"],
        [79, "Spaces"],
        [80, "ExternalMcpProjectScope"],
        [81, "AutomationProposals"],
        [82, "AutomationMemory"],
        [83, "AutomationHeartbeatEligibility"],
        [84, "AutomationNotificationPolicy"],
        [85, "AutomationSettings"],
        [86, "NormalizeStudioThreadWorkspaces"],
        [87, "DropUnusedOrchestrationEventIndexes"],
        [88, "ProjectionThreadsSettledAt"],
        [89, "RecoverRetentionHiddenThreads"],
        [90, "ProjectionThreadMessageTextSegments"],
        [91, "AutomationFailureTolerance"],
        [92, "BackfillAutomationRunThreadSource"],
        [93, "BackfillMaxIterationsDisabledReason"],
        [94, "ProjectionThreadsGoal"],
        [95, "ProjectionThreadsGoalTiming"],
        [96, "ProjectionThreadsGoalAchievements"],
        [97, "ProjectionThreadsSidechatLifecycle"],
        [98, "MigrateKiloToOpenCode"],
        [99, "InvalidateProjectionThreadsCursor"],
        [100, "MessageTextChunks"],
        [101, "RemoveTranscriptMarkers"],
        [102, "ProjectionThreadMessagesTurnBoundary"],
        [103, "ClaudeTokenAccounting"],
        [104, "RecoverCodexThreadProfiles"],
        [105, "AsyncUserInput"],
        [106, "Mind"],
        [107, "MindRuntimeIntegrity"],
        [108, "MindTextRevisions"],
        [109, "MindProfiles"],
        [110, "MindProjectionDecoupling"],
        [111, "PendingAsyncUserInputIndex"],
        [112, "ProfileStatsDeletedCosts"],
        [113, "ProfileStatsDeletedTokenPricing"],
        [114, "ProjectionThreadsClaudeCacheReview"],
        [115, "ProjectImportOrigins"],
        [116, "ProjectionThreadsHumanMessage"],
        [117, "GatewayCompletions"],
        [118, "GatewayWaits"],
        [119, "AwaitedDispatches"],
        [120, "CoordinatorQuestions"],
        [121, "BackfillClaudeNativeSubagentEffort"],
        [122, "QueuedSteerReplacementTurns"],
        [123, "ProjectionThreadsGoalBlockStreak"],
        [124, "ProjectAgent"],
        [125, "Groups"],
        [126, "GroupLibraryHosting"],
        [127, "CoordinatorAppearance"],
        [128, "ProjectAgentWakeCursor"],
        [129, "ProjectAgentLifecycle"],
        [130, "ProjectAgentManagedWorkers"],
        [131, "ProjectAgentWorkerRecovery"],
        [132, "WorkerMonitoringLiveness"],
        [133, "ProjectionThreadSessionProviderInstance"],
        [134, "ProviderSessionRuntimeInstanceId"],
        [135, "ProfileStatsDeletedProviderInstances"],
        [136, "ClearAutomationDefinitionProviderOptions"],
        [137, "ClearAutomationRunProviderOptions"],
        [138, "ScrubOrchestrationEventProviderOptions"],
        [139, "ProjectionTurnsPendingMessageIndex"],
        [140, "Todos"],
        [141, "ProjectionThreadsSidechatContext"],
        [142, "ProjectImportHistory"],
        [143, "HubWork"],
        [144, "ProjectionThreadsSnooze"],
        [145, "PullRequestAutoFix"],
        [146, "OrchestrationEventsForeignThreadIndex"],
        [147, "OrchestrationThreadTitleIndex"],
        [148, "ProjectionActivityReadIndexes"],
        [149, "ProjectSourceFolders"],
        [150, "ExternalMcpTurnCapacityRecovery"],
        [151, "ProjectionTurnsWorkspaceInitialization"],
        [152, "ProjectionThreadsForkSourceMessage"],
        [153, "ProjectionMessageTurnActivityIndex"],
        [154, "AccountUsageSync"],
        [155, "AccountUsageSyncIdentity"],
        [156, "RemoteDeviceTrust"],
        [157, "RemoteConnectionPreferences"],
        [158, "RemoteAccessControls"],
        [159, "ProjectionThreadsUsageLimitRecovery"],
        [160, "AuthAccessOrigin"],
        [161, "ProjectAgentConnectorGrants"],
        [162, "UsageAnalyticsDeletedTokens"],
        [163, "ProjectionThreadsPullRequestLinks"],
        [164, "ProjectionThreadSessionSteering"],
        [165, "AgentGatewayOperationWaves"],
        [166, "DropRedundantThreadMessageCreatedIndex"],
        [167, "PullRequestWatchAutoArchive"],
        [168, "AgentGatewayNotices"],
        [169, "ProjectAgentDeliveryAttempts"],
        [170, "BackfillClaudeNativeSubagentEffortModelUpdate"],
        [171, "ProjectionThreadsTrapFastMode"],
        [173, "ExternalMcpPushDestinations"],
        [174, "ExternalMcpBotBindings"],
        [175, "TodoMissions"],
        [177, "ProjectionThreadsOrchestra"],
        [178, "ProjectAgentProposals"],
        [179, "DecisionResolvers"],
        [182, "ExternalMcpPushOutbox"],
        [183, "ThreadRestartContinuations"],
        [184, "DecisionRequestOutcome"],
        [187, "ManagedAttachmentThumbnailQuota"],
        [188, "SynMate"],
        [189, "SynMateMessageState"],
        [190, "SynMateApprovalRules"],
        [191, "InboxChatRecaps"],
        [192, "ImportedScopedAuth"],
        [193, "ArchivedAntigravityUsageIdentity"],
        [194, "AutomationWatchGate"],
        [195, "MateMemoryCapture"],
        [196, "ShellSnapshotRevision"],
        [197, "MateParallelTasks"],
      ]);

      const tracker = yield* trackerRows(sql);
      assert.deepStrictEqual(
        tracker.filter((row) => row.migration_id >= 71).map((row) => [row.migration_id, row.name]),
        [
          [71, "ProjectionThreadsGatewayProvenance"],
          [72, "AgentGatewayOperationRetention"],
          [73, "OperationalDiagnostics"],
          [74, "ExternalMcpIntegrations"],
          [75, "ExternalMcpActiveCapacity"],
          [76, "ExternalMcpHardening"],
          [77, "ExternalMcpCompensatingCapacity"],
          [78, "ExternalMcpLiveTurnCapacity"],
          [79, "Spaces"],
          [80, "ExternalMcpProjectScope"],
          [81, "AutomationProposals"],
          [82, "AutomationMemory"],
          [83, "AutomationHeartbeatEligibility"],
          [84, "AutomationNotificationPolicy"],
          [85, "AutomationSettings"],
          [86, "NormalizeStudioThreadWorkspaces"],
          [87, "DropUnusedOrchestrationEventIndexes"],
          [88, "ProjectionThreadsSettledAt"],
          [89, "RecoverRetentionHiddenThreads"],
          [90, "ProjectionThreadMessageTextSegments"],
          [91, "AutomationFailureTolerance"],
          [92, "BackfillAutomationRunThreadSource"],
          [93, "BackfillMaxIterationsDisabledReason"],
          [94, "ProjectionThreadsGoal"],
          [95, "ProjectionThreadsGoalTiming"],
          [96, "ProjectionThreadsGoalAchievements"],
          [97, "ProjectionThreadsSidechatLifecycle"],
          [98, "MigrateKiloToOpenCode"],
          [99, "InvalidateProjectionThreadsCursor"],
          [100, "MessageTextChunks"],
          [101, "RemoveTranscriptMarkers"],
          [102, "ProjectionThreadMessagesTurnBoundary"],
          [103, "ClaudeTokenAccounting"],
          [104, "RecoverCodexThreadProfiles"],
          [105, "AsyncUserInput"],
          [106, "Mind"],
          [107, "MindRuntimeIntegrity"],
          [108, "MindTextRevisions"],
          [109, "MindProfiles"],
          [110, "MindProjectionDecoupling"],
          [111, "PendingAsyncUserInputIndex"],
          [112, "ProfileStatsDeletedCosts"],
          [113, "ProfileStatsDeletedTokenPricing"],
          [114, "ProjectionThreadsClaudeCacheReview"],
          [115, "ProjectImportOrigins"],
          [116, "ProjectionThreadsHumanMessage"],
          [117, "GatewayCompletions"],
          [118, "GatewayWaits"],
          [119, "AwaitedDispatches"],
          [120, "CoordinatorQuestions"],
          [121, "BackfillClaudeNativeSubagentEffort"],
          [122, "QueuedSteerReplacementTurns"],
          [123, "ProjectionThreadsGoalBlockStreak"],
          [124, "ProjectAgent"],
          [125, "Groups"],
          [126, "GroupLibraryHosting"],
          [127, "CoordinatorAppearance"],
          [128, "ProjectAgentWakeCursor"],
          [129, "ProjectAgentLifecycle"],
          [130, "ProjectAgentManagedWorkers"],
          [131, "ProjectAgentWorkerRecovery"],
          [132, "WorkerMonitoringLiveness"],
          [133, "ProjectionThreadSessionProviderInstance"],
          [134, "ProviderSessionRuntimeInstanceId"],
          [135, "ProfileStatsDeletedProviderInstances"],
          [136, "ClearAutomationDefinitionProviderOptions"],
          [137, "ClearAutomationRunProviderOptions"],
          [138, "ScrubOrchestrationEventProviderOptions"],
          [139, "ProjectionTurnsPendingMessageIndex"],
          [140, "Todos"],
          [141, "ProjectionThreadsSidechatContext"],
          [142, "ProjectImportHistory"],
          [143, "HubWork"],
          [144, "ProjectionThreadsSnooze"],
          [145, "PullRequestAutoFix"],
          [146, "OrchestrationEventsForeignThreadIndex"],
          [147, "OrchestrationThreadTitleIndex"],
          [148, "ProjectionActivityReadIndexes"],
          [149, "ProjectSourceFolders"],
          [150, "ExternalMcpTurnCapacityRecovery"],
          [151, "ProjectionTurnsWorkspaceInitialization"],
          [152, "ProjectionThreadsForkSourceMessage"],
          [153, "ProjectionMessageTurnActivityIndex"],
          [154, "AccountUsageSync"],
          [155, "AccountUsageSyncIdentity"],
          [156, "RemoteDeviceTrust"],
          [157, "RemoteConnectionPreferences"],
          [158, "RemoteAccessControls"],
          [159, "ProjectionThreadsUsageLimitRecovery"],
          [160, "AuthAccessOrigin"],
          [161, "ProjectAgentConnectorGrants"],
          [162, "UsageAnalyticsDeletedTokens"],
          [163, "ProjectionThreadsPullRequestLinks"],
          [164, "ProjectionThreadSessionSteering"],
          [165, "AgentGatewayOperationWaves"],
          [166, "DropRedundantThreadMessageCreatedIndex"],
          [167, "PullRequestWatchAutoArchive"],
          [168, "AgentGatewayNotices"],
          [169, "ProjectAgentDeliveryAttempts"],
          [170, "BackfillClaudeNativeSubagentEffortModelUpdate"],
          [171, "ProjectionThreadsTrapFastMode"],
          [173, "ExternalMcpPushDestinations"],
          [174, "ExternalMcpBotBindings"],
          [175, "TodoMissions"],
          [177, "ProjectionThreadsOrchestra"],
          [178, "ProjectAgentProposals"],
          [179, "DecisionResolvers"],
          [182, "ExternalMcpPushOutbox"],
          [183, "ThreadRestartContinuations"],
          [184, "DecisionRequestOutcome"],
          [187, "ManagedAttachmentThumbnailQuota"],
          [188, "SynMate"],
          [189, "SynMateMessageState"],
          [190, "SynMateApprovalRules"],
          [191, "InboxChatRecaps"],
          [192, "ImportedScopedAuth"],
          [193, "ArchivedAntigravityUsageIdentity"],
          [194, "AutomationWatchGate"],
          [195, "MateMemoryCapture"],
          [196, "ShellSnapshotRevision"],
          [197, "MateParallelTasks"],
        ],
      );

      const preservedSpaces = yield* sql<{ readonly spaceId: string; readonly name: string }>`
        SELECT space_id AS "spaceId", name
        FROM projection_spaces
        WHERE space_id = 'space-private-70'
      `;
      assert.deepStrictEqual(preservedSpaces, [
        { spaceId: "space-private-70", name: "Private Space" },
      ]);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name IN (
            'agent_gateway_operations',
            'operational_diagnostics',
            'projection_spaces'
          )
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((row) => row.name),
        ["agent_gateway_operations", "operational_diagnostics", "projection_spaces"],
      );
      assert.include(yield* projectionThreadsColumnNames(sql), "gateway_operation_id");
      const gatewayColumns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('agent_gateway_operations')
      `;
      assert.include(
        gatewayColumns.map((row) => row.name),
        "caller_purged_at",
      );
    }),
  );

  it.effect("upgrades the previous Spaces-at-74 lineage without losing data", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 74 });

      // PR #365 previously published Spaces as migration 74. Main now owns 74–78 for
      // External MCP, so lineage reconciliation must replay that canonical range and
      // apply Spaces at 79 without dropping the already-created table or rows.
      yield* SpacesMigration;
      yield* sql`
        INSERT INTO projection_spaces (
          space_id, name, icon, sort_order, created_at, updated_at, deleted_at
        ) VALUES (
          'space-previous-74', 'Previous Space', 'bag', 0,
          '2026-07-21T00:00:00.000Z', '2026-07-21T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        UPDATE effect_sql_migrations
        SET name = 'Spaces'
        WHERE migration_id = 74
      `;

      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [74, "ExternalMcpIntegrations"],
        [75, "ExternalMcpActiveCapacity"],
        [76, "ExternalMcpHardening"],
        [77, "ExternalMcpCompensatingCapacity"],
        [78, "ExternalMcpLiveTurnCapacity"],
        [79, "Spaces"],
        [80, "ExternalMcpProjectScope"],
        [81, "AutomationProposals"],
        [82, "AutomationMemory"],
        [83, "AutomationHeartbeatEligibility"],
        [84, "AutomationNotificationPolicy"],
        [85, "AutomationSettings"],
        [86, "NormalizeStudioThreadWorkspaces"],
        [87, "DropUnusedOrchestrationEventIndexes"],
        [88, "ProjectionThreadsSettledAt"],
        [89, "RecoverRetentionHiddenThreads"],
        [90, "ProjectionThreadMessageTextSegments"],
        [91, "AutomationFailureTolerance"],
        [92, "BackfillAutomationRunThreadSource"],
        [93, "BackfillMaxIterationsDisabledReason"],
        [94, "ProjectionThreadsGoal"],
        [95, "ProjectionThreadsGoalTiming"],
        [96, "ProjectionThreadsGoalAchievements"],
        [97, "ProjectionThreadsSidechatLifecycle"],
        [98, "MigrateKiloToOpenCode"],
        [99, "InvalidateProjectionThreadsCursor"],
        [100, "MessageTextChunks"],
        [101, "RemoveTranscriptMarkers"],
        [102, "ProjectionThreadMessagesTurnBoundary"],
        [103, "ClaudeTokenAccounting"],
        [104, "RecoverCodexThreadProfiles"],
        [105, "AsyncUserInput"],
        [106, "Mind"],
        [107, "MindRuntimeIntegrity"],
        [108, "MindTextRevisions"],
        [109, "MindProfiles"],
        [110, "MindProjectionDecoupling"],
        [111, "PendingAsyncUserInputIndex"],
        [112, "ProfileStatsDeletedCosts"],
        [113, "ProfileStatsDeletedTokenPricing"],
        [114, "ProjectionThreadsClaudeCacheReview"],
        [115, "ProjectImportOrigins"],
        [116, "ProjectionThreadsHumanMessage"],
        [117, "GatewayCompletions"],
        [118, "GatewayWaits"],
        [119, "AwaitedDispatches"],
        [120, "CoordinatorQuestions"],
        [121, "BackfillClaudeNativeSubagentEffort"],
        [122, "QueuedSteerReplacementTurns"],
        [123, "ProjectionThreadsGoalBlockStreak"],
        [124, "ProjectAgent"],
        [125, "Groups"],
        [126, "GroupLibraryHosting"],
        [127, "CoordinatorAppearance"],
        [128, "ProjectAgentWakeCursor"],
        [129, "ProjectAgentLifecycle"],
        [130, "ProjectAgentManagedWorkers"],
        [131, "ProjectAgentWorkerRecovery"],
        [132, "WorkerMonitoringLiveness"],
        [133, "ProjectionThreadSessionProviderInstance"],
        [134, "ProviderSessionRuntimeInstanceId"],
        [135, "ProfileStatsDeletedProviderInstances"],
        [136, "ClearAutomationDefinitionProviderOptions"],
        [137, "ClearAutomationRunProviderOptions"],
        [138, "ScrubOrchestrationEventProviderOptions"],
        [139, "ProjectionTurnsPendingMessageIndex"],
        [140, "Todos"],
        [141, "ProjectionThreadsSidechatContext"],
        [142, "ProjectImportHistory"],
        [143, "HubWork"],
        [144, "ProjectionThreadsSnooze"],
        [145, "PullRequestAutoFix"],
        [146, "OrchestrationEventsForeignThreadIndex"],
        [147, "OrchestrationThreadTitleIndex"],
        [148, "ProjectionActivityReadIndexes"],
        [149, "ProjectSourceFolders"],
        [150, "ExternalMcpTurnCapacityRecovery"],
        [151, "ProjectionTurnsWorkspaceInitialization"],
        [152, "ProjectionThreadsForkSourceMessage"],
        [153, "ProjectionMessageTurnActivityIndex"],
        [154, "AccountUsageSync"],
        [155, "AccountUsageSyncIdentity"],
        [156, "RemoteDeviceTrust"],
        [157, "RemoteConnectionPreferences"],
        [158, "RemoteAccessControls"],
        [159, "ProjectionThreadsUsageLimitRecovery"],
        [160, "AuthAccessOrigin"],
        [161, "ProjectAgentConnectorGrants"],
        [162, "UsageAnalyticsDeletedTokens"],
        [163, "ProjectionThreadsPullRequestLinks"],
        [164, "ProjectionThreadSessionSteering"],
        [165, "AgentGatewayOperationWaves"],
        [166, "DropRedundantThreadMessageCreatedIndex"],
        [167, "PullRequestWatchAutoArchive"],
        [168, "AgentGatewayNotices"],
        [169, "ProjectAgentDeliveryAttempts"],
        [170, "BackfillClaudeNativeSubagentEffortModelUpdate"],
        [171, "ProjectionThreadsTrapFastMode"],
        [173, "ExternalMcpPushDestinations"],
        [174, "ExternalMcpBotBindings"],
        [175, "TodoMissions"],
        [177, "ProjectionThreadsOrchestra"],
        [178, "ProjectAgentProposals"],
        [179, "DecisionResolvers"],
        [182, "ExternalMcpPushOutbox"],
        [183, "ThreadRestartContinuations"],
        [184, "DecisionRequestOutcome"],
        [187, "ManagedAttachmentThumbnailQuota"],
        [188, "SynMate"],
        [189, "SynMateMessageState"],
        [190, "SynMateApprovalRules"],
        [191, "InboxChatRecaps"],
        [192, "ImportedScopedAuth"],
        [193, "ArchivedAntigravityUsageIdentity"],
        [194, "AutomationWatchGate"],
        [195, "MateMemoryCapture"],
        [196, "ShellSnapshotRevision"],
        [197, "MateParallelTasks"],
      ]);

      const tracker = yield* trackerRows(sql);
      assert.deepStrictEqual(
        tracker.filter((row) => row.migration_id >= 75).map((row) => [row.migration_id, row.name]),
        [
          [75, "ExternalMcpActiveCapacity"],
          [76, "ExternalMcpHardening"],
          [77, "ExternalMcpCompensatingCapacity"],
          [78, "ExternalMcpLiveTurnCapacity"],
          [79, "Spaces"],
          [80, "ExternalMcpProjectScope"],
          [81, "AutomationProposals"],
          [82, "AutomationMemory"],
          [83, "AutomationHeartbeatEligibility"],
          [84, "AutomationNotificationPolicy"],
          [85, "AutomationSettings"],
          [86, "NormalizeStudioThreadWorkspaces"],
          [87, "DropUnusedOrchestrationEventIndexes"],
          [88, "ProjectionThreadsSettledAt"],
          [89, "RecoverRetentionHiddenThreads"],
          [90, "ProjectionThreadMessageTextSegments"],
          [91, "AutomationFailureTolerance"],
          [92, "BackfillAutomationRunThreadSource"],
          [93, "BackfillMaxIterationsDisabledReason"],
          [94, "ProjectionThreadsGoal"],
          [95, "ProjectionThreadsGoalTiming"],
          [96, "ProjectionThreadsGoalAchievements"],
          [97, "ProjectionThreadsSidechatLifecycle"],
          [98, "MigrateKiloToOpenCode"],
          [99, "InvalidateProjectionThreadsCursor"],
          [100, "MessageTextChunks"],
          [101, "RemoveTranscriptMarkers"],
          [102, "ProjectionThreadMessagesTurnBoundary"],
          [103, "ClaudeTokenAccounting"],
          [104, "RecoverCodexThreadProfiles"],
          [105, "AsyncUserInput"],
          [106, "Mind"],
          [107, "MindRuntimeIntegrity"],
          [108, "MindTextRevisions"],
          [109, "MindProfiles"],
          [110, "MindProjectionDecoupling"],
          [111, "PendingAsyncUserInputIndex"],
          [112, "ProfileStatsDeletedCosts"],
          [113, "ProfileStatsDeletedTokenPricing"],
          [114, "ProjectionThreadsClaudeCacheReview"],
          [115, "ProjectImportOrigins"],
          [116, "ProjectionThreadsHumanMessage"],
          [117, "GatewayCompletions"],
          [118, "GatewayWaits"],
          [119, "AwaitedDispatches"],
          [120, "CoordinatorQuestions"],
          [121, "BackfillClaudeNativeSubagentEffort"],
          [122, "QueuedSteerReplacementTurns"],
          [123, "ProjectionThreadsGoalBlockStreak"],
          [124, "ProjectAgent"],
          [125, "Groups"],
          [126, "GroupLibraryHosting"],
          [127, "CoordinatorAppearance"],
          [128, "ProjectAgentWakeCursor"],
          [129, "ProjectAgentLifecycle"],
          [130, "ProjectAgentManagedWorkers"],
          [131, "ProjectAgentWorkerRecovery"],
          [132, "WorkerMonitoringLiveness"],
          [133, "ProjectionThreadSessionProviderInstance"],
          [134, "ProviderSessionRuntimeInstanceId"],
          [135, "ProfileStatsDeletedProviderInstances"],
          [136, "ClearAutomationDefinitionProviderOptions"],
          [137, "ClearAutomationRunProviderOptions"],
          [138, "ScrubOrchestrationEventProviderOptions"],
          [139, "ProjectionTurnsPendingMessageIndex"],
          [140, "Todos"],
          [141, "ProjectionThreadsSidechatContext"],
          [142, "ProjectImportHistory"],
          [143, "HubWork"],
          [144, "ProjectionThreadsSnooze"],
          [145, "PullRequestAutoFix"],
          [146, "OrchestrationEventsForeignThreadIndex"],
          [147, "OrchestrationThreadTitleIndex"],
          [148, "ProjectionActivityReadIndexes"],
          [149, "ProjectSourceFolders"],
          [150, "ExternalMcpTurnCapacityRecovery"],
          [151, "ProjectionTurnsWorkspaceInitialization"],
          [152, "ProjectionThreadsForkSourceMessage"],
          [153, "ProjectionMessageTurnActivityIndex"],
          [154, "AccountUsageSync"],
          [155, "AccountUsageSyncIdentity"],
          [156, "RemoteDeviceTrust"],
          [157, "RemoteConnectionPreferences"],
          [158, "RemoteAccessControls"],
          [159, "ProjectionThreadsUsageLimitRecovery"],
          [160, "AuthAccessOrigin"],
          [161, "ProjectAgentConnectorGrants"],
          [162, "UsageAnalyticsDeletedTokens"],
          [163, "ProjectionThreadsPullRequestLinks"],
          [164, "ProjectionThreadSessionSteering"],
          [165, "AgentGatewayOperationWaves"],
          [166, "DropRedundantThreadMessageCreatedIndex"],
          [167, "PullRequestWatchAutoArchive"],
          [168, "AgentGatewayNotices"],
          [169, "ProjectAgentDeliveryAttempts"],
          [170, "BackfillClaudeNativeSubagentEffortModelUpdate"],
          [171, "ProjectionThreadsTrapFastMode"],
          [173, "ExternalMcpPushDestinations"],
          [174, "ExternalMcpBotBindings"],
          [175, "TodoMissions"],
          [177, "ProjectionThreadsOrchestra"],
          [178, "ProjectAgentProposals"],
          [179, "DecisionResolvers"],
          [182, "ExternalMcpPushOutbox"],
          [183, "ThreadRestartContinuations"],
          [184, "DecisionRequestOutcome"],
          [187, "ManagedAttachmentThumbnailQuota"],
          [188, "SynMate"],
          [189, "SynMateMessageState"],
          [190, "SynMateApprovalRules"],
          [191, "InboxChatRecaps"],
          [192, "ImportedScopedAuth"],
          [193, "ArchivedAntigravityUsageIdentity"],
          [194, "AutomationWatchGate"],
          [195, "MateMemoryCapture"],
          [196, "ShellSnapshotRevision"],
          [197, "MateParallelTasks"],
        ],
      );
      const preservedSpaces = yield* sql<{ readonly spaceId: string }>`
        SELECT space_id AS "spaceId"
        FROM projection_spaces
        WHERE space_id = 'space-previous-74'
      `;
      assert.deepStrictEqual(preservedSpaces, [{ spaceId: "space-previous-74" }]);
    }),
  );
});

const managedAttachmentsConstraintsLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

managedAttachmentsConstraintsLayer("managed attachment schema constraints", (it) => {
  it.effect(
    "enforces lifecycle, immutable metadata, cleanup ownership, and indexed quota scans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const now = "2026-07-14T00:00:00.000Z";
        const expiry = "2026-07-15T00:00:00.000Z";

        yield* sql`
        INSERT INTO managed_attachment_blobs (
          attachment_id, owner_thread_id, owner_kind, owner_id, kind,
          original_name, mime_type, reserved_bytes, size_bytes, sha256,
          relative_path, state, staging_expires_at, claim_command_id,
          claim_message_id, claimed_at, delete_reason, delete_requested_at,
          deleted_at, created_at, updated_at
        ) VALUES (
          'att-v2-one', 'Thread/Exact', 'session', 'session-one', 'file',
          'notes.txt', 'text/plain', 1024, NULL, NULL,
          'objects/at/att-v2-one.bin', 'uploading', ${expiry}, NULL,
          NULL, NULL, NULL, NULL, NULL, ${now}, ${now}
        )
      `;

        yield* sql`
        UPDATE managed_attachment_blobs
        SET
          size_bytes = 5,
          sha256 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          state = 'staged',
          updated_at = ${now}
        WHERE attachment_id = 'att-v2-one'
      `;
        yield* sql`
        UPDATE managed_attachment_blobs
        SET
          state = 'claimed',
          claim_command_id = 'command-one',
          claim_message_id = 'message-one',
          claimed_at = ${now},
          updated_at = ${now}
        WHERE attachment_id = 'att-v2-one'
      `;
        yield* sql`
        UPDATE managed_attachment_blobs
        SET
          state = 'deleting',
          delete_reason = 'rollback',
          delete_requested_at = ${now},
          updated_at = ${now}
        WHERE attachment_id = 'att-v2-one'
      `;
        yield* sql`
        INSERT INTO managed_attachment_cleanup_jobs (
          attachment_id, reason, attempt_count, next_attempt_at,
          lease_owner, lease_expires_at, last_error, created_at, updated_at
        ) VALUES (
          'att-v2-one', 'rollback', 0, ${now}, NULL, NULL, NULL, ${now}, ${now}
        )
      `;

        const invalidState = yield* Effect.flip(sql`
        UPDATE managed_attachment_blobs
        SET state = 'staged', updated_at = ${now}
        WHERE attachment_id = 'att-v2-one'
      `);
        assert.isDefined(invalidState);

        const mutatedOwner = yield* Effect.flip(sql`
        UPDATE managed_attachment_blobs
        SET owner_thread_id = 'different-thread'
        WHERE attachment_id = 'att-v2-one'
      `);
        assert.isDefined(mutatedOwner);

        const duplicatePath = yield* Effect.flip(sql`
        INSERT INTO managed_attachment_blobs (
          attachment_id, owner_thread_id, owner_kind, owner_id, kind,
          original_name, mime_type, reserved_bytes, relative_path, state,
          staging_expires_at, created_at, updated_at
        ) VALUES (
          'att-v2-two', 'thread-two', 'session', 'session-two', 'image',
          'image.png', 'image/png', 2048, 'objects/at/att-v2-one.bin',
          'uploading', ${expiry}, ${now}, ${now}
        )
      `);
        assert.isDefined(duplicatePath);

        const missingBlobJob = yield* Effect.flip(sql`
        INSERT INTO managed_attachment_cleanup_jobs (
          attachment_id, reason, attempt_count, next_attempt_at,
          created_at, updated_at
        ) VALUES ('missing', 'gc', 0, ${now}, ${now}, ${now})
      `);
        assert.isDefined(missingBlobJob);

        const quota = yield* sql<{
          readonly reservedBytes: number;
          readonly reservedCount: number;
        }>`
        SELECT
          COALESCE(SUM(reserved_bytes), 0) AS "reservedBytes",
          COUNT(*) AS "reservedCount"
        FROM managed_attachment_blobs
        WHERE state <> 'deleted'
      `;
        assert.deepStrictEqual(quota[0], { reservedBytes: 1024, reservedCount: 1 });

        const blobIndexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_index_list('managed_attachment_blobs')
      `;
        assert.includeMembers(
          blobIndexes.map((row) => row.name),
          [
            "idx_managed_attachment_blobs_state_expiry",
            "idx_managed_attachment_blobs_state_reserved",
            "idx_managed_attachment_blobs_owner_thread",
            "idx_managed_attachment_blobs_owner_principal",
            "idx_managed_attachment_blobs_claim",
          ],
        );
        const cleanupIndexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_index_list('managed_attachment_cleanup_jobs')
      `;
        assert.include(
          cleanupIndexes.map((row) => row.name),
          "idx_managed_attachment_cleanup_jobs_due",
        );
      }),
  );
});

const managedAttachmentsIdempotencyLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

managedAttachmentsIdempotencyLayer("managed attachment migration idempotency", (it) => {
  it.effect("is idempotent after the managed attachment schema is registered", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const executed = yield* runMigrations();
      assert.lengthOf(executed, 0);
    }),
  );
});

const mindMigrationLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

mindMigrationLayer("Mind migration", (it) => {
  it.effect("appends after 97 and 98 and preserves text-free journal evidence after delete", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 98 });
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [99, "InvalidateProjectionThreadsCursor"],
        [100, "MessageTextChunks"],
        [101, "RemoveTranscriptMarkers"],
        [102, "ProjectionThreadMessagesTurnBoundary"],
        [103, "ClaudeTokenAccounting"],
        [104, "RecoverCodexThreadProfiles"],
        [105, "AsyncUserInput"],
        [106, "Mind"],
        [107, "MindRuntimeIntegrity"],
        [108, "MindTextRevisions"],
        [109, "MindProfiles"],
        [110, "MindProjectionDecoupling"],
        [111, "PendingAsyncUserInputIndex"],
        [112, "ProfileStatsDeletedCosts"],
        [113, "ProfileStatsDeletedTokenPricing"],
        [114, "ProjectionThreadsClaudeCacheReview"],
        [115, "ProjectImportOrigins"],
        [116, "ProjectionThreadsHumanMessage"],
        [117, "GatewayCompletions"],
        [118, "GatewayWaits"],
        [119, "AwaitedDispatches"],
        [120, "CoordinatorQuestions"],
        [121, "BackfillClaudeNativeSubagentEffort"],
        [122, "QueuedSteerReplacementTurns"],
        [123, "ProjectionThreadsGoalBlockStreak"],
        ...migrationEntries.filter(([id]) => id > 123).map(([id, name]) => [id, name] as const),
      ]);

      yield* sql`INSERT INTO mind_memories (id, project_id, text, type, text_hash, peak_weight, created_at, last_accessed_at) VALUES ('m1', 'p1', 'delete me', 'semantic', 'hash', 0.6, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO mind_journal (project_id, memory_id, op, actor, created_at) VALUES ('p1', 'm1', 'forget', 'user:ui', '2026-09-01T00:00:00.000Z')`;
      yield* sql`DELETE FROM mind_memories WHERE id = 'm1'`;
      const journal = yield* sql<{
        readonly memory_id: string;
        readonly op: string;
      }>`SELECT memory_id, op FROM mind_journal`;
      assert.deepStrictEqual(journal, [{ memory_id: "m1", op: "forget" }]);
      const columns = yield* sql<{
        readonly name: string;
      }>`SELECT name FROM pragma_table_info('mind_journal')`;
      assert.notInclude(
        columns.map(({ name }) => name),
        "text",
      );
    }),
  );
});

const mindRuntimeIntegrityLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

mindRuntimeIntegrityLayer("Mind runtime integrity migration", (it) => {
  it.effect(
    "upgrades 099 without loss and backfills provenance from complete source metadata",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 106 });
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('p1', 'One', '/one', '{}', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`;
        yield* sql`INSERT INTO mind_memories (id, project_id, text, type, text_hash, peak_weight, created_at, last_accessed_at, source_thread_id, source_provider) VALUES ('agent', 'p1', 'agent memory', 'semantic', 'agent-hash', 0.5, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'thread-1', 'codex')`;
        yield* sql`INSERT INTO mind_memories (id, project_id, text, type, text_hash, peak_weight, created_at, last_accessed_at, source_thread_id) VALUES ('partial', 'p1', 'partial memory', 'semantic', 'partial-hash', 0.5, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'thread-2')`;
        yield* sql`INSERT INTO mind_memories (id, project_id, text, type, text_hash, peak_weight, created_at, last_accessed_at) VALUES ('user', 'p1', 'user memory', 'semantic', 'user-hash', 0.5, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`;

        const executed = yield* runMigrations();
        assert.deepStrictEqual(executed, [
          [107, "MindRuntimeIntegrity"],
          [108, "MindTextRevisions"],
          [109, "MindProfiles"],
          [110, "MindProjectionDecoupling"],
          [111, "PendingAsyncUserInputIndex"],
          [112, "ProfileStatsDeletedCosts"],
          [113, "ProfileStatsDeletedTokenPricing"],
          [114, "ProjectionThreadsClaudeCacheReview"],
          [115, "ProjectImportOrigins"],
          [116, "ProjectionThreadsHumanMessage"],
          [117, "GatewayCompletions"],
          [118, "GatewayWaits"],
          [119, "AwaitedDispatches"],
          [120, "CoordinatorQuestions"],
          [121, "BackfillClaudeNativeSubagentEffort"],
          [122, "QueuedSteerReplacementTurns"],
          [123, "ProjectionThreadsGoalBlockStreak"],
          ...migrationEntries.filter(([id]) => id > 123).map(([id, name]) => [id, name] as const),
        ]);
        const rows = yield* sql<{
          readonly id: string;
          readonly provenanceKind: string;
        }>`SELECT id, provenance_kind AS "provenanceKind" FROM mind_memories ORDER BY id`;
        assert.deepStrictEqual(rows, [
          { id: "agent", provenanceKind: "agent" },
          { id: "partial", provenanceKind: "user" },
          { id: "user", provenanceKind: "user" },
        ]);
        const rerun = yield* runMigrations();
        assert.lengthOf(rerun, 0);
      }),
  );

  it.effect("creates constrained provenance and project-scoped durable receipts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      for (const projectId of ["p1", "p2"]) {
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${`receipt-${projectId}`}, ${projectId}, ${`/${projectId}`}, '{}', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`;
      }
      const invalidProvenance = yield* Effect.flip(
        sql`INSERT INTO mind_memories (id, project_id, text, type, text_hash, peak_weight, created_at, last_accessed_at, provenance_kind) VALUES ('bad', 'p1', 'bad provenance', 'semantic', 'bad-hash', 0.5, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', 'system')`,
      );
      assert.isDefined(invalidProvenance);

      yield* sql`INSERT INTO mind_operation_receipts (project_id, operation_id, op, result_json, created_at) VALUES ('receipt-p1', 'same-op', 'remember', '{"id":"one"}', '2026-09-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO mind_operation_receipts (project_id, operation_id, op, result_json, created_at) VALUES ('receipt-p2', 'same-op', 'remember', '{"id":"two"}', '2026-09-01T00:00:00.000Z')`;
      const duplicate = yield* Effect.flip(
        sql`INSERT INTO mind_operation_receipts (project_id, operation_id, op, result_json, created_at) VALUES ('receipt-p1', 'same-op', 'remember', '{}', '2026-09-01T00:00:00.000Z')`,
      );
      assert.isDefined(duplicate);
      // Receipts are decoupled from the projection: deleting the project row
      // (what repairState does before replay) must not take receipt state
      // with it.
      yield* sql`DELETE FROM projection_projects WHERE project_id = 'receipt-p1'`;
      const receipts = yield* sql<{
        readonly projectId: string;
      }>`SELECT project_id AS "projectId" FROM mind_operation_receipts ORDER BY project_id`;
      assert.deepStrictEqual(receipts, [{ projectId: "receipt-p1" }, { projectId: "receipt-p2" }]);
    }),
  );

  it.effect("keeps FTS insert, update, and delete triggers working", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO mind_memories (id, project_id, text, type, text_hash, peak_weight, created_at, last_accessed_at) VALUES ('fts', 'p1', 'alpha token', 'semantic', 'fts-hash', 0.5, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`;
      const inserted = yield* sql<{
        readonly id: string;
      }>`SELECT mind_memories.id FROM mind_memories_fts JOIN mind_memories ON mind_memories.rowid = mind_memories_fts.rowid WHERE mind_memories_fts MATCH 'alpha'`;
      assert.deepStrictEqual(inserted, [{ id: "fts" }]);
      yield* sql`UPDATE mind_memories SET text = 'beta token' WHERE id = 'fts'`;
      const updated = yield* sql<{
        readonly id: string;
      }>`SELECT mind_memories.id FROM mind_memories_fts JOIN mind_memories ON mind_memories.rowid = mind_memories_fts.rowid WHERE mind_memories_fts MATCH 'beta'`;
      assert.deepStrictEqual(updated, [{ id: "fts" }]);
      yield* sql`DELETE FROM mind_memories WHERE id = 'fts'`;
      const deleted = yield* sql<{
        readonly count: number;
      }>`SELECT COUNT(*) AS count FROM mind_memories_fts WHERE mind_memories_fts MATCH 'beta'`;
      assert.strictEqual(deleted[0]?.count, 0);
    }),
  );
});

const mindTextRevisionsLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

mindTextRevisionsLayer("Mind text revisions migration", (it) => {
  it.effect("applies 108 on a fresh database and reruns idempotently", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 107 });
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [108, "MindTextRevisions"],
        [109, "MindProfiles"],
        [110, "MindProjectionDecoupling"],
        [111, "PendingAsyncUserInputIndex"],
        [112, "ProfileStatsDeletedCosts"],
        [113, "ProfileStatsDeletedTokenPricing"],
        [114, "ProjectionThreadsClaudeCacheReview"],
        [115, "ProjectImportOrigins"],
        [116, "ProjectionThreadsHumanMessage"],
        [117, "GatewayCompletions"],
        [118, "GatewayWaits"],
        [119, "AwaitedDispatches"],
        [120, "CoordinatorQuestions"],
        [121, "BackfillClaudeNativeSubagentEffort"],
        [122, "QueuedSteerReplacementTurns"],
        [123, "ProjectionThreadsGoalBlockStreak"],
        ...migrationEntries.filter(([id]) => id > 123).map(([id, name]) => [id, name] as const),
      ]);

      const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('mind_text_revisions')
      `;
      assert.deepStrictEqual(
        columns.map(({ name }) => name),
        ["id", "memory_id", "old_hash", "new_hash", "actor", "created_at"],
      );
      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_index_list('mind_text_revisions')
      `;
      assert.include(
        indexes.map((row) => row.name),
        "idx_mind_text_revisions_memory",
      );
      // Revision rows carry hashes only, and the journal op enum is untouched.
      yield* sql`INSERT INTO mind_text_revisions (memory_id, old_hash, new_hash, actor, created_at) VALUES ('m1', 'old', 'new', 'user:ui', '2026-09-01T00:00:00.000Z')`;
      const journalSql = yield* sql<{ readonly sql: string | null }>`
        SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mind_journal'
      `;
      assert.isTrue(
        journalSql[0]?.sql?.includes("'remember','confirm','forget','pin','unpin','prune'"),
      );

      const rerun = yield* runMigrations();
      assert.lengthOf(rerun, 0);
    }),
  );
});

const mindProfileLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

mindProfileLayer("Mind profiles migration", (it) => {
  it.effect("applies 109 on a fresh database and reruns idempotently", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 108 });
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [109, "MindProfiles"],
        [110, "MindProjectionDecoupling"],
        [111, "PendingAsyncUserInputIndex"],
        [112, "ProfileStatsDeletedCosts"],
        [113, "ProfileStatsDeletedTokenPricing"],
        [114, "ProjectionThreadsClaudeCacheReview"],
        [115, "ProjectImportOrigins"],
        [116, "ProjectionThreadsHumanMessage"],
        [117, "GatewayCompletions"],
        [118, "GatewayWaits"],
        [119, "AwaitedDispatches"],
        [120, "CoordinatorQuestions"],
        [121, "BackfillClaudeNativeSubagentEffort"],
        [122, "QueuedSteerReplacementTurns"],
        [123, "ProjectionThreadsGoalBlockStreak"],
        ...migrationEntries.filter(([id]) => id > 123).map(([id, name]) => [id, name] as const),
      ]);

      // Profiles are decoupled from the projection: deleting the project row
      // (what repairState does before replay) must not take the profile with
      // it. Revisions carry hashes only.
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('profile-p1', 'One', '/one', '{}', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO mind_profiles (project_id, text, opted_in, updated_at) VALUES ('profile-p1', 'likes bun', 1, '2026-09-01T00:00:00.000Z')`;
      const invalidOptIn = yield* Effect.flip(
        sql`INSERT INTO mind_profiles (project_id, text, opted_in, updated_at) VALUES ('profile-p1', 'other', 2, '2026-09-01T00:00:00.000Z')`,
      );
      assert.isDefined(invalidOptIn);
      yield* sql`INSERT INTO mind_profile_revisions (project_id, text_hash, actor, created_at) VALUES ('profile-p1', 'hash', 'user:ui', '2026-09-01T00:00:00.000Z')`;
      yield* sql`DELETE FROM projection_projects WHERE project_id = 'profile-p1'`;
      const remaining = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM mind_profiles
      `;
      assert.strictEqual(remaining[0]?.count, 1);

      const rerun = yield* runMigrations();
      assert.lengthOf(rerun, 0);
    }),
  );
});

const mindDecouplingLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

mindDecouplingLayer("Mind projection decoupling migration", (it) => {
  it.effect("110 rebuilds cascade-coupled tables from earlier heads, preserving rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 109 });

      // Simulate a database migrated by an earlier head of this branch, where
      // both tables still reference projection_projects ON DELETE CASCADE.
      yield* sql`DROP TABLE mind_operation_receipts`;
      yield* sql`DROP TABLE mind_profiles`;
      yield* sql`CREATE TABLE mind_operation_receipts (
        project_id TEXT NOT NULL REFERENCES projection_projects(project_id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL,
        op TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, operation_id)
      )`;
      yield* sql`CREATE TABLE mind_profiles (
        project_id TEXT PRIMARY KEY REFERENCES projection_projects(project_id) ON DELETE CASCADE,
        text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 500),
        opted_in INTEGER NOT NULL DEFAULT 0 CHECK (opted_in IN (0, 1)),
        updated_at TEXT NOT NULL
      )`;
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('legacy-p1', 'One', '/one', '{}', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO mind_profiles (project_id, text, opted_in, updated_at) VALUES ('legacy-p1', 'likes bun', 1, '2026-09-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO mind_operation_receipts (project_id, operation_id, op, result_json, created_at) VALUES ('legacy-p1', 'op-1', 'remember', '{}', '2026-09-01T00:00:00.000Z')`;

      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [110, "MindProjectionDecoupling"],
        [111, "PendingAsyncUserInputIndex"],
        [112, "ProfileStatsDeletedCosts"],
        [113, "ProfileStatsDeletedTokenPricing"],
        [114, "ProjectionThreadsClaudeCacheReview"],
        [115, "ProjectImportOrigins"],
        [116, "ProjectionThreadsHumanMessage"],
        [117, "GatewayCompletions"],
        [118, "GatewayWaits"],
        [119, "AwaitedDispatches"],
        [120, "CoordinatorQuestions"],
        [121, "BackfillClaudeNativeSubagentEffort"],
        [122, "QueuedSteerReplacementTurns"],
        [123, "ProjectionThreadsGoalBlockStreak"],
        ...migrationEntries.filter(([id]) => id > 123).map(([id, name]) => [id, name] as const),
      ]);

      const profileFks = yield* sql<{ readonly referenced: string }>`
        SELECT "table" AS referenced FROM pragma_foreign_key_list('mind_profiles')
      `;
      assert.deepStrictEqual(profileFks, []);
      const receiptFks = yield* sql<{ readonly referenced: string }>`
        SELECT "table" AS referenced FROM pragma_foreign_key_list('mind_operation_receipts')
      `;
      assert.deepStrictEqual(receiptFks, []);

      // Rows survived the rebuild and no longer cascade.
      yield* sql`DELETE FROM projection_projects WHERE project_id = 'legacy-p1'`;
      const profiles = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM mind_profiles WHERE project_id = 'legacy-p1'
      `;
      assert.strictEqual(profiles[0]?.count, 1);
      const receipts = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM mind_operation_receipts WHERE project_id = 'legacy-p1'
      `;
      assert.strictEqual(receipts[0]?.count, 1);

      const rerun = yield* runMigrations();
      assert.lengthOf(rerun, 0);
    }),
  );
});

const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));

// `migrationEntries` is `as const`, so an inferred Map keys on the literal id union and rejects
// the plain `number` ids these helpers are looked up with. Widen the key type once, here.
const canonicalNamesById = new Map<number, string>(
  migrationEntries.map(([id, name]) => [id, name] as const),
);

const canonicalTrackerThrough = (throughId: number) =>
  new Map<number, string>(
    migrationEntries.filter(([id]) => id <= throughId).map(([id, name]) => [id, name] as const),
  );

const trackerCreatedAtById = (sql: SqlClient.SqlClient) =>
  sql<{ readonly migration_id: number; readonly created_at: string }>`
    SELECT migration_id, created_at FROM effect_sql_migrations ORDER BY migration_id ASC
  `.pipe(Effect.map((rows) => new Map(rows.map((row) => [row.migration_id, row.created_at]))));

describe("migration lineage aliases", () => {
  it("keeps every declared alias consistent with the current lineage", () => {
    for (const alias of MIGRATION_LINEAGE_ALIASES) {
      // The migration must still live at `currentId` under the historical name,
      // otherwise the alias silently stops repairing the databases it names.
      assert.strictEqual(
        canonicalNamesById.get(alias.currentId),
        alias.historicalName,
        `alias for ${alias.historicalName} no longer resolves to migration ${alias.currentId}`,
      );
      // The historical slot must still be a real divergence, and must still be
      // occupied — the repair renames the row to whatever lives there now.
      assert.isDefined(canonicalNamesById.get(alias.historicalId));
      assert.notStrictEqual(canonicalNamesById.get(alias.historicalId), alias.historicalName);
    }
  });

  it("repairs a released v0.5.5 tracker in place", () => {
    const recorded = canonicalTrackerThrough(53);
    recorded.set(54, "ProjectPullRequestPins");

    assert.deepStrictEqual(planMigrationLineageAliasRepairs(recorded), [
      { kind: "rename", migrationId: 54, name: "DurableProviderCommandDelivery" },
    ]);
  });

  it("replays the released Codex-profile repair after the upstream migration slots", () => {
    const recorded = canonicalTrackerThrough(99);
    recorded.set(100, "RecoverCodexThreadProfiles");

    assert.deepStrictEqual(planMigrationLineageAliasRepairs(recorded), [
      { kind: "remove", migrationId: 100 },
    ]);
  });

  it("declines when the tracker also diverges outside the alias", () => {
    const recorded = canonicalTrackerThrough(53);
    recorded.set(54, "ProjectPullRequestPins");
    // Development builds between v0.5.5 and v0.6.0 also claimed migration 55.
    recorded.set(55, "AgentGatewayOperations");

    assert.deepStrictEqual(planMigrationLineageAliasRepairs(recorded), []);
  });

  it("declines for a healthy tracker and for a foreign lineage", () => {
    assert.deepStrictEqual(
      planMigrationLineageAliasRepairs(canonicalTrackerThrough(latestMigrationId)),
      [],
    );

    const foreign = canonicalTrackerThrough(16);
    for (let id = 17; id <= 60; id++) foreign.set(id, `ForeignMigration${id}`);
    assert.deepStrictEqual(planMigrationLineageAliasRepairs(foreign), []);
  });
});

const releasedV055Layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

releasedV055Layer("released v0.5.5 database", (it) => {
  it.effect("reconciles the renumbered pins migration without replaying the lineage", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // Reproduce a database written by v0.5.5: canonical rows 1-53, then the
      // pins migration recorded under the ID that release shipped it at.
      yield* runMigrations({ toMigrationInclusive: 53 });
      yield* ProjectPullRequestPinsMigration;
      yield* sql`
        INSERT INTO project_pull_request_pins (project_id, repository_key, pull_request_number)
        VALUES ('project-v055', 'owner/repo', 7)
      `;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (54, 'ProjectPullRequestPins')
      `;

      const createdAtBefore = yield* trackerCreatedAtById(sql);
      const executed = yield* runMigrations();

      // Migration 54 is never replayed: its tracker row was renamed in place.
      assert.deepStrictEqual(
        executed.map(([id]) => id),
        migrationEntries.map(([id]) => id).filter((id) => id >= 55),
      );

      const rows = yield* trackerRows(sql);
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name]),
        migrationEntries.map(([id, name]) => [id, name]),
      );

      // Every pre-existing row survived as a row — a metadata fix-up, not a
      // delete-and-replay. `created_at` would change if rows were re-inserted.
      const createdAtAfter = yield* trackerCreatedAtById(sql);
      for (const [id, createdAt] of createdAtBefore) {
        assert.strictEqual(createdAtAfter.get(id), createdAt, `migration ${id} row was recreated`);
      }

      // The pins migration re-runs at 69 and must be a no-op over real data.
      const pins = yield* sql<{ readonly projectId: string; readonly number: number }>`
        SELECT project_id AS "projectId", pull_request_number AS "number"
        FROM project_pull_request_pins
      `;
      assert.deepStrictEqual(pins, [{ projectId: "project-v055", number: 7 }]);
    }),
  );
});

const divergedBeyondAliasLayer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

divergedBeyondAliasLayer("tracker that diverges beyond a known alias", (it) => {
  it.effect("still truncates and replays from the first divergence", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // A development build between v0.5.5 and v0.6.0: migration 54 matches the
      // alias but 55 was claimed by an unrelated migration, so this is not a
      // v0.5.5 database and must keep taking the existing replay path.
      yield* runMigrations({ toMigrationInclusive: 53 });
      yield* ProjectPullRequestPinsMigration;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (54, 'ProjectPullRequestPins'), (55, 'AgentGatewayOperations')
      `;

      const executed = yield* runMigrations();
      assert.deepStrictEqual(
        executed.map(([id]) => id),
        migrationEntries.map(([id]) => id).filter((id) => id >= 54),
      );

      const rows = yield* trackerRows(sql);
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name]),
        migrationEntries.map(([id, name]) => [id, name]),
      );
    }),
  );
});

layer("Auto-fix migration replay", (it) => {
  it.effect(
    "adds the optional alias to an existing Auto-fix table and preserves its watch on replay",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE IF EXISTS pull_request_auto_fix`;
        yield* sql`CREATE TABLE pull_request_auto_fix (
      thread_id TEXT NOT NULL, pull_request_url TEXT NOT NULL, status TEXT NOT NULL,
      pause_reason TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_handled_head_sha TEXT,
      updated_at TEXT NOT NULL, PRIMARY KEY (thread_id, pull_request_url)
    )`;
        yield* sql`INSERT INTO pull_request_auto_fix (thread_id, pull_request_url, status, attempts, last_handled_head_sha, updated_at)
      VALUES ('chat', 'https://github.com/o/r/pull/1', 'watching', 1, 'original-head', '2026-10-03T10:00:00.000Z')`;
        yield* PullRequestAutoFixMigration;
        yield* PullRequestAutoFixMigration;
        assert.include(
          yield* tableColumnNames(sql, "pull_request_auto_fix"),
          "requested_pull_request_url",
        );
        assert.include(
          yield* tableIndexNames(sql, "pull_request_auto_fix"),
          "pull_request_auto_fix_active_owner",
        );
        const rows = yield* sql<{
          thread_id: string;
          status: string;
          attempts: number;
          last_handled_head_sha: string;
          requested_pull_request_url: string | null;
        }>`SELECT thread_id, status, attempts, last_handled_head_sha, requested_pull_request_url FROM pull_request_auto_fix`;
        assert.deepStrictEqual(rows, [
          {
            thread_id: "chat",
            status: "watching",
            attempts: 1,
            last_handled_head_sha: "original-head",
            requested_pull_request_url: null,
          },
        ]);
      }),
  );
});

layer("Agent gateway notices migration (M0)", (it) => {
  it.effect("migration adds notices table idempotently", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 168 });
      yield* AgentGatewayNoticesMigration;
      yield* AgentGatewayNoticesMigration;
      assert.deepStrictEqual(yield* tableColumnNames(sql, "agent_gateway_notices"), [
        "notice_id",
        "scope",
        "scope_id",
        "thread_id",
        "kind",
        "dedupe_key",
        "payload_json",
        "created_at",
        "consumed_turn_id",
      ]);
      assert.include(
        yield* tableIndexNames(sql, "agent_gateway_notices"),
        "idx_agent_gateway_notices_pending",
      );
      const waitColumns = yield* tableColumnNames(sql, "agent_gateway_waits");
      for (const column of ["delivery_attempts", "deadline_at", "anchor_turn_id"]) {
        assert.strictEqual(waitColumns.filter((name) => name === column).length, 1);
      }
      yield* sql`INSERT INTO agent_gateway_notices
        (notice_id, scope, scope_id, thread_id, kind, dedupe_key, payload_json, created_at)
        VALUES ('n1', 'wait', 'w1', 't1', 'wait_closed', 'wait:w1:closed', '{}', '2026-12-08T00:00:00.000Z')`;
      const duplicate = yield* sql`INSERT INTO agent_gateway_notices
        (notice_id, scope, scope_id, thread_id, kind, dedupe_key, payload_json, created_at)
        VALUES ('n2', 'wait', 'w1', 't1', 'wait_closed', 'wait:w1:closed', '{}', '2026-12-08T00:00:00.000Z')`.pipe(
        Effect.as("inserted"),
        Effect.catch(() => Effect.succeed("rejected")),
      );
      assert.strictEqual(duplicate, "rejected");
    }),
  );
});

it.effect("preserves existing gateway waits and waves rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 167 });
    assert.notInclude(yield* tableColumnNames(sql, "agent_gateway_waits"), "delivery_attempts");
    yield* sql`INSERT INTO agent_gateway_waits
        (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at, state)
        VALUES ('w1', 'caller', 'turn-1', '{"r":1}', '["child"]', 7, '2026-12-01T00:00:00.000Z', 'waiting')`;
    yield* sql`INSERT INTO agent_gateway_awaited_dispatches
        (dispatch_id, kind, caller_thread_id, caller_turn_id, request_id, wait_id, fingerprint, pins_json, created_at)
        VALUES ('d1', 'send', 'caller', 'turn-1', 'req-1', 'w1', 'fp', '[]', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO agent_gateway_operations
        (operation_id, caller_thread_id, caller_turn_id, operation_kind, request_id, fingerprint,
         requested_count, plan_json, status, resume_context_json, created_at, updated_at)
        VALUES ('op1', 'caller', 'turn-1', 'create_threads', 'req-2', 'fp', 2, '{}', 'completed',
          '{"wave":1}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`;
    const readOld = Effect.all({
      dispatches: sql`SELECT * FROM agent_gateway_awaited_dispatches`,
      operations: sql`SELECT * FROM agent_gateway_operations`,
    });
    const before = yield* readOld;

    yield* runMigrations({ toMigrationInclusive: 168 });
    yield* AgentGatewayNoticesMigration;

    assert.deepStrictEqual(yield* readOld, before);
    assert.deepStrictEqual(
      yield* sql`SELECT wait_id, caller_turn_id, request_json, targets_json, registered_sequence,
          state, delivery_attempts, deadline_at, anchor_turn_id FROM agent_gateway_waits`,
      [
        {
          wait_id: "w1",
          caller_turn_id: "turn-1",
          request_json: '{"r":1}',
          targets_json: '["child"]',
          registered_sequence: 7,
          state: "waiting",
          delivery_attempts: 0,
          deadline_at: null,
          anchor_turn_id: null,
        },
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("restores a backup with pre-M0 rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A pre-M0 backup: the schema and tracker stop at 167 and hold live gateway rows.
    yield* runMigrations({ toMigrationInclusive: 167 });
    yield* sql`INSERT INTO agent_gateway_waits
        (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at, state, settled_at)
        VALUES ('w1', 'caller', 'turn-1', '{"r":1}', '["child"]', 7, '2026-12-01T00:00:00.000Z', 'waiting', NULL),
               ('w2', 'caller', 'turn-0', '{"r":0}', '["other"]', 3, '2026-11-30T00:00:00.000Z', 'dispatched', '2026-11-30T01:00:00.000Z')`;
    const oldWaitColumns = sql`SELECT wait_id, caller_thread_id, caller_turn_id, request_json, targets_json,
        registered_sequence, created_at, state, settled_at FROM agent_gateway_waits ORDER BY wait_id`;
    const before = yield* oldWaitColumns;

    // Restored backup starts on the new build: M0 runs once and leaves old values alone.
    yield* runMigrations();
    assert.deepStrictEqual(yield* oldWaitColumns, before);

    // Replay after M0 data exists (tracker behind the schema) keeps new and old values.
    yield* sql`UPDATE agent_gateway_waits SET delivery_attempts = 2,
        deadline_at = '2026-12-09T00:00:00.000Z', anchor_turn_id = 'turn-2' WHERE wait_id = 'w1'`;
    yield* sql`INSERT INTO agent_gateway_notices
        (notice_id, scope, scope_id, thread_id, kind, dedupe_key, payload_json, created_at)
        VALUES ('n1', 'wait', 'w2', 'caller', 'wait_closed', 'wait:w2:closed', '{}', '2026-12-08T00:00:00.000Z')`;
    const full = Effect.all({
      waits: sql`SELECT * FROM agent_gateway_waits ORDER BY wait_id`,
      notices: sql`SELECT * FROM agent_gateway_notices`,
    });
    const migrated = yield* full;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 168`;
    yield* runMigrations({ toMigrationInclusive: 168 });
    assert.deepStrictEqual(yield* full, migrated);
    assert.deepStrictEqual(
      (yield* trackerRows(sql)).find((row) => row.migration_id === 168),
      {
        migration_id: 168,
        name: "AgentGatewayNotices",
      },
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("adds hub delivery attempt columns idempotently", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 168 });
    yield* sql`INSERT INTO project_agent_receipts (request_id, project_id, operation, result_json, created_at)
        VALUES ('r1', 'p1', 'remember', '{"ok":true}', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO project_agent_event_inbox
        (inbox_id, project_id, source_thread_id, source_event_id, event_type, task_id, eligible_wake, created_at)
        VALUES ('i1', 'p1', 't1', 'e1', 'thread.turn-completed', NULL, 1, '2026-12-01T00:00:00.000Z')`;
    const readOld = Effect.all({
      receipts: sql`SELECT request_id, project_id, operation, result_json, created_at FROM project_agent_receipts`,
      inbox: sql`SELECT inbox_id, project_id, source_thread_id, source_event_id, event_type, task_id,
          eligible_wake, created_at FROM project_agent_event_inbox`,
    });
    const before = yield* readOld;

    yield* runMigrations({ toMigrationInclusive: 169 });
    yield* ProjectAgentDeliveryAttemptsMigration;

    assert.deepStrictEqual(yield* readOld, before);
    assert.strictEqual(
      (yield* tableColumnNames(sql, "project_agent_receipts")).filter((name) => name === "boot_id")
        .length,
      1,
    );
    assert.strictEqual(
      (yield* tableColumnNames(sql, "project_agent_event_inbox")).filter(
        (name) => name === "delivery_attempts",
      ).length,
      1,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT boot_id FROM project_agent_receipts WHERE request_id = 'r1'`,
      [{ boot_id: null }],
    );
    assert.deepStrictEqual(
      yield* sql`SELECT delivery_attempts FROM project_agent_event_inbox WHERE inbox_id = 'i1'`,
      [{ delivery_attempts: 0 }],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("orchestra columns are added idempotently", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 168 });
    assert.notInclude(yield* tableColumnNames(sql, "projection_threads"), "orchestra_role");
    yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
      VALUES ('old-thread', 'project-1', 'Old thread', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`;
    const before = yield* sql`SELECT * FROM projection_threads`;

    yield* runMigrations();
    yield* ProjectionThreadsOrchestraMigration;
    yield* ProjectionThreadsOrchestraMigration;

    const columns = yield* tableColumnNames(sql, "projection_threads");
    for (const column of ["orchestra_worker_json", "orchestra_role"]) {
      assert.strictEqual(columns.filter((name) => name === column).length, 1);
    }
    // Old columns untouched; new columns NULL (no backfill).
    // Explicit column list: a cached `SELECT *` statement would hide new columns.
    const oldColumns = Object.keys(before[0] ?? {}).join(", ");
    assert.deepStrictEqual(
      yield* sql.unsafe(`SELECT ${oldColumns} FROM projection_threads`),
      before,
    );
    assert.deepStrictEqual(
      yield* sql`SELECT orchestra_worker_json, orchestra_role FROM projection_threads`,
      [{ orchestra_worker_json: null, orchestra_role: null }],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect(
  "creates the decision resolver tables idempotently without touching existing tables",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 178 });
      const existingSchema = () =>
        sql.unsafe(
          "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE '%decision%' ORDER BY type, name",
        );
      const before = yield* existingSchema();
      yield* runMigrations({ toMigrationInclusive: 179 });
      yield* DecisionResolversMigration;
      assert.deepStrictEqual(yield* existingSchema(), before);
      assert.deepStrictEqual(yield* tableColumnNames(sql, "decision_resolver_projects"), [
        "resolver_id",
        "project_id",
      ]);
      assert.include(
        yield* tableIndexNames(sql, "decision_resolver_projects"),
        "idx_decision_resolver_projects_project",
      );
      const requestIndexes = yield* tableIndexNames(sql, "decision_requests");
      assert.include(requestIndexes, "idx_decision_requests_project_created");
      assert.include(requestIndexes, "idx_decision_requests_resolver_created");
      yield* sql`INSERT INTO decision_resolvers (resolver_id, name, kind, config_json, grant_json, created_at, updated_at)
      VALUES ('r1', 'Rule', 'rule', '{}', '{}', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')`;
      assert.deepStrictEqual(
        yield* sql`SELECT enabled, state, monthly_cap_usd_micros, secret_hint, deleted_at FROM decision_resolvers`,
        [
          {
            enabled: 1,
            state: "unchecked",
            monthly_cap_usd_micros: null,
            secret_hint: null,
            deleted_at: null,
          },
        ],
      );
      const insertRequest = (
        decisionId: string,
        idempotencyKey: string | null,
        callerKind = "agent",
      ) =>
        sql`INSERT INTO decision_requests (decision_id, project_id, caller_kind, resolver_id, type, question,
          spec_json, context_digest, status, idempotency_key, deadline_at, created_at)
        VALUES (${decisionId}, 'p1', ${callerKind}, 'r1', 'choice', 'q', '{}', 'sha256:x', 'pending',
          ${idempotencyKey}, '2026-12-09T00:01:00.000Z', '2026-12-09T00:00:00.000Z')`.pipe(
          Effect.as("inserted"),
          Effect.catch(() => Effect.succeed("rejected")),
        );
      assert.strictEqual(yield* insertRequest("d1", "k1"), "inserted");
      assert.strictEqual(yield* insertRequest("d2", "k1"), "rejected");
      assert.strictEqual(yield* insertRequest("d3", null), "inserted");
      assert.strictEqual(yield* insertRequest("d4", null), "inserted");
      assert.strictEqual(yield* insertRequest("d5", "k5", "human"), "rejected");
      assert.deepStrictEqual(
        yield* sql`SELECT cost_nano_usd, input_tokens, output_tokens FROM decision_requests WHERE decision_id = 'd1'`,
        [{ cost_nano_usd: 0, input_tokens: 0, output_tokens: 0 }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("orchestra migration replays without touching written orchestra values", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Bounded at 177: a full run would replay 182 and 183 too, which reconcileMigrationLineage does after a gap.
    // Restored backup on the new build: schema already has the columns, tracker is behind.
    yield* runMigrations({ toMigrationInclusive: 177 });
    yield* sql`INSERT INTO projection_threads
        (thread_id, project_id, title, created_at, updated_at, orchestra_worker_json, orchestra_role)
        VALUES ('t1', 'project-1', 'Coordinator', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
                '{"provider":"codex","model":"m"}', NULL),
               ('t2', 'project-1', 'Worker', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
                NULL, 'worker')`;
    const full = sql`SELECT thread_id, title, orchestra_worker_json, orchestra_role
        FROM projection_threads ORDER BY thread_id`;
    const before = yield* full;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 177`;

    yield* runMigrations({ toMigrationInclusive: 177 });

    assert.deepStrictEqual(yield* full, before);
    assert.deepStrictEqual((yield* trackerRows(sql)).at(-1), {
      migration_id: 177,
      name: "ProjectionThreadsOrchestra",
    });
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("adds restart continuation table idempotently", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 169 });
    const threadsBefore = yield* sql`SELECT * FROM projection_threads`;

    yield* runMigrations({ toMigrationInclusive: 183 });
    yield* ThreadRestartContinuationsMigration;

    assert.deepStrictEqual(yield* sql`SELECT * FROM projection_threads`, threadsBefore);
    assert.deepStrictEqual(yield* tableColumnNames(sql, "thread_restart_continuations"), [
      "thread_id",
      "turn_id",
      "attempts",
      "last_boot_id",
      "updated_at",
    ]);
    yield* sql`INSERT INTO thread_restart_continuations (thread_id, turn_id, updated_at)
        VALUES ('t1', 'turn1', '2026-12-09T00:00:00.000Z')`;
    assert.deepStrictEqual(
      yield* sql`SELECT attempts, last_boot_id FROM thread_restart_continuations`,
      [{ attempts: 0, last_boot_id: null }],
    );
    const duplicate = yield* Effect.exit(
      sql`INSERT INTO thread_restart_continuations (thread_id, turn_id, updated_at)
          VALUES ('t1', 'turn1', '2026-12-09T00:00:01.000Z')`,
    );
    assert.strictEqual(duplicate._tag, "Failure");
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("restores a backup with project agent rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A pre-M3 backup: the schema and tracker stop at 168 and hold live hub rows from 109.
    yield* runMigrations({ toMigrationInclusive: 168 });
    yield* sql`INSERT INTO project_agent_receipts (request_id, project_id, operation, result_json, created_at)
        VALUES ('r1', 'p1', 'remember', '{"ok":true}', '2026-12-01T00:00:00.000Z'),
               ('r2', 'p1', 'report', '{"ok":false}', '2026-12-02T00:00:00.000Z')`;
    yield* sql`INSERT INTO project_agent_event_inbox
        (inbox_id, project_id, source_thread_id, source_event_id, event_type, task_id, eligible_wake, created_at)
        VALUES ('i1', 'p1', 't1', 'e1', 'thread.turn-completed', NULL, 1, '2026-12-01T00:00:00.000Z'),
               ('i2', 'p1', 't2', 'e2', 'thread.turn-completed', 'task-1', 0, '2026-12-02T00:00:00.000Z')`;
    yield* sql`INSERT INTO project_agent_cursors
        (project_id, processed_through_inbox_id, frozen_from_inbox_id, frozen_to_inbox_id, coordinator_busy, updated_at)
        VALUES ('p1', 'i1', NULL, NULL, 0, '2026-12-02T00:00:00.000Z')`;
    const oldColumns = Effect.all({
      receipts: sql`SELECT request_id, project_id, operation, result_json, created_at
          FROM project_agent_receipts ORDER BY request_id`,
      inbox: sql`SELECT inbox_id, project_id, source_thread_id, source_event_id, event_type, task_id,
          eligible_wake, created_at FROM project_agent_event_inbox ORDER BY inbox_id`,
      cursors: sql`SELECT * FROM project_agent_cursors`,
    });
    const before = yield* oldColumns;

    // Restored backup starts on the new build: M3 runs once and leaves old values alone.
    yield* runMigrations();
    assert.deepStrictEqual(yield* oldColumns, before);
    assert.deepStrictEqual(
      yield* sql`SELECT inbox_id, delivery_attempts FROM project_agent_event_inbox ORDER BY inbox_id`,
      [
        { inbox_id: "i1", delivery_attempts: 0 },
        { inbox_id: "i2", delivery_attempts: 0 },
      ],
    );

    // Replay after M3 data exists (tracker behind the schema) keeps new and old values.
    yield* sql`UPDATE project_agent_receipts SET boot_id = 'boot-1' WHERE request_id = 'r1'`;
    yield* sql`UPDATE project_agent_event_inbox SET delivery_attempts = 3 WHERE inbox_id = 'i2'`;
    const full = Effect.all({
      receipts: sql`SELECT * FROM project_agent_receipts ORDER BY request_id`,
      inbox: sql`SELECT * FROM project_agent_event_inbox ORDER BY inbox_id`,
      cursors: sql`SELECT * FROM project_agent_cursors`,
    });
    const migrated = yield* full;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 169`;
    yield* runMigrations();
    assert.deepStrictEqual(yield* full, migrated);
    assert.deepStrictEqual(
      (yield* trackerRows(sql)).find((row) => row.migration_id === 169),
      { migration_id: 169, name: "ProjectAgentDeliveryAttempts" },
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("restores a pre-restart-continuation backup and replays across an ID gap", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // A restored backup taken before 183: tracker at 169 with existing rows.
    yield* runMigrations({ toMigrationInclusive: 169 });
    yield* sql`INSERT INTO project_agent_receipts (request_id, project_id, operation, result_json, created_at, boot_id)
        VALUES ('r1', 'p1', 'remember', '{"ok":true}', '2026-12-01T00:00:00.000Z', 'boot-0')`;
    const readOld = sql`SELECT * FROM project_agent_receipts ORDER BY request_id`;
    const before = yield* readOld;

    yield* runMigrations();
    assert.deepStrictEqual(yield* readOld, before);
    yield* sql`INSERT INTO thread_restart_continuations (thread_id, turn_id, attempts, last_boot_id, updated_at)
        VALUES ('t1', 'turn1', 2, 'boot-1', '2026-12-09T00:00:00.000Z')`;
    const readAll = Effect.all({
      old: readOld,
      continuations: sql`SELECT * FROM thread_restart_continuations`,
    });
    const migrated = yield* readAll;

    // A lower reserved ID merged later leaves a tracker gap; lineage reconciliation
    // re-runs every migration from the gap, including 183, over live data.
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 169`;
    yield* runMigrations();
    assert.deepStrictEqual(yield* readAll, migrated);
    assert.deepStrictEqual(
      (yield* trackerRows(sql)).filter(
        (row) => row.migration_id === 169 || row.migration_id === 183,
      ),
      [
        { migration_id: 169, name: "ProjectAgentDeliveryAttempts" },
        { migration_id: 183, name: "ThreadRestartContinuations" },
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

// BOTN-01: the five upstream v1.8.x migrations live at 187-191 (185 and 186 stay reserved).
const upstreamMateMigrations = [
  [187, "ManagedAttachmentThumbnailQuota"],
  [188, "SynMate"],
  [189, "SynMateMessageState"],
  [190, "SynMateApprovalRules"],
  [191, "InboxChatRecaps"],
] as const;

// Upstream v2.0.0 appended ImportedScopedAuth (upstream 152); the fork carries it at 192.
// Upstream v2.1.0 appended 153-156; the fork carries them at 193-196.
// Upstream v2.2.0 appended MateParallelTasks (upstream 157); the fork carries it at 197.
const migrationsAfterMates = [
  [192, "ImportedScopedAuth"],
  [193, "ArchivedAntigravityUsageIdentity"],
  [194, "AutomationWatchGate"],
  [195, "MateMemoryCapture"],
  [196, "ShellSnapshotRevision"],
  [197, "MateParallelTasks"],
] as const;
const upstreamMateMigrationsThroughLatest = [...upstreamMateMigrations, ...migrationsAfterMates];

const insertClaimedAttachment = (sql: SqlClient.SqlClient) =>
  sql`INSERT INTO managed_attachment_blobs (
      attachment_id, owner_thread_id, owner_kind, owner_id, kind, original_name, mime_type,
      reserved_bytes, size_bytes, sha256, relative_path, state, claim_command_id,
      claim_message_id, claimed_at, created_at, updated_at
    ) VALUES (
      'att-1', 'thread-1', 'message', 'owner-1', 'image', 'shot.png', 'image/png', 10, 10,
      ${"a".repeat(64)}, 'att/att-1.png', 'claimed', 'cmd-1', 'msg-1',
      '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'
    )`;

const insertMateRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`UPDATE managed_attachment_blobs SET thumbnail_bytes = 4 WHERE attachment_id = 'att-1'`;
    yield* sql`INSERT INTO mate_profiles (
        project_id, kind, role, mascot_shape, mascot_color, scope_json, autonomy,
        pinned_skills_json, pinned, revision, created_at, updated_at
      ) VALUES ('mate-1', 'main', 'Lead', 'blob', 'blue', '{}', 'ask', '[]', 1, 3,
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO mate_settings (id, settings_json, updated_at)
      VALUES (1, '{"recapMode":"task"}', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO mate_message_reactions (thread_id, message_id, emoji, created_at)
      VALUES ('thread-1', 'msg-1', '👍', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO mate_read_marks (project_id, read_at, marked_unread)
      VALUES ('mate-1', '2026-12-01T00:00:00.000Z', 1)`;
    yield* sql`INSERT INTO mate_approval_rules (project_id, request_kind, command, created_at)
      VALUES ('mate-1', 'command', 'bun run test', '2026-12-01T00:00:00.000Z')`;
    yield* sql`INSERT INTO inbox_chat_recaps (
        recap_id, thread_id, project_id, turn_id, outcome, recap, needs_you, created_at
      ) VALUES ('recap-1', 'thread-1', 'project-1', 'turn-1', 'completed', 'Done', 1,
        '2026-12-01T00:00:00.000Z')`;
  });

const readMateRows = (sql: SqlClient.SqlClient) =>
  Effect.all({
    attachments: sql`SELECT attachment_id, thumbnail_bytes FROM managed_attachment_blobs`,
    profiles: sql`SELECT * FROM mate_profiles`,
    settings: sql`SELECT * FROM mate_settings`,
    reactions: sql`SELECT * FROM mate_message_reactions`,
    marks: sql`SELECT * FROM mate_read_marks`,
    rules: sql`SELECT * FROM mate_approval_rules`,
    recaps: sql`SELECT * FROM inbox_chat_recaps`,
  });

describe("upstream Mates migrations 187-191", () => {
  it("registers the five upstream migrations at 187-191 and leaves 185 and 186 free", () => {
    assert.deepStrictEqual(
      migrationEntries
        .filter(([id]) => id > 184 && id <= 191)
        .map(([id, name]) => [id, name] as const),
      [...upstreamMateMigrations],
    );
  });

  it.effect("upgrades a v1.0.54 database by applying only the five, without re-running", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // v1.0.54 shipped the lineage through 184 (DecisionRequestOutcome).
      yield* runMigrations({ toMigrationInclusive: 184 });
      yield* insertClaimedAttachment(sql);
      yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at)
        VALUES ('keep', 'project', 'Keep this', '2026-12-01', '2026-12-01')`;
      const readExisting = Effect.all({
        threads: sql`SELECT thread_id, title FROM projection_threads`,
        attachments: sql`SELECT attachment_id, state, size_bytes FROM managed_attachment_blobs`,
      });
      const existingBefore = yield* readExisting;
      const trackerBefore = yield* trackerRows(sql);

      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, upstreamMateMigrationsThroughLatest);
      assert.deepStrictEqual(yield* readExisting, existingBefore);
      assert.deepStrictEqual(
        yield* sql`SELECT thumbnail_bytes FROM managed_attachment_blobs WHERE attachment_id = 'att-1'`,
        [{ thumbnail_bytes: 0 }],
      );
      assert.deepStrictEqual(yield* trackerRows(sql), [
        ...trackerBefore,
        ...upstreamMateMigrationsThroughLatest.map(([migration_id, name]) => ({
          migration_id,
          name,
        })),
      ]);

      // Nothing re-runs, and the Mates tables accept rows.
      assert.deepStrictEqual(yield* runMigrations(), []);
      yield* insertMateRows(sql);
      assert.lengthOf((yield* readMateRows(sql)).recaps, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("replays 187-191 over live Mates data when a lower reserved ID lands later", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 184 });
      yield* insertClaimedAttachment(sql);
      yield* runMigrations();
      yield* insertMateRows(sql);
      const before = yield* readMateRows(sql);

      // 185/186 merged after 187-191 leave a tracker gap below the high-water mark;
      // reconcileMigrationLineage then re-runs every migration from the gap.
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 184`;
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed, [
        [184, "DecisionRequestOutcome"],
        ...upstreamMateMigrationsThroughLatest,
      ]);
      assert.deepStrictEqual(yield* readMateRows(sql), before);
      assert.deepStrictEqual(
        (yield* trackerRows(sql)).map((row) => [row.migration_id, row.name]),
        migrationEntries.map(([id, name]) => [id, name]),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("repairs a pre-release merge database that recorded the five at 185-189", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The unreleased merge build (16e7da69f) applied the same five at 185-189.
      yield* runMigrations({ toMigrationInclusive: 184 });
      yield* insertClaimedAttachment(sql);
      yield* ManagedAttachmentThumbnailQuotaMigration;
      yield* SynMateMigration;
      yield* SynMateMessageStateMigration;
      yield* SynMateApprovalRulesMigration;
      yield* InboxChatRecapsMigration;
      for (const [index, [, name]] of upstreamMateMigrations.entries()) {
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${185 + index}, ${name})`;
      }
      yield* insertMateRows(sql);
      const before = yield* readMateRows(sql);

      // 187 now names a different migration, so the tracker is replayed from 187;
      // all five are idempotent, so the replay keeps every row.
      assert.deepStrictEqual(yield* runMigrations(), upstreamMateMigrationsThroughLatest);
      assert.deepStrictEqual(yield* readMateRows(sql), before);
      const tracker = (yield* trackerRows(sql)).map((row) => [row.migration_id, row.name]);
      // 185/186 keep their stale names until hub messaging claims those IDs; that divergence
      // replays from 185 again, which these idempotent migrations tolerate.
      assert.deepStrictEqual(
        tracker.filter(([id]) => (id as number) >= 185),
        [
          [185, "ManagedAttachmentThumbnailQuota"],
          [186, "SynMate"],
          ...upstreamMateMigrationsThroughLatest,
        ],
      );
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
});
