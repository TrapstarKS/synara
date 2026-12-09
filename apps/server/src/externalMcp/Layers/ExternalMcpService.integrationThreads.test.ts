import { ProjectId } from "@synara/contracts";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderDiscoveryService } from "../../provider/Services/ProviderDiscoveryService.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ExternalMcpRepository } from "../Services/ExternalMcpRepository.ts";
import { ExternalMcpService } from "../Services/ExternalMcpService.ts";
import { externalSendCommandId } from "../sendCommandId.ts";
import { ExternalMcpRepositoryLive } from "./ExternalMcpRepository.ts";
import { ExternalMcpServiceLive } from "./ExternalMcpService.ts";

const layer = ExternalMcpServiceLive.pipe(
  Layer.provideMerge(ExternalMcpRepositoryLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(
    Layer.succeed(ProjectionSnapshotQuery, {
      getShellSnapshot: () => Effect.die("integration threads must not hydrate a shell snapshot"),
      getThreadShellById: () => Effect.succeed({ _tag: "None" }),
    } as never),
  ),
  // Listing integration threads never reads secrets, provider models or settings.
  Layer.provide(
    Layer.succeed(ServerSecretStore, {
      get: () => Effect.die("integration threads must not read secrets"),
    } as never),
  ),
  Layer.provide(Layer.succeed(ProviderDiscoveryService, {} as never)),
  Layer.provide(Layer.succeed(ProviderHealth, {} as never)),
  Layer.provide(ServerSettingsService.layerTest()),
  Layer.provide(Layer.succeed(ServerConfig, { baseDir: "/tmp/synara-test" } as never)),
);

const run = <A, E>(
  effect: Effect.Effect<A, E, ExternalMcpService | ExternalMcpRepository | SqlClient.SqlClient>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)));

const insertProject = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
      ) VALUES (
        ${projectId}, ${projectId}, ${`/tmp/${projectId}`}, '[]',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', NULL
      )
    `;
  });

const insertThread = (threadId: string, projectId: string, deletedAt: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode,
        interaction_mode, env_mode, created_at, updated_at, deleted_at
      ) VALUES (
        ${threadId}, ${projectId}, ${threadId}, '{"provider":"codex","model":"gpt-5-codex"}',
        'full-access', 'default', 'local',
        '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', ${deletedAt}
      )
    `;
  });

const createdTask = (input: {
  integrationId: string;
  threadId: string;
  projectId: string;
  now: string;
}) =>
  Effect.gen(function* () {
    const repository = yield* ExternalMcpRepository;
    const sql = yield* SqlClient.SqlClient;
    // Created tasks without a finished turn hold capacity; this test seeds several at once.
    yield* sql`
      UPDATE external_mcp_integrations SET concurrency_limit = 100
      WHERE integration_id = ${input.integrationId}
    `;
    const operationId = `operation-${input.threadId}`;
    const requestId = `request-${input.threadId}`;
    const reserved = yield* repository.reserveOperation({
      operationId,
      integrationId: input.integrationId,
      requestId,
      fingerprint: `fingerprint-${input.threadId}`,
      requestedCount: 1,
      planJson: "{}",
      now: input.now,
    });
    expect(reserved.kind).toBe("reserved");
    yield* repository.registerTask({
      integrationId: input.integrationId,
      operationId,
      requestId,
      threadId: input.threadId,
      projectId: input.projectId,
      now: input.now,
    });
    yield* repository.markTaskStatus({ operationId, status: "created", now: input.now });
  });

