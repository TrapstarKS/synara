// The push destination RPC owner boundary (BOT-37). These tests iterate the handler map so a
// newly added push destination RPC is guarded by construction, and they run the real
// destination service and outbox to prove no response ever carries the URL or the secret.
import { ProjectId, ThreadId, WS_METHODS } from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import { ExternalMcpError } from "./externalMcp/Services/ExternalMcpService";
import type { ExternalMcpIntegrationRecord } from "./externalMcp/Services/ExternalMcpRepository";
import { makePushDestinations, type PushDestinationsShape } from "./externalMcp/push/destinations";
import { makePushOutbox } from "./externalMcp/push/pushOutbox";
import { runMigrations } from "./persistence/Migrations";
import * as NodeSqliteClient from "./persistence/NodeSqliteClient";
import { provideWsConnectionSession } from "./wsConnectionSessions";
import {
  EXTERNAL_MCP_LOOPBACK_ONLY_MESSAGE,
  makeExternalMcpPushRpcHandlers,
} from "./wsExternalMcpPushRpc";

// Fake values only; never real credentials.
const FAKE_SECRET = "fake-signing-secret-0001";
const FAKE_SECRET_ROTATED = "fake-signing-secret-0002";
const HOST = "https://hub.example.test";
const FAKE_URL = `${HOST}/api/hooks/synara/fake-token-abc`;

const CLIENT_SESSION = {
  role: "client" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "paired-client" },
};
const OWNER_SESSION = {
  role: "owner" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "owner" },
};

const SAMPLE_INPUTS: Record<string, unknown> = {
  [WS_METHODS.serverListExternalMcpPushDestinations]: {},
  [WS_METHODS.serverCreateExternalMcpPushDestination]: {
    integrationId: "i1",
    projectIds: ["p1"],
    url: FAKE_URL,
    secret: FAKE_SECRET,
  },
  [WS_METHODS.serverRotateExternalMcpPushDestinationSecret]: {
    destinationId: "d1",
    secret: FAKE_SECRET_ROTATED,
  },
  [WS_METHODS.serverSetExternalMcpPushDestinationBinding]: {
    destinationId: "d1",
    bindingId: null,
  },
  [WS_METHODS.serverRemoveExternalMcpPushDestination]: { destinationId: "d1" },
  [WS_METHODS.serverReadExternalMcpPushDeliveryStatus]: { destinationId: "d1" },
};

type AnyHandlers = Record<string, (input?: unknown) => Effect.Effect<unknown, unknown>>;

function spyDeps() {
  const touched = vi.fn();
  const record =
    (name: string) =>
    (..._args: unknown[]) => {
      touched(name);
      return Effect.die(new Error(`unexpected call to ${name}`));
    };
  const destinations: PushDestinationsShape = {
    create: record("create"),
    list: record("list"),
    get: record("get"),
    rotateSecret: record("rotateSecret"),
    setBinding: record("setBinding"),
    remove: record("remove"),
  };
  return { destinations, outbox: { deliveryStats: record("deliveryStats") }, touched };
}

const integration = (integrationId: string): ExternalMcpIntegrationRecord => ({
  integrationId,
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
});

const realHandlers = Effect.gen(function* () {
  yield* runMigrations();
  const secrets = new Map<string, string>();
  let ids = 0;
  const destinations = yield* makePushDestinations({
    secretStore: {
      set: (name, value) =>
        Effect.sync(() => void secrets.set(name, new TextDecoder().decode(value))),
      remove: (name) => Effect.sync(() => void secrets.delete(name)),
    },
    externalMcp: {
      assertActive: () => Effect.void,
      assertProject: (client, projectId) =>
        client.allowedProjectIds.has(projectId)
          ? Effect.void
          : Effect.fail(
              new ExternalMcpError({ code: "project_denied", message: "x", status: 403 }),
            ),
    },
    repository: {
      getIntegrationById: (integrationId) => Effect.succeed(integration(integrationId)),
      listActiveProjects: () => Effect.succeed([]),
      listBotBindings: () => Effect.succeed([]),
    },
    hostedWorkspaceUrl: Effect.succeed(`${HOST}/workspace`),
    now: () => "2026-12-09T00:00:00.000Z",
    makeId: () => `d${++ids}`,
  });
  const outbox = yield* makePushOutbox({ now: () => new Date("2026-12-09T00:00:00.000Z") });
  const handlers = makeExternalMcpPushRpcHandlers({ destinations, outbox, loopbackOnly: true });
  return { handlers, outbox, secrets };
});

