import { createHmac } from "node:crypto";

import {
  EXTERNAL_MCP_PUSH_EVENT_TYPE,
  ProjectId,
  ThreadId,
  TurnId,
  type ExternalMcpUpsertBotBindingInput,
} from "@synara/contracts";
import { Effect, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";

import {
  SecretStoreError,
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../../auth/Services/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderDiscoveryService } from "../../provider/Services/ProviderDiscoveryService.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ExternalMcpRepositoryLive } from "./ExternalMcpRepository.ts";
import { ExternalMcpService } from "../Services/ExternalMcpService.ts";
import { ExternalMcpServiceLive, makeExternalMcpService } from "./ExternalMcpService.ts";
import {
  pushCursorConsumerName,
  pushSigningSecretName,
  pushUrlSecretName,
} from "../push/destinations.ts";
import { makePushOutbox } from "../push/pushOutbox.ts";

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

interface FakeSecretStore {
  readonly secrets: Map<string, Uint8Array>;
  failRemove: boolean;
}

const makeFakeSecretStore = (): FakeSecretStore => ({ secrets: new Map(), failRemove: false });

const fakeSecretStoreShape = (store: FakeSecretStore) =>
  ({
    get: (name) => Effect.sync(() => store.secrets.get(name) ?? null),
    set: (name, value) => Effect.sync(() => void store.secrets.set(name, value)),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) =>
      store.failRemove
        ? Effect.fail(new SecretStoreError({ message: "keychain locked" }))
        : Effect.sync(() => void store.secrets.delete(name)),
  }) satisfies ServerSecretStoreShape;

const makeLayer = (store: FakeSecretStore) =>
  ExternalMcpServiceLive.pipe(
    Layer.provideMerge(ExternalMcpRepositoryLive),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(Layer.succeed(ServerSecretStore, fakeSecretStoreShape(store))),
    Layer.provideMerge(
      Layer.succeed(ProjectionSnapshotQuery, {
        getShellSnapshot: () =>
          Effect.die("project authorization must not hydrate a shell snapshot"),
        getThreadShellById: () => Effect.succeed({ _tag: "None" }),
        getProjectShellById: (projectId: string) =>
          Effect.succeed(
            projectId === project.id
              ? Option.some({ id: project.id, workspaceRoot: project.workspaceRoot })
              : Option.none(),
          ),
      } as never),
    ),
    Layer.provideMerge(
      Layer.succeed(ProviderDiscoveryService, {
        listModels: ({ provider }: { readonly provider: string }) =>
          Effect.succeed({
            models: provider === "codex" ? [{ slug: "gpt-5.5", name: "GPT-5.5" }] : [],
            source: "test",
          }),
      } as never),
    ),
    Layer.provideMerge(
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
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(Layer.succeed(ServerConfig, { baseDir: "/tmp/synara-test" } as never)),
  );

const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>>>,
  store: FakeSecretStore = makeFakeSecretStore(),
) => Effect.runPromise(effect.pipe(Effect.provide(makeLayer(store))));

const createPairedIntegration = (service: ExternalMcpService["Service"]) =>
  service.createIntegration({
    name: "Push revoke",
    projectIds: [ProjectId.makeUnsafe("project-allowed")],
    capabilities: ["projects:read"],
  });

/** Inserts a destination row, its cursor and both secrets, as the destinations service does. */
const seedDestination = (store: FakeSecretStore, destinationId: string, integrationId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
        project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
      VALUES (${destinationId}, ${integrationId}, '["project-allowed"]', 'own-threads',
        'active', 'c', 'u', ${`external-mcp-push:${destinationId}`})`;
    yield* sql`INSERT INTO orchestration_consumer_state (consumer_name, last_acked_sequence,
        created_at, updated_at) VALUES (${pushCursorConsumerName(destinationId)}, 0, 'c', 'u')`;
    store.secrets.set(pushUrlSecretName(destinationId), new TextEncoder().encode("https://x"));
    store.secrets.set(pushSigningSecretName(destinationId), new TextEncoder().encode("s"));
  });

const seedDelivery = (destinationId: string, dedupeKey: string, state: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO external_mcp_push_outbox (delivery_id, destination_id, dedupe_key,
        envelope_json, state, next_attempt_at, claim_owner, lease_until, expires_at,
        created_at, updated_at)
      VALUES (${`${destinationId}:${dedupeKey}`}, ${destinationId}, ${dedupeKey}, '{}',
        ${state}, 'n', ${state === "sending" ? "sender-1" : null},
        ${state === "sending" ? "2999-01-01T00:00:00.000Z" : null}, 'e', 'c', 'u')`;
  });