const auditedSend = (input: {
  integrationId: string;
  requestId: string;
  threadId: string;
  now: string;
  outcome?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO external_mcp_audit_log (
        audit_id, integration_id, tool, request_id, project_id, runtime_mode,
        environment, outcome, created_task_ids_json, detail, created_at
      ) VALUES (
        ${`audit-${input.requestId}`}, ${input.integrationId}, 'synara_send_message',
        ${input.requestId}, NULL, NULL, NULL, ${input.outcome ?? "success"}, '[]', NULL, ${input.now}
      )
    `;
    yield* sql`
      INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error
      ) VALUES (
        ${externalSendCommandId(input.integrationId, input.requestId)}, 'thread',
        ${input.threadId}, ${input.now}, 1, 'accepted', NULL
      )
    `;
  });

describe("ExternalMcpService.listIntegrationThreads", () => {
  it("lists created and continued threads inside the integration's project grant", async () => {
    const result = await run(
      Effect.gen(function* () {
        const service = yield* ExternalMcpService;
        yield* insertProject("project-granted");
        yield* insertProject("project-outside");
        const { integration } = yield* service.createIntegration({
          name: "agentes.chat",
          projectIds: [ProjectId.makeUnsafe("project-granted")],
          capabilities: ["projects:read", "tasks:create", "tasks:read", "tasks:write"],
          expiresInDays: 30,
        });
        const integrationId = integration.integrationId;

        yield* insertThread("thread-created", "project-granted");
        yield* createdTask({
          integrationId,
          threadId: "thread-created",
          projectId: "project-granted",
          now: "2026-12-09T01:00:00.000Z",
        });
        // Created outside the grant (for example after the grant narrowed): hidden.
        yield* insertThread("thread-outside", "project-outside");
        yield* createdTask({
          integrationId,
          threadId: "thread-outside",
          projectId: "project-outside",
          now: "2026-12-09T02:00:00.000Z",
        });
        // Deleted threads disappear.
        yield* insertThread("thread-deleted", "project-granted", "2026-12-09T03:30:00.000Z");
        yield* createdTask({
          integrationId,
          threadId: "thread-deleted",
          projectId: "project-granted",
          now: "2026-12-09T03:00:00.000Z",
        });
        // A thread the owner started, continued by the integration.
        yield* insertThread("thread-continued", "project-granted");
        yield* auditedSend({
          integrationId,
          requestId: "send-1",
          threadId: "thread-continued",
          now: "2026-12-09T04:00:00.000Z",
        });
        // A later send to a thread it created keeps it "created" with the newer timestamp.
        yield* auditedSend({
          integrationId,
          requestId: "send-2",
          threadId: "thread-created",
          now: "2026-12-09T05:00:00.000Z",
        });
        // A failed send never counts.
        yield* insertThread("thread-failed-send", "project-granted");
        yield* auditedSend({
          integrationId,
          requestId: "send-3",
          threadId: "thread-failed-send",
          now: "2026-12-09T06:00:00.000Z",
          outcome: "error",
        });
        return yield* service.listIntegrationThreads({ limit: 50 });
      }),
    );

    expect(result.threads).toEqual([
      {
        threadId: "thread-created",
        integrationId: expect.any(String),
        integrationName: "agentes.chat",
        origin: "created",
        lastActivityAt: "2026-12-09T05:00:00.000Z",
      },
      {
        threadId: "thread-continued",
        integrationId: expect.any(String),
        integrationName: "agentes.chat",
        origin: "continued",
        lastActivityAt: "2026-12-09T04:00:00.000Z",
      },
    ]);
  });

  it("drops threads of revoked integrations and caps the list", async () => {
    const result = await run(
      Effect.gen(function* () {
        const service = yield* ExternalMcpService;
        yield* insertProject("project-granted");
        const active = yield* service.createIntegration({
          name: "active",
          projectScope: "all",
          projectIds: [],
          capabilities: ["projects:read", "tasks:create", "tasks:read"],
          expiresInDays: 30,
        });
        const revoked = yield* service.createIntegration({
          name: "revoked",
          projectScope: "all",
          projectIds: [],
          capabilities: ["projects:read", "tasks:create", "tasks:read"],
          expiresInDays: 30,
        });
        for (const [index, integration] of [active, revoked, active, active].entries()) {
          const threadId = `thread-${index}`;
          yield* insertThread(threadId, "project-granted");
          yield* createdTask({
            integrationId: integration.integration.integrationId,
            threadId,
            projectId: "project-granted",
            now: `2026-12-09T0${index}:00:00.000Z`,
          });
        }
        yield* service.revokeIntegration(revoked.integration.integrationId);
        return yield* service.listIntegrationThreads({ limit: 2 });
      }),
    );

    expect(result.threads.map((thread) => thread.threadId)).toEqual(["thread-3", "thread-2"]);
    expect(result.threads.every((thread) => thread.integrationName === "active")).toBe(true);
  });
});
