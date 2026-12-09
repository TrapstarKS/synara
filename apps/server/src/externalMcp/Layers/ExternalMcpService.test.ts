import { createHmac } from "node:crypto";

import { ProjectId, type ExternalMcpUpsertBotBindingInput } from "@synara/contracts";
import { Effect, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderDiscoveryService } from "../../provider/Services/ProviderDiscoveryService.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ExternalMcpRepositoryLive } from "./ExternalMcpRepository.ts";
import { ExternalMcpService } from "../Services/ExternalMcpService.ts";
import { ExternalMcpServiceLive } from "./ExternalMcpService.ts";

const project = {
  id: "project-allowed",
  title: "Allowed project",
  workspaceRoot: "/tmp/allowed-project",
};

const insertProject = (input: typeof project) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
      ) VALUES (
        ${input.id}, ${input.title}, ${input.workspaceRoot}, '[]',
        '2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z', NULL
      )
    `;
  });

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

const loadServiceWithProject = Effect.gen(function* () {
  yield* insertProject(project);
  return yield* ExternalMcpService;
});

const layer = ExternalMcpServiceLive.pipe(
  Layer.provideMerge(ExternalMcpRepositoryLive),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(
    Layer.succeed(ProjectionSnapshotQuery, {
      getShellSnapshot: () => Effect.die("project authorization must not hydrate a shell snapshot"),
      getThreadShellById: () => Effect.succeed({ _tag: "None" }),
      getProjectShellById: (projectId: string) =>
        Effect.succeed(
          projectId === project.id
            ? Option.some({ id: project.id, workspaceRoot: project.workspaceRoot })
            : Option.none(),
        ),
    } as never),
  ),
  Layer.provide(
    Layer.succeed(ProviderDiscoveryService, {
      listModels: ({ provider }: { readonly provider: string }) =>
        Effect.succeed({
          models: provider === "codex" ? [{ slug: "gpt-5.5", name: "GPT-5.5" }] : [],
          source: "test",
        }),
    } as never),
  ),
  Layer.provide(
    Layer.succeed(ProviderHealth, {
      getStatuses: Effect.succeed([
        {
          provider: "codex",
          instanceId: "codex",
          driver: "codex",
          status: "ready",
          available: true,
          authStatus: "authenticated",
          checkedAt: "2026-07-20T00:00:00.000Z",
        },
      ]),
    } as never),
  ),
  Layer.provide(ServerSettingsService.layerTest()),
  // Fresh per run, so no secret outlives its test.
  Layer.provideMerge(
    Layer.sync(ServerSecretStore, () => {
      const secrets = new Map<string, Uint8Array>();
      return {
        get: (name: string) => Effect.succeed(secrets.get(name) ?? null),
        set: (name: string, value: Uint8Array) => Effect.sync(() => void secrets.set(name, value)),
        getOrCreateRandom: () => Effect.die("not used"),
        remove: (name: string) => Effect.sync(() => void secrets.delete(name)),
      };
    }),
  ),
  Layer.provide(Layer.succeed(ServerConfig, { baseDir: "/tmp/synara-test" } as never)),
);

const run = <A, E>(
  effect: Effect.Effect<A, E, ExternalMcpService | SqlClient.SqlClient | ServerSecretStore>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)));

describe("ExternalMcpService", () => {
  it("keeps browser, server, and provider-session tokens outside the MCP audience", async () => {
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        for (const token of [
          "sagw_session_provider-token",
          "eyJraW5kIjoic2Vzc2lvbiJ9.browser-session",
          "generic-server-auth-token",
        ]) {
          const result = yield* service.verifyCredential(token).pipe(Effect.exit);
          expect(result._tag).toBe("Failure");
        }
      }),
    );
  });

  it("issues one pairing exchange, verifies it, and revokes it immediately", async () => {
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const created = yield* service.createIntegration({
          name: "Codex",
          projectIds: [ProjectId.makeUnsafe("project-allowed")],
          capabilities: ["projects:read", "tasks:create", "tasks:read", "tasks:wait"],
          expiresInDays: 30,
        });
        expect(created.setupCommand).toContain("mcp");
        expect(created.setupCommand).toContain("pair");
        expect(created.setupCommand).toContain("syn_pair_v1_");
        expect(created.stdio.command).toBe(process.execPath);
        expect(created.stdio.args).toContain(created.integration.integrationId);
        expect(created.stdio.args).toContain("/tmp/synara-test");
        expect(JSON.stringify(created.integration)).not.toContain("credential");
        const credential = "syn_mcp_v1_client-generated-secret";
        const paired = yield* service.pair(created.pairingCode, credential);
        expect(paired.credential).toBe(credential);
        expect((yield* service.verifyCredential(paired.credential)).integration.integrationId).toBe(
          created.integration.integrationId,
        );
        const retry = yield* service.pair(created.pairingCode, credential);
        expect(retry.credential).toBe(credential);
        const secondPair = yield* service
          .pair(created.pairingCode, "syn_mcp_v1_different-secret")
          .pipe(Effect.exit);
        expect(secondPair._tag).toBe("Failure");
        expect(yield* service.revokeIntegration(created.integration.integrationId)).toBe(true);
        const revoked = yield* service.verifyCredential(paired.credential).pipe(Effect.exit);
        expect(revoked._tag).toBe("Failure");
      }),
    );
  });

  it("grants every current and future project with the all-projects scope", async () => {
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const created = yield* service.createIntegration({
          name: "All projects",
          projectScope: "all",
          capabilities: ["projects:read", "tasks:create", "tasks:read", "tasks:wait"],
        });
        expect(created.integration.projectScope).toBe("all");
        expect(created.integration.allowedProjects.map((grant) => grant.projectId)).toEqual([
          "project-allowed",
        ]);
        const paired = yield* service.pair(created.pairingCode, "syn_mcp_v1_all-scope-secret");
        const client = yield* service.verifyCredential(paired.credential);
        expect(client.allowedProjectIds.has("project-allowed")).toBe(true);
        yield* insertProject({
          id: "project-added-later",
          title: "Added later",
          workspaceRoot: "/tmp/added-later",
        });
        const refreshed = yield* service.verifyCredential(paired.credential);
        expect(refreshed.allowedProjectIds.has("project-added-later")).toBe(true);
        yield* service.assertProject(refreshed, "project-added-later");
        yield* service.assertActive(created.integration.integrationId);
      }),
    );
  });

  it("requires at least one project when the scope is selected", async () => {
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const result = yield* service
          .createIntegration({
            name: "No projects",
            capabilities: ["projects:read"],
          })
          .pipe(Effect.exit);
        expect(result._tag).toBe("Failure");
      }),
    );
  });

  it("rejects unknown project grants at management time", async () => {
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const result = yield* service
          .createIntegration({
            name: "Unknown project",
            projectIds: [ProjectId.makeUnsafe("project-not-allowed")],
            capabilities: ["projects:read"],
          })
          .pipe(Effect.exit);
        expect(result._tag).toBe("Failure");
      }),
    );
  });

  it("surfaces repository audit completion failures to the gateway boundary", async () => {
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const sql = yield* SqlClient.SqlClient;
        const created = yield* service.createIntegration({
          name: "Audit failure",
          projectIds: [ProjectId.makeUnsafe("project-allowed")],
          capabilities: ["projects:read"],
        });
        const paired = yield* service.pair(created.pairingCode, "syn_mcp_v1_audit-failure-secret");
        const client = yield* service.verifyCredential(paired.credential);
        const auditId = yield* service.beginAudit(client, {
          tool: "synara_list_allowed_projects",
        });
        yield* sql`
          CREATE TRIGGER reject_external_mcp_audit_finish
          BEFORE UPDATE ON external_mcp_audit_log
          BEGIN
            SELECT RAISE(FAIL, 'audit finish rejected');
          END
        `;

        const exit = yield* service.finishAudit({ auditId, outcome: "success" }).pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
        yield* sql`DROP TRIGGER reject_external_mcp_audit_finish`;
      }),
    );
  });

  describe("bot bindings and caller identity", () => {
    const ISSUER = "https://bots.traphub.xyz";
    const AUDIENCE = "hub.example.test";
    const ORG = "org-pessoal";

    const pairedClient = (capabilities: ExternalMcpUpsertBotBindingInput["capabilities"]) =>
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const created = yield* service.createIntegration({
          name: "agentes.chat",
          projectIds: [ProjectId.makeUnsafe(project.id)],
          capabilities,
        });
        const integrationId = created.integration.integrationId;
        const paired = yield* service.pair(created.pairingCode, `syn_mcp_v1_${integrationId}`);
        return {
          service,
          integrationId,
          client: yield* service.verifyCredential(paired.credential),
        };
      });

    const bindingInput = (
      integrationId: string,
      overrides: Partial<ExternalMcpUpsertBotBindingInput> = {},
    ): ExternalMcpUpsertBotBindingInput => {
      const off = { state: "off", expiresAt: null } as const;
      return {
        integrationId,
        callerOrg: ORG,
        callerAgentId: "agent-bcb",
        agentLabel: "BCB",
        projectId: ProjectId.makeUnsafe(project.id),
        capabilities: ["projects:read", "tasks:create", "runtime:local", "runtime:full-access"],
        writeGrants: { tasks: off, interrupt: off, automations: off, memory: off },
        runtimeCeiling: "full-access",
        envCeiling: "local",
        defaults: { provider: "codex", model: "gpt-5.5", environment: "local" },
        threadTitleTemplate: "Brainrot {key}",
        docPaths: ["PROJECT_NOTES_2.luau", "UpdateLogs/"],
        ownerNotes: "",
        ...overrides,
      };
    };

    const sign = (secret: string, claims: Record<string, unknown>) => {
      const unsigned = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
      return `${unsigned}.${createHmac("sha256", Buffer.from(secret, "utf8")).update(unsigned).digest("base64url")}`;
    };
    let jtiCounter = 0;
    const statement = (secret: string, agent = "agent-bcb") => {
      const iat = Math.floor(Date.now() / 1000);
      jtiCounter += 1;
      return {
        "chat.agentes/caller": sign(secret, {
          iss: ISSUER,
          aud: AUDIENCE,
          org: ORG,
          agent,
          conn: "conn-1",
          iat,
          exp: iat + 60,
          jti: `jti-${Date.now()}-${jtiCounter}`,
          channel: "extra-claim-is-ignored",
        }),
      };
    };

    const failureCode = <A>(effect: Effect.Effect<A, { readonly code: string }, never>) =>
      effect.pipe(
        Effect.flip,
        Effect.map((error) => error.code),
      );

    it("owns tasks per agent: another agent reads only with tasks:read-project on the project", async () => {
      await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { service, integrationId, client } = yield* pairedClient([
            "projects:read",
            "tasks:read",
            "tasks:read-project",
          ]);
          const now = "2026-07-20T00:01:00.000Z";
          for (const [threadId, callerAgentId] of [
            ["thread-bcb", "agent-bcb"],
            ["thread-legacy", null],
          ] as const) {
            yield* sql`
              INSERT INTO external_mcp_operations (
                operation_id, integration_id, request_id, fingerprint, requested_count,
                plan_json, status, result_json, error_json, created_at, updated_at
              ) VALUES (
                ${`op-${threadId}`}, ${integrationId}, ${`req-${threadId}`}, ${threadId}, 1,
                '[]', 'completed', NULL, NULL, ${now}, ${now}
              )
            `;
            yield* sql`
              INSERT INTO external_mcp_tasks (
                integration_id, operation_id, request_id, thread_id, project_id, status,
                caller_agent_id, created_at, updated_at
              ) VALUES (
                ${integrationId}, ${`op-${threadId}`}, ${`req-${threadId}`}, ${threadId},
                ${project.id}, 'created', ${callerAgentId}, ${now}, ${now}
              )
            `;
          }
          const binding = (projectId: string, capabilities: ReadonlyArray<string>) =>
            ({ projectId, capabilities }) as never;
          const asAgent = (
            agentId: string,
            capabilities: ReadonlyArray<string>,
            bindings: ReadonlyArray<never>,
          ) => ({
            ...client,
            capabilities: new Set(capabilities) as typeof client.capabilities,
            caller: { agentId, bindings },
          });
          const readCode = (target: typeof client, threadId: string) =>
            service.assertTaskRead(target, threadId).pipe(
              Effect.as("ok"),
              Effect.catch((error) => Effect.succeed(error.code)),
            );

          const bcb = asAgent(
            "agent-bcb",
            ["projects:read", "tasks:read"],
            [binding(project.id, ["projects:read", "tasks:read"])],
          );
          const radarReadOnly = asAgent(
            "agent-radar",
            ["projects:read", "tasks:read"],
            [binding(project.id, ["projects:read", "tasks:read"])],
          );
          // The project grant sits on another project's binding: it does not reach this one.
          const radarElsewhere = asAgent(
            "agent-radar",
            ["projects:read", "tasks:read", "tasks:read-project"],
            [
              binding(project.id, ["projects:read", "tasks:read"]),
              binding("project-other", ["tasks:read-project"]),
            ],
          );
          const radarProject = asAgent(
            "agent-radar",
            ["projects:read", "tasks:read", "tasks:read-project"],
            [binding(project.id, ["tasks:read", "tasks:read-project"])],
          );

          expect(yield* readCode(bcb, "thread-bcb")).toBe("ok");
          expect(yield* readCode(radarReadOnly, "thread-bcb")).toBe("task_denied");
          expect(yield* readCode(radarElsewhere, "thread-bcb")).toBe("task_denied");
          expect(yield* readCode(radarProject, "thread-bcb")).toBe("ok");
          // Legacy tasks and calls without caller identity keep integration ownership.
          expect(yield* readCode(radarReadOnly, "thread-legacy")).toBe("ok");
          expect(yield* readCode(client, "thread-bcb")).toBe("ok");

          expect([...(yield* service.listOwnedTaskThreadIds(bcb))]).toEqual(["thread-bcb"]);
          expect([...(yield* service.listOwnedTaskThreadIds(radarProject))]).toEqual([]);
          expect([...(yield* service.listOwnedTaskThreadIds(client))].toSorted()).toEqual([
            "thread-bcb",
            "thread-legacy",
          ]);
        }),
      );
    });

    it("stores a binding inside the binding ceiling even when the integration grants less", async () => {
      await run(
        Effect.gen(function* () {
          const { service, integrationId } = yield* pairedClient(["projects:read"]);
          const stored = yield* service.upsertBotBinding(bindingInput(integrationId));
          expect(stored.bindingId).toMatch(/^mcp_bind_/);
          expect(stored.capabilities).toContain("tasks:create");
          const updated = yield* service.upsertBotBinding(
            bindingInput(integrationId, { bindingId: stored.bindingId, agentLabel: "BCB 2" }),
          );
          expect(updated.agentLabel).toBe("BCB 2");
          expect(yield* failureCode(service.upsertBotBinding(bindingInput(integrationId)))).toBe(
            "binding_conflict",
          );
        }),
      );
    });

    it("rejects bindings that reach past the grant, ceilings, catalog or project root", async () => {
      await run(
        Effect.gen(function* () {
          const { service, integrationId } = yield* pairedClient(["projects:read"]);
          const reject = (overrides: Partial<ExternalMcpUpsertBotBindingInput>) =>
            failureCode(service.upsertBotBinding(bindingInput(integrationId, overrides)));
          yield* insertProject({ id: "project-other", title: "Other", workspaceRoot: "/tmp/o" });
          expect(yield* reject({ projectId: ProjectId.makeUnsafe("project-other") })).toBe(
            "project_denied",
          );
          expect(yield* reject({ capabilities: ["projects:read", "computer:control"] })).toBe(
            "capability_denied",
          );
          expect(yield* reject({ capabilities: ["projects:read", "runtime:local"] })).toBe(
            "invalid_binding",
          );
          expect(
            yield* reject({
              runtimeCeiling: "approval-required",
              defaults: { runtimeMode: "full-access" },
            }),
          ).toBe("invalid_binding");
          expect(yield* reject({ envCeiling: "worktree" })).toBe("invalid_binding");
          for (const docPath of ["../secrets", "/etc/passwd", "C:\\x", "~/notes", "a/../../b"]) {
            expect(yield* reject({ docPaths: [docPath] })).toBe("invalid_binding");
          }
          expect(yield* reject({ defaults: { provider: "codex", model: "no-such-model" } })).toBe(
            "invalid_binding_defaults",
          );
          expect(yield* reject({ defaults: { model: "gpt-5.5" } })).toBe("invalid_binding");
        }),
      );
    });

    it("keeps the caller secret in the secret store only and verifies signed statements", async () => {
      await run(
        Effect.gen(function* () {
          const { service, integrationId, client } = yield* pairedClient(["projects:read"]);
          const secrets = yield* ServerSecretStore;
          const sql = yield* SqlClient.SqlClient;
          yield* service.upsertBotBinding(bindingInput(integrationId));

          expect(yield* service.verifyCaller(client, statement("x".repeat(43)))).toBeNull();

          const set = yield* service.setCallerIdentity(integrationId, {
            required: true,
            issuer: ISSUER,
            audience: AUDIENCE.toUpperCase(),
            org: ORG,
          });
          const secret = set.generatedSecret!;
          expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
          expect(set.config.audience).toBe(AUDIENCE);
          const stored = yield* secrets.get(`external-mcp-caller:${integrationId}`);
          expect(new TextDecoder().decode(stored!)).toBe(secret);
          const dump = yield* sql<{ readonly row: string }>`
            SELECT caller_identity_json AS row FROM external_mcp_integrations
          `;
          expect(JSON.stringify(dump)).not.toContain(secret);

          const meta = statement(secret);
          const verified = yield* service.verifyCaller(client, meta);
          expect(verified?.claims.agent).toBe("agent-bcb");
          expect(verified?.bindings.map((binding) => binding.callerOrg)).toEqual([ORG]);
          expect(yield* failureCode(service.verifyCaller(client, meta))).toBe("caller_required");
          expect(yield* failureCode(service.verifyCaller(client, undefined))).toBe(
            "caller_required",
          );
          expect(
            (yield* service.verifyCaller(client, statement(secret, "agent-x")))?.bindings,
          ).toEqual([]);

          const rotated = yield* service.rotateCallerSecret(integrationId);
          expect(rotated.generatedSecret).not.toBe(secret);
          expect(yield* failureCode(service.verifyCaller(client, statement(secret)))).toBe(
            "caller_required",
          );

          yield* service.disableCallerIdentity(integrationId);
          expect(yield* secrets.get(`external-mcp-caller:${integrationId}`)).toBeNull();
          expect(yield* service.verifyCaller(client, undefined)).toBeNull();
        }),
      );
    });

    it("accepts a pasted host secret without echoing it and refuses weak ones", async () => {
      await run(
        Effect.gen(function* () {
          const { service, integrationId, client } = yield* pairedClient(["projects:read"]);
          const pasted = "pasted-host-secret-0123456789-abcdefghij";
          const set = yield* service.setCallerIdentity(integrationId, {
            required: false,
            issuer: ISSUER,
            audience: AUDIENCE,
            org: ORG,
            secret: pasted,
          });
          expect(set.generatedSecret).toBeUndefined();
          expect(JSON.stringify(set)).not.toContain(pasted);
          expect((yield* service.verifyCaller(client, statement(pasted)))?.claims.org).toBe(ORG);
          // Optional identity: a bad statement falls back to the integration scope.
          expect(yield* service.verifyCaller(client, statement("wrong".repeat(10)))).toBeNull();
          for (const weak of ["short", `${"a".repeat(32)},b`, `${"a".repeat(32)} b`]) {
            expect(yield* failureCode(service.rotateCallerSecret(integrationId, weak))).toBe(
              "invalid_caller_secret",
            );
          }
        }),
      );
    });
    it("reports the binding capability union only with the identity state (BOT-115)", async () => {
      await run(
        Effect.gen(function* () {
          const { service, integrationId } = yield* pairedClient(["projects:read"]);
          expect(yield* service.getBotCapabilities(integrationId)).toEqual({
            callerRequired: false,
            unionCapabilities: [],
          });
          yield* service.upsertBotBinding(
            bindingInput(integrationId, {
              capabilities: ["projects:read", "tasks:write", "runtime:local"],
              runtimeCeiling: "approval-required",
            }),
          );
          yield* service.setCallerIdentity(integrationId, {
            required: true,
            issuer: ISSUER,
            audience: AUDIENCE,
            org: ORG,
          });
          expect(yield* service.getBotCapabilities(integrationId)).toEqual({
            callerRequired: true,
            unionCapabilities: ["projects:read", "runtime:local", "tasks:write"],
          });
          expect(yield* failureCode(service.getBotCapabilities("mcp_int_missing"))).toBe(
            "integration_not_found",
          );
        }),
      );
    });

    it("moves bindings, identity and the caller secret when an integration is replaced", async () => {
      await run(
        Effect.gen(function* () {
          const old = yield* pairedClient(["projects:read"]);
          const secrets = yield* ServerSecretStore;
          yield* old.service.upsertBotBinding(bindingInput(old.integrationId));
          const set = yield* old.service.setCallerIdentity(old.integrationId, {
            required: true,
            issuer: ISSUER,
            audience: AUDIENCE,
            org: ORG,
          });
          const secret = set.generatedSecret!;

          // An unpaired replacement is refused and nothing moves.
          const unpaired = yield* old.service.createIntegration({
            name: "agentes.chat",
            projectIds: [ProjectId.makeUnsafe(project.id)],
            capabilities: ["projects:read"],
          });
          expect(
            yield* failureCode(
              old.service.revokeIntegration(old.integrationId, {
                replacedByIntegrationId: unpaired.integration.integrationId,
              }),
            ),
          ).toBe("invalid_replacement");
          expect(
            (yield* old.service.verifyCaller(old.client, statement(secret)))?.claims.agent,
          ).toBe("agent-bcb");

          const created = yield* old.service.createIntegration({
            name: "agentes.chat",
            projectIds: [ProjectId.makeUnsafe(project.id)],
            capabilities: ["projects:read", "tasks:write"],
          });
          const paired = yield* old.service.pair(created.pairingCode, "syn_mcp_v1_replacement");
          const next = {
            service: old.service,
            integrationId: created.integration.integrationId,
            client: yield* old.service.verifyCredential(paired.credential),
          };
          expect(
            yield* old.service.revokeIntegration(old.integrationId, {
              replacedByIntegrationId: next.integrationId,
            }),
          ).toBe(true);
          expect(yield* secrets.get(`external-mcp-caller:${old.integrationId}`)).toBeNull();
          expect(
            yield* failureCode(old.service.verifyCredential(`syn_mcp_v1_${old.integrationId}`)),
          ).toBe("external_credential_invalid");

          const verified = yield* next.service.verifyCaller(next.client, statement(secret));
          expect(verified?.claims.agent).toBe("agent-bcb");
          expect(verified?.bindings.map((binding) => binding.integrationId)).toEqual([
            next.integrationId,
          ]);
          expect(yield* failureCode(next.service.verifyCaller(next.client, undefined))).toBe(
            "caller_required",
          );
        }),
      );
    });
  });
});
