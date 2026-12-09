import { type ProjectId, WS_METHODS, WsRpcError } from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { beforeEach } from "vitest";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CurrentWsSessionRole, type WsSessionRole } from "../wsConnectionSessions.ts";
import { DecisionRepositoryLive } from "./Layers/DecisionRepository.ts";
import { decisionSecretName, makeDecisionService } from "./Layers/DecisionService.ts";
import {
  DecisionRepository,
  type InsertDecisionRequestInput,
} from "./Services/DecisionRepository.ts";
import { DecisionService, type DecisionResolverProbe } from "./Services/DecisionService.ts";
import {
  DECISION_RPC_WRITE_LIMIT,
  DECISION_RPC_WRITE_WINDOW_MS,
  makeDecisionRpcHandlers,
} from "./rpc.ts";

// Fake values only; nothing here is a real key.
const FAKE_KEY = "sk-fake-rpc-key-7Xw2";
const BASE_TIME = Date.parse("2026-12-09T00:00:10.000Z");

const store = new Map<string, Uint8Array>();
let clock = BASE_TIME;
beforeEach(() => {
  store.clear();
  clock = BASE_TIME;
});
const memorySecretStore = Layer.succeed(ServerSecretStore, {
  get: (name) => Effect.sync(() => store.get(name) ?? null),
  set: (name, value) => Effect.sync(() => void store.set(name, value)),
  getOrCreateRandom: (name, bytes) =>
    Effect.sync(() => {
      const value = store.get(name) ?? crypto.getRandomValues(new Uint8Array(bytes));
      store.set(name, value);
      return value;
    }),
  remove: (name) => Effect.sync(() => void store.delete(name)),
});

const probe: DecisionResolverProbe = (resolver, secret) =>
  Effect.succeed(resolver.kind === "jev" && secret === FAKE_KEY ? "invalid" : "ready");

const layer = it.layer(
  Layer.effect(DecisionService, makeDecisionService(probe)).pipe(
    Layer.provideMerge(DecisionRepositoryLive),
    Layer.provideMerge(memorySecretStore),
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
);

const projectIds = ["project-rpc"] as unknown as ReadonlyArray<ProjectId>;

const handlers = Effect.gen(function* () {
  return makeDecisionRpcHandlers({
    service: yield* DecisionService,
    repository: yield* DecisionRepository,
    now: () => clock,
  });
});

const as =
  (role: WsSessionRole) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(CurrentWsSessionRole, role));
const asOwner = as("owner");

const failureOf = <A, R>(effect: Effect.Effect<A, WsRpcError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.tap((error) => Effect.sync(() => assert.instanceOf(error, WsRpcError))),
  );

const pending = (
  id: string,
  overrides: Partial<InsertDecisionRequestInput> = {},
): InsertDecisionRequestInput => ({
  decisionId: id,
  projectId: "project-rpc",
  callerKind: "agent",
  callerThreadId: "thread-1",
  callerAgentId: null,
  resolverId: "resolver-human",
  type: "single_choice",
  question: "Which plan?",
  spec: {
    type: "single_choice",
    options: [
      { id: "a", label: "Plan A" },
      { id: "b", label: "Plan B" },
    ],
  },
  contextDigest: "0".repeat(64),
  status: "pending",
  idempotencyKey: null,
  deadlineAt: "2026-12-09T01:00:00.000Z",
  createdAt: "2026-12-09T00:00:00.000Z",
  ...overrides,
});