const readPushState = (destinationId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const destinations = yield* sql`SELECT destination_id FROM external_mcp_push_destinations
      WHERE destination_id = ${destinationId}`;
    const cursors = yield* sql`SELECT consumer_name FROM orchestration_consumer_state
      WHERE consumer_name = ${pushCursorConsumerName(destinationId)}`;
    const deliveries = yield* sql<{
      readonly dedupeKey: string;
      readonly state: string;
      readonly leaseUntil: string | null;
    }>`SELECT dedupe_key AS "dedupeKey", state, lease_until AS "leaseUntil"
      FROM external_mcp_push_outbox WHERE destination_id = ${destinationId}
      ORDER BY dedupe_key`;
    return { destinations: destinations.length, cursors: cursors.length, deliveries };
  });

const pushEnvelope = {
  type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
  kind: "turn-completed",
  threadId: ThreadId.makeUnsafe("thread-1"),
  projectId: ProjectId.makeUnsafe("project-allowed"),
  turnId: TurnId.makeUnsafe("turn-1"),
  occurredAt: "2026-12-09T00:00:00.000Z",
} as const;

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
  });

  it("revoking cancels pending deliveries and removes the destination and its secrets", async () => {
    const store = makeFakeSecretStore();
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const created = yield* createPairedIntegration(service);
        const integrationId = created.integration.integrationId;
        yield* seedDestination(store, "dest-1", integrationId);
        yield* seedDestination(store, "dest-other", "integration-other");
        for (const state of ["pending", "sending", "received", "done", "failed"]) {
          yield* seedDelivery("dest-1", state, state);
        }
        yield* seedDelivery("dest-other", "pending", "pending");

        expect(yield* service.revokeIntegration(integrationId)).toBe(true);

        const state = yield* readPushState("dest-1");
        expect(state.destinations).toBe(0);
        expect(state.cursors).toBe(0);
        expect(state.deliveries).toEqual([
          { dedupeKey: "done", state: "done", leaseUntil: null },
          { dedupeKey: "failed", state: "failed", leaseUntil: null },
          { dedupeKey: "pending", state: "canceled", leaseUntil: null },
          { dedupeKey: "received", state: "canceled", leaseUntil: null },
          { dedupeKey: "sending", state: "canceled", leaseUntil: null },
        ]);
        expect(store.secrets.has(pushUrlSecretName("dest-1"))).toBe(false);
        expect(store.secrets.has(pushSigningSecretName("dest-1"))).toBe(false);
        const outbox = yield* makePushOutbox();
        expect(
          yield* outbox.enqueue({
            destinationId: "dest-1",
            dedupeKey: "after-revoke",
            envelope: pushEnvelope,
          }),
        ).toEqual({ outcome: "destination-missing" });

        // Other integrations keep their destination, secrets and deliveries.
        const other = yield* readPushState("dest-other");
        expect(other.destinations).toBe(1);
        expect(other.deliveries.map((row) => row.state)).toEqual(["pending"]);
        expect(store.secrets.has(pushUrlSecretName("dest-other"))).toBe(true);
      }),
      store,
    );
  });

  it("revoking twice is safe and retries a destination whose secrets were not removed", async () => {
    const store = makeFakeSecretStore();
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const created = yield* createPairedIntegration(service);
        const integrationId = created.integration.integrationId;
        yield* seedDestination(store, "dest-1", integrationId);
        yield* seedDelivery("dest-1", "pending", "pending");

        store.failRemove = true;
        expect(yield* service.revokeIntegration(integrationId)).toBe(true);
        const retained = yield* readPushState("dest-1");
        expect(retained.destinations).toBe(1);
        expect(retained.deliveries.map((row) => row.state)).toEqual(["canceled"]);
        const outbox = yield* makePushOutbox();
        expect(
          yield* outbox.enqueue({
            destinationId: "dest-1",
            dedupeKey: "while-retained",
            envelope: pushEnvelope,
          }),
        ).toEqual({ outcome: "destination-missing" });

        store.failRemove = false;
        expect(yield* service.revokeIntegration(integrationId)).toBe(false);
        const cleaned = yield* readPushState("dest-1");
        expect(cleaned.destinations).toBe(0);
        expect(cleaned.cursors).toBe(0);
        expect(store.secrets.size).toBe(0);
        expect(yield* service.revokeIntegration(integrationId)).toBe(false);
      }),
      store,
    );
  });

  it("sweeps destinations of revoked integrations when the service starts", async () => {
    const store = makeFakeSecretStore();
    await run(
      Effect.gen(function* () {
        const service = yield* loadServiceWithProject;
        const created = yield* createPairedIntegration(service);
        const integrationId = created.integration.integrationId;
        yield* seedDestination(store, "dest-1", integrationId);
        store.failRemove = true;
        yield* service.revokeIntegration(integrationId);
        expect((yield* readPushState("dest-1")).destinations).toBe(1);
        store.failRemove = false;
        // Build the service again on the same database, as a restart does.
        yield* makeExternalMcpService;
        expect((yield* readPushState("dest-1")).destinations).toBe(0);
        expect(store.secrets.size).toBe(0);
      }),
      store,
    );
  });
});
