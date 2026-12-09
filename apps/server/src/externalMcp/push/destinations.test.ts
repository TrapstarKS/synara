import { assert, describe, it } from "@effect/vitest";
import { ExternalMcpBotBinding } from "@synara/contracts";
import { Effect, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SecretStoreError } from "../../auth/Services/ServerSecretStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { ExternalMcpError } from "../Services/ExternalMcpService.ts";
import type { ExternalMcpIntegrationRecord } from "../Services/ExternalMcpRepository.ts";
import {
  makePushDestinations,
  pushCursorConsumerName,
  pushSigningSecretName,
  pushUrlSecretName,
  type PushDestinationsDeps,
} from "./destinations.ts";

// Fake values only; never real credentials.
const FAKE_SECRET = "fake-signing-secret-0001";
const FAKE_SECRET_ROTATED = "fake-signing-secret-0002";
const HOST = "https://hub.example.test";
const FAKE_URL = `${HOST}/api/hooks/synara/fake-token-abc`;

const integration = (
  overrides: Partial<ExternalMcpIntegrationRecord> = {},
): ExternalMcpIntegrationRecord => ({
  integrationId: "i1",
  name: "Fake bot",
  clientKind: "codex",
  audience: "synara.external-mcp",
  credentialHash: "hash",
  capabilities: [],
  projectScope: "selected",
  projectIds: ["p1", "p2"],
  createdAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  lastUsedAt: null,
  pairedAt: null,
  revokedAt: null,
  rateLimitPerMinute: 60,
  concurrencyLimit: 2,
  ...overrides,
});

const off = { state: "off", expiresAt: null } as const;
const binding = (bindingId: string, integrationId: string, projectId: string) =>
  Schema.decodeUnknownSync(ExternalMcpBotBinding)({
    bindingId,
    integrationId,
    callerOrg: "org-fake",
    callerAgentId: `agent-${bindingId}`,
    agentLabel: "Fake agent",
    projectId,
    capabilities: ["tasks:create"],
    writeGrants: { tasks: off, interrupt: off, automations: off, memory: off },
    runtimeCeiling: "approval-required",
    envCeiling: "local",
    defaults: {},
    threadTitleTemplate: "Fake {key}",
    docPaths: [],
    ownerNotes: "",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
const BINDINGS = [binding("b-bcb", "i1", "p1"), binding("b-p2", "i1", "p2")];

const setup = (
  options: { hostedWorkspaceUrl?: string | undefined; failSecretSet?: boolean } = {},
) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const secrets = new Map<string, string>();
    let ids = 0;
    const deps: PushDestinationsDeps = {
      secretStore: {
        set: (name, value) =>
          options.failSecretSet && name.endsWith(":secret")
            ? Effect.fail(new SecretStoreError({ message: "disk full" }))
            : Effect.sync(() => void secrets.set(name, new TextDecoder().decode(value))),
        remove: (name) => Effect.sync(() => void secrets.delete(name)),
      },
      externalMcp: {
        assertActive: (integrationId) =>
          integrationId === "revoked"
            ? Effect.fail(
                new ExternalMcpError({ code: "external_credential_inactive", message: "x" }),
              )
            : Effect.void,
        assertProject: (client, projectId) =>
          client.allowedProjectIds.has(projectId)
            ? Effect.void
            : Effect.fail(
                new ExternalMcpError({ code: "project_denied", message: "x", status: 403 }),
              ),
      },
      repository: {
        getIntegrationById: (integrationId) =>
          Effect.succeed(
            integrationId === "missing"
              ? null
              : integrationId === "all"
                ? integration({ integrationId, projectScope: "all", projectIds: [] })
                : integration({ integrationId }),
          ),
        listActiveProjects: () =>
          Effect.succeed([
            { id: "p1", title: "One" },
            { id: "p9", title: "Nine" },
          ]),
        listBotBindings: (integrationId) =>
          Effect.succeed(BINDINGS.filter((entry) => entry.integrationId === integrationId)),
      },
      hostedWorkspaceUrl: Effect.succeed(
        "hostedWorkspaceUrl" in options ? options.hostedWorkspaceUrl : `${HOST}/workspace`,
      ),
      now: () => "2026-12-09T00:00:00.000Z",
      makeId: () => `d${++ids}`,
    };
    const service = yield* makePushDestinations(deps);
    return { service, secrets };
  });