layer("decision RPCs", (it) => {
  it.effect("refuses a client-role session before doing any work", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const client = as("client");
      const before = (yield* asOwner(rpc[WS_METHODS.decisionsListResolvers]())).resolvers.length;
      const error = yield* failureOf(
        client(
          rpc[WS_METHODS.decisionsSaveResolver]({
            name: "Jev",
            config: { kind: "jev", via: "typesafe", model: "jev-latest" },
            grant: { projectIds },
            secret: FAKE_KEY,
          }),
        ),
      );
      assert.match(error.message, /Owner authorization/);
      yield* failureOf(client(rpc[WS_METHODS.decisionsListResolvers]()));
      assert.strictEqual(store.size, 0);
      assert.strictEqual(
        (yield* asOwner(rpc[WS_METHODS.decisionsListResolvers]())).resolvers.length,
        before,
      );
    }),
  );

  it.effect("takes a secret in and never returns it; the generated one comes back once", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const created = yield* asOwner(
        rpc[WS_METHODS.decisionsSaveResolver]({
          name: "Jev",
          config: { kind: "jev", via: "typesafe", model: "jev-latest" },
          grant: { projectIds, roles: ["worker"] },
          secret: FAKE_KEY,
        }),
      );
      assert.notInclude(JSON.stringify(created), FAKE_KEY);
      assert.isUndefined(created.generatedSecret);
      assert.strictEqual(created.resolver.secretHint, "7Xw2");

      const hook = yield* asOwner(
        rpc[WS_METHODS.decisionsSaveResolver]({
          name: "Hook",
          config: { kind: "custom-http", url: "https://decide.example.test/hook" },
          grant: { projectIds },
        }),
      );
      const generated = hook.generatedSecret ?? "";
      assert.match(generated, /^[0-9a-f]{64}$/);

      const updated = yield* asOwner(
        rpc[WS_METHODS.decisionsSaveResolver]({
          resolverId: hook.resolver.resolverId,
          grant: { projectIds },
          enabled: false,
        }),
      );
      assert.isUndefined(updated.generatedSecret);
      assert.isFalse(updated.resolver.enabled);
      // Absent roles and bots keep the stored grant.
      assert.deepStrictEqual(updated.resolver.grant.roles, ["coordinator", "worker", "solo"]);

      const listed = JSON.stringify(yield* asOwner(rpc[WS_METHODS.decisionsListResolvers]()));
      assert.notInclude(listed, FAKE_KEY);
      assert.notInclude(listed, generated);

      const checked = yield* asOwner(
        rpc[WS_METHODS.decisionsCheckResolver]({ resolverId: created.resolver.resolverId }),
      );
      assert.strictEqual(checked.outcome, "invalid");
      assert.strictEqual(checked.resolver.state, "invalid");
      assert.notInclude(JSON.stringify(checked), FAKE_KEY);

      const removed = yield* asOwner(
        rpc[WS_METHODS.decisionsRemoveResolver]({ resolverId: created.resolver.resolverId }),
      );
      assert.isTrue(removed.removed);
      assert.isFalse(store.has(decisionSecretName(created.resolver.resolverId)));
      const again = yield* asOwner(
        rpc[WS_METHODS.decisionsRemoveResolver]({ resolverId: created.resolver.resolverId }),
      );
      assert.isFalse(again.removed);
    }),
  );

  it.effect("rejects an incomplete create and a bad secret without echoing it", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const missing = yield* failureOf(
        asOwner(rpc[WS_METHODS.decisionsSaveResolver]({ name: "No config" })),
      );
      assert.strictEqual(missing.code, "invalid_input");
      const badSecret = " zq-9 ";
      const error = yield* failureOf(
        asOwner(
          rpc[WS_METHODS.decisionsSaveResolver]({
            name: "Jev",
            config: { kind: "jev", via: "typesafe", model: "jev-latest" },
            grant: { projectIds },
            secret: badSecret,
          }),
        ),
      );
      assert.strictEqual(error.code, "invalid_input");
      assert.notInclude(JSON.stringify(error), badSecret);
      assert.isUndefined(error.cause);
    }),
  );

  it.effect("resolves a pending decision only with a value that fits its spec", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const repo = yield* DecisionRepository;
      yield* repo.insertRequest(pending("d-human"));

      const resolve = (value: Parameters<(typeof rpc)["decisions.resolve"]>[0]["value"]) =>
        asOwner(rpc[WS_METHODS.decisionsResolve]({ decisionId: "d-human" as never, value }));

      const unknownOption = yield* failureOf(resolve({ type: "single_choice", optionId: "c" }));
      assert.strictEqual(unknownOption.code, "invalid_answer");
      const wrongType = yield* failureOf(resolve({ type: "boolean", value: true }));
      assert.strictEqual(wrongType.code, "invalid_answer");
      // `other` needs `allowOther` on the spec.
      const other = yield* failureOf(resolve({ type: "single_choice", other: "Plan C" }));
      assert.strictEqual(other.code, "invalid_answer");
      assert.strictEqual((yield* repo.getRequest("d-human"))?.status, "pending");

      const { decision } = yield* resolve({ type: "single_choice", optionId: "b" });
      assert.strictEqual(decision.status, "resolved");
      assert.deepStrictEqual(decision.value, { type: "single_choice", optionId: "b" });
      assert.strictEqual(decision.resolvedBy?.kind, "human");
      assert.strictEqual(decision.resolvedBy?.resolverId, "resolver-human");
      assert.strictEqual(decision.resolvedAt, new Date(BASE_TIME).toISOString());

      const twice = yield* failureOf(resolve({ type: "single_choice", optionId: "a" }));
      assert.strictEqual(twice.code, "already_resolved");

      const missing = yield* failureOf(
        asOwner(
          rpc[WS_METHODS.decisionsResolve]({
            decisionId: "d-missing" as never,
            value: { type: "boolean", value: true },
          }),
        ),
      );
      assert.strictEqual(missing.code, "not_found");
    }),
  );

  it.effect("refuses a pending decision past its deadline", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const repo = yield* DecisionRepository;
      yield* repo.insertRequest(pending("d-late", { deadlineAt: "2026-12-09T00:00:05.000Z" }));
      const error = yield* failureOf(
        asOwner(
          rpc[WS_METHODS.decisionsResolve]({
            decisionId: "d-late" as never,
            value: { type: "single_choice", optionId: "a" },
          }),
        ),
      );
      assert.strictEqual(error.code, "expired");
    }),
  );

  it.effect("lists a project's audit records without the context", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const repo = yield* DecisionRepository;
      // Its own project: the in-memory database is shared by this file's tests.
      const projectId = "project-audit" as ProjectId;
      yield* repo.insertRequest(pending("d-1", { projectId }));
      yield* repo.insertRequest(
        pending("d-2", { projectId, createdAt: "2026-12-09T00:00:01.000Z" }),
      );
      yield* repo.insertRequest(pending("d-other", { projectId: "project-other" }));

      const first = yield* asOwner(rpc[WS_METHODS.decisionsListRequests]({ projectId, limit: 1 }));
      assert.deepStrictEqual(
        first.items.map((item) => item.decisionId),
        ["d-2"],
      );
      assert.isNull(first.items[0]?.value ?? null);
      assert.notProperty(first.items[0], "context");
      const second = yield* asOwner(
        rpc[WS_METHODS.decisionsListRequests]({
          projectId,
          cursor: first.nextCursor ?? undefined,
          limit: 1,
        }),
      );
      assert.deepStrictEqual(
        second.items.map((item) => item.decisionId),
        ["d-1"],
      );
    }),
  );

  it.effect("limits writes to ten a minute across handlers", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const remove = () =>
        asOwner(rpc[WS_METHODS.decisionsRemoveResolver]({ resolverId: "absent" as never }));
      for (let index = 0; index < DECISION_RPC_WRITE_LIMIT; index += 1) {
        assert.isFalse((yield* remove()).removed);
      }
      const limited = yield* failureOf(remove());
      assert.strictEqual(limited.code, "rate_limited");
      assert.isTrue(limited.retryable);
      assert.strictEqual(limited.retryAfterMs, DECISION_RPC_WRITE_WINDOW_MS);
      // Reads are not limited.
      yield* asOwner(rpc[WS_METHODS.decisionsListResolvers]());

      clock += DECISION_RPC_WRITE_WINDOW_MS;
      assert.isFalse((yield* remove()).removed);
    }),
  );
});