describe("external MCP push destination RPCs", () => {
  const methodNames = Object.keys(
    makeExternalMcpPushRpcHandlers({ ...spyDeps(), loopbackOnly: true }),
  );

  it("covers every push destination WS method", () => {
    const pushMethods = Object.values(WS_METHODS).filter((method) =>
      /ExternalMcpPush(Destination|DeliveryStatus)/.test(method),
    );
    expect(pushMethods).toHaveLength(6);
    expect(methodNames.toSorted()).toEqual(pushMethods.toSorted());
    expect(Object.keys(SAMPLE_INPUTS).toSorted()).toEqual(methodNames.toSorted());
  });

  it.each(methodNames)(
    "push destination RPCs are owner-only: refuses a client on %s",
    async (method) => {
      const { touched, ...deps } = spyDeps();
      const handlers = makeExternalMcpPushRpcHandlers({
        ...deps,
        loopbackOnly: true,
      }) as unknown as AnyHandlers;
      const error = (await Effect.runPromise(
        provideWsConnectionSession(
          handlers[method]!(SAMPLE_INPUTS[method]).pipe(Effect.flip),
          CLIENT_SESSION,
        ),
      )) as { message: string };
      expect(error.message).toMatch(/owner authorization/i);
      expect(touched).not.toHaveBeenCalled();
    },
  );

  it.each(methodNames)(
    "refuses %s for the owner when the instance is not loopback-only",
    async (method) => {
      const { touched, ...deps } = spyDeps();
      const handlers = makeExternalMcpPushRpcHandlers({
        ...deps,
        loopbackOnly: false,
      }) as unknown as AnyHandlers;
      const error = (await Effect.runPromise(
        provideWsConnectionSession(
          handlers[method]!(SAMPLE_INPUTS[method]).pipe(Effect.flip),
          OWNER_SESSION,
        ),
      )) as { message: string };
      expect(error.message).toBe(EXTERNAL_MCP_LOOPBACK_ONLY_MESSAGE);
      expect(touched).not.toHaveBeenCalled();
    },
  );

  it("never return secrets: create, list, rotate, status and remove omit the URL and secret", async () => {
    const program = Effect.gen(function* () {
      const { handlers, outbox, secrets } = yield* realHandlers;
      const responses: unknown[] = [];
      const created = yield* handlers[WS_METHODS.serverCreateExternalMcpPushDestination]({
        integrationId: "i1",
        projectIds: ["p1"],
        url: FAKE_URL,
        secret: FAKE_SECRET,
      });
      responses.push(created);
      expect(created).toEqual({
        destinationId: "d1",
        integrationId: "i1",
        projectIds: ["p1"],
        originFilter: "own-threads",
        status: "active",
        bindingId: null,
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      });

      const enqueued = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "t1:turn-1:turn-completed",
        envelope: {
          type: "synara.event.v1",
          kind: "turn-completed",
          threadId: ThreadId.makeUnsafe("t1"),
          projectId: ProjectId.makeUnsafe("p1"),
          occurredAt: "2026-12-09T00:00:00.000Z",
        },
      });
      expect(enqueued.outcome).toBe("enqueued");

      responses.push(yield* handlers[WS_METHODS.serverListExternalMcpPushDestinations]({}));
      responses.push(
        yield* handlers[WS_METHODS.serverRotateExternalMcpPushDestinationSecret]({
          destinationId: "d1",
          secret: FAKE_SECRET_ROTATED,
        }),
      );
      const status = yield* handlers[WS_METHODS.serverReadExternalMcpPushDeliveryStatus]({
        destinationId: "d1",
      });
      responses.push(status);
      expect(status).toEqual({
        destinationId: "d1",
        status: "active",
        counts: {
          pending: 1,
          sending: 0,
          received: 0,
          done: 0,
          failed: 0,
          canceled: 0,
          expired: 0,
        },
        lastDeliveredAt: null,
        oldestPendingAt: "2026-12-09T00:00:00.000Z",
      });
      // The credentials did reach the secret store.
      expect([...secrets.values()]).toEqual(
        expect.arrayContaining([FAKE_URL, FAKE_SECRET_ROTATED]),
      );

      const removed = yield* handlers[WS_METHODS.serverRemoveExternalMcpPushDestination]({
        destinationId: "d1",
      });
      responses.push(removed);
      expect(removed).toEqual({ removed: true });
      expect(secrets.size).toBe(0);

      const missing = yield* handlers[WS_METHODS.serverReadExternalMcpPushDeliveryStatus]({
        destinationId: "d1",
      }).pipe(Effect.flip);
      expect(missing).toMatchObject({ code: "destination_not_found" });

      const serialized = JSON.stringify(responses);
      for (const leaked of [FAKE_URL, FAKE_SECRET, FAKE_SECRET_ROTATED, "fake-token-abc"]) {
        expect(serialized).not.toContain(leaked);
      }
    });
    await Effect.runPromise(
      provideWsConnectionSession(program, OWNER_SESSION).pipe(
        Effect.provide(NodeSqliteClient.layerMemory()),
      ),
    );
  });

  it("never return secrets in errors: a rejected create does not echo the URL or secret", async () => {
    const program = Effect.gen(function* () {
      const { handlers } = yield* realHandlers;
      const error = yield* handlers[WS_METHODS.serverCreateExternalMcpPushDestination]({
        integrationId: "i1",
        projectIds: ["p1"],
        url: "https://elsewhere.example.test/hook/fake-token-xyz",
        secret: FAKE_SECRET,
      }).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "invalid_push_url" });
      const serialized = JSON.stringify(error);
      expect(serialized).not.toContain("fake-token-xyz");
      expect(serialized).not.toContain(FAKE_SECRET);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    });
    await Effect.runPromise(
      provideWsConnectionSession(program, OWNER_SESSION).pipe(
        Effect.provide(NodeSqliteClient.layerMemory()),
      ),
    );
  });
});