const errorCode = <A, R>(effect: Effect.Effect<A, ExternalMcpError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.code),
  );

const baseInput = { integrationId: "i1", projectIds: ["p1"], url: FAKE_URL, secret: FAKE_SECRET };

describe("push destinations", () => {
  it.effect("stores URL and secret only in the secret store, never in SQLite or views", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { service, secrets } = yield* setup();
      yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id,
          stream_version, event_type, occurred_at, command_id, causation_event_id,
          correlation_id, actor_kind, payload_json, metadata_json)
        VALUES ('e1', 'thread', 't1', 1, 'thread.created', 'o', NULL, NULL, NULL, 'user',
          '{}', '{}')`;
      const view = yield* service.create({ ...baseInput, projectIds: ["p1", "p2", "p1"] });

      assert.deepEqual(view, {
        destinationId: "d1",
        integrationId: "i1",
        projectIds: ["p1", "p2"],
        originFilter: "own-threads",
        status: "active",
        bindingId: null,
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      });
      assert.equal(secrets.get(pushUrlSecretName("d1")), FAKE_URL);
      assert.equal(secrets.get(pushSigningSecretName("d1")), FAKE_SECRET);

      const dump = JSON.stringify([
        yield* sql`SELECT * FROM external_mcp_push_destinations`,
        yield* service.list(),
        yield* service.get("d1"),
      ]);
      assert.notInclude(dump, FAKE_SECRET);
      assert.notInclude(dump, "fake-token-abc");
      assert.notInclude(dump, HOST);

      const cursor = yield* sql<{ readonly seq: number }>`
        SELECT last_acked_sequence AS seq FROM orchestration_consumer_state
        WHERE consumer_name = ${pushCursorConsumerName("d1")}`;
      const [max] = yield* sql<{ readonly seq: number }>`
        SELECT MAX(sequence) AS seq FROM orchestration_events`;
      assert.deepEqual(cursor, [{ seq: max!.seq }]);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("refuses http, foreign hosts, userinfo and an unconfigured allowlist", () =>
    Effect.gen(function* () {
      const { service, secrets } = yield* setup();
      for (const url of [
        "http://hub.example.test/hook",
        "https://evil.example.test/hook",
        "https://user:pw@hub.example.test/hook",
        "https://hub.example.test:8443/hook",
        "not a url",
      ]) {
        assert.equal(yield* errorCode(service.create({ ...baseInput, url })), "invalid_push_url");
      }
      assert.equal(secrets.size, 0);
      assert.lengthOf(yield* service.list(), 0);

      const unconfigured = yield* setup({ hostedWorkspaceUrl: undefined });
      assert.equal(
        yield* errorCode(unconfigured.service.create(baseInput)),
        "push_host_not_configured",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("requires projects within the integration scope and an active integration", () =>
    Effect.gen(function* () {
      const { service, secrets } = yield* setup();
      assert.equal(
        yield* errorCode(service.create({ ...baseInput, projectIds: ["p1", "p3"] })),
        "project_denied",
      );
      assert.equal(
        yield* errorCode(service.create({ ...baseInput, projectIds: [] })),
        "invalid_projects",
      );
      assert.equal(
        yield* errorCode(service.create({ ...baseInput, integrationId: "revoked" })),
        "external_credential_inactive",
      );
      assert.equal(
        yield* errorCode(service.create({ ...baseInput, integrationId: "missing" })),
        "integration_not_found",
      );
      assert.equal(
        yield* errorCode(service.create({ ...baseInput, secret: "short" })),
        "invalid_push_secret",
      );
      assert.equal(secrets.size, 0);

      const all = yield* service.create({
        ...baseInput,
        integrationId: "all",
        projectIds: ["p9"],
      });
      assert.deepEqual(all.projectIds, ["p9"]);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("accepts a binding of the integration whose project it covers", () =>
    Effect.gen(function* () {
      const { service, secrets } = yield* setup();
      for (const bindingId of ["b-unknown", "b-p2"]) {
        assert.equal(
          yield* errorCode(service.create({ ...baseInput, bindingId })),
          "invalid_binding",
        );
      }
      // A binding of another integration is refused too.
      assert.equal(
        yield* errorCode(service.create({ ...baseInput, integrationId: "i2", bindingId: "b-bcb" })),
        "invalid_binding",
      );
      assert.equal(secrets.size, 0);

      const routed = yield* service.create({ ...baseInput, bindingId: " b-bcb " });
      assert.equal(routed.bindingId, "b-bcb");
      const plain = yield* service.create({ ...baseInput, bindingId: null });
      assert.isNull(plain.bindingId);
      assert.deepEqual(
        (yield* service.list({ integrationId: "i1" })).map((view) => view.bindingId),
        ["b-bcb", null],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("routes an existing destination to a binding it covers, and back", () =>
    Effect.gen(function* () {
      const { service } = yield* setup();
      const created = yield* service.create({ ...baseInput, bindingId: null });
      for (const bindingId of ["b-unknown", "b-p2"]) {
        assert.equal(
          yield* errorCode(service.setBinding({ destinationId: created.destinationId, bindingId })),
          "invalid_binding",
        );
      }
      assert.equal(
        yield* errorCode(service.setBinding({ destinationId: "missing", bindingId: null })),
        "destination_not_found",
      );

      const routed = yield* service.setBinding({
        destinationId: created.destinationId,
        bindingId: " b-bcb ",
      });
      assert.equal(routed.bindingId, "b-bcb");
      const cleared = yield* service.setBinding({
        destinationId: created.destinationId,
        bindingId: null,
      });
      assert.isNull(cleared.bindingId);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("rotation replaces only the secret; remove deletes row, cursor and secrets", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { service, secrets } = yield* setup();
      yield* service.create(baseInput);
      yield* sql`UPDATE external_mcp_push_destinations SET status = 'needs-reconfigure'
        WHERE destination_id = 'd1'`;

      const rotated = yield* service.rotateSecret({
        destinationId: "d1",
        secret: FAKE_SECRET_ROTATED,
      });
      assert.notInclude(JSON.stringify(rotated), FAKE_SECRET_ROTATED);
      // Rotating is the owner's fix for a paused destination: it resumes deliveries.
      assert.equal(rotated.status, "active");
      assert.equal(secrets.get(pushSigningSecretName("d1")), FAKE_SECRET_ROTATED);
      assert.equal(secrets.get(pushUrlSecretName("d1")), FAKE_URL);
      assert.equal(
        yield* errorCode(service.rotateSecret({ destinationId: "nope", secret: FAKE_SECRET })),
        "destination_not_found",
      );

      assert.isTrue(yield* service.remove("d1"));
      assert.equal(secrets.size, 0);
      assert.isNull(yield* service.get("d1"));
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_consumer_state
          WHERE consumer_name = ${pushCursorConsumerName("d1")}`,
        0,
      );
      assert.isFalse(yield* service.remove("d1"));
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("a failed secret write leaves no row and no partial secret", () =>
    Effect.gen(function* () {
      const { service, secrets } = yield* setup({ failSecretSet: true });
      assert.equal(yield* errorCode(service.create(baseInput)), "secret_store_error");
      assert.equal(secrets.size, 0);
      assert.lengthOf(yield* service.list(), 0);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
});