layer("decision RPC month usage", (it) => {
  it.effect("lists this month's spend and count per resolver, ignoring older months", () =>
    Effect.gen(function* () {
      const rpc = yield* handlers;
      const repo = yield* DecisionRepository;
      const resolverId = "resolver-usage";
      yield* repo.insertRequest(pending("d-usage-1", { resolverId }));
      yield* repo.insertRequest(pending("d-usage-2", { resolverId }));
      yield* repo.insertRequest(
        pending("d-usage-old", { resolverId, createdAt: "2026-11-30T23:59:59.000Z" }),
      );
      for (const [decisionId, costNanoUsd] of [
        ["d-usage-1", 1_500],
        ["d-usage-old", 9_000],
      ] as const) {
        yield* repo.resolveRequest({
          decisionId,
          status: "resolved",
          value: { type: "single_choice", optionId: "a" },
          resolvedBy: { kind: "human", resolverId: resolverId as never },
          costNanoUsd,
          inputTokens: 0,
          outputTokens: 0,
          resolvedAt: "2026-12-09T00:00:05.000Z",
        });
      }

      const { monthUsage } = yield* asOwner(rpc[WS_METHODS.decisionsListResolvers]());
      assert.deepStrictEqual(
        monthUsage?.find((usage) => usage.resolverId === resolverId),
        { resolverId, costNanoUsd: 1_500, count: 2 },
      );
    }),
  );
});
