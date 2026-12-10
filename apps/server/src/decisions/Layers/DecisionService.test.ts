import type { ProjectId } from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { beforeEach } from "vitest";

import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { DecisionService, type DecisionResolverProbe } from "../Services/DecisionService.ts";
import { DecisionRepositoryLive } from "./DecisionRepository.ts";
import { decisionRoleOf, decisionSecretName, makeDecisionService } from "./DecisionService.ts";

// Fake values only; nothing here is a real key.
const FAKE_KEY = "sk-fake-test-key-9z1Q";

const store = new Map<string, Uint8Array>();
beforeEach(() => store.clear());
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

// The probe refuses FAKE_KEY so `check` can be exercised without an adapter.
const probe: DecisionResolverProbe = (resolver, secret) =>
  Effect.succeed(resolver.kind === "jev" && secret === FAKE_KEY ? "invalid" : "ready");

const layer = it.layer(
  Layer.effect(DecisionService, makeDecisionService(probe)).pipe(
    Layer.provideMerge(DecisionRepositoryLive),
    Layer.provideMerge(memorySecretStore),
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
);

const projectIds = ["project-a"] as unknown as ReadonlyArray<ProjectId>;

layer("DecisionService", (it) => {
  it.effect("stores the secret outside the list and erases it on remove", () =>
    Effect.gen(function* () {
      const service = yield* DecisionService;
      const { resolver, generatedSecret } = yield* service.register(
        {
          name: "Jev",
          config: { kind: "jev", via: "typesafe", model: "jev-latest" },
        },
        FAKE_KEY,
      );
      assert.isUndefined(generatedSecret);
      assert.strictEqual(resolver.secretHint, "9z1Q");
      assert.deepStrictEqual(resolver.grant.roles, ["coordinator", "worker", "solo"]);
      assert.strictEqual(resolver.grant.bots, "none");
      assert.strictEqual(yield* service.readSecret(resolver.resolverId), FAKE_KEY);
      assert.notInclude(JSON.stringify(yield* service.list()), FAKE_KEY);

      yield* service.remove(resolver.resolverId);
      assert.isFalse(store.has(decisionSecretName(resolver.resolverId)));
      assert.isNull(yield* service.readSecret(resolver.resolverId));
      assert.deepStrictEqual(yield* service.list(), []);
    }),
  );

  it.effect("generates a custom-http HMAC secret once and validates secrets per kind", () =>
    Effect.gen(function* () {
      const service = yield* DecisionService;
      const { resolver, generatedSecret } = yield* service.register({
        name: "Hook",
        config: { kind: "custom-http", url: "https://decide.example.test/hook" },
        grant: { projectIds },
      });
      assert.match(generatedSecret ?? "", /^[0-9a-f]{64}$/);
      assert.strictEqual(resolver.secretHint, generatedSecret?.slice(-4));
      assert.notInclude(JSON.stringify(resolver), generatedSecret ?? "-");

      const missingKey = yield* service
        .register({
          name: "OpenAI",
          config: { kind: "openai", model: "m", pricePerMInput: 1, pricePerMOutput: 1 },
          grant: { projectIds },
        })
        .pipe(Effect.flip);
      assert.strictEqual(
        missingKey._tag === "DecisionServiceError" && missingKey.code,
        "invalid_input",
      );

      const ruleWithKey = yield* service
        .register(
          { name: "Rule", config: { kind: "rule", seedMode: "random" }, grant: { projectIds } },
          FAKE_KEY,
        )
        .pipe(Effect.flip);
      assert.strictEqual(ruleWithKey._tag, "DecisionServiceError");

      const plainHttp = yield* service
        .register({
          name: "Bad",
          config: { kind: "custom-http", url: "http://example.test/x" },
          grant: { projectIds },
        })
        .pipe(Effect.flip);
      assert.strictEqual(plainHttp._tag, "DecisionServiceError");
      // A rejected registration leaves no secret behind.
      assert.strictEqual(store.size, 1);
      yield* service.remove(resolver.resolverId);
    }),
  );

  it.effect("grants every project by role, bots and enabled; a refused key is never active", () =>
    Effect.gen(function* () {
      const service = yield* DecisionService;
      const { resolver: coordinatorOnly } = yield* service.register({
        name: "Rule",
        config: { kind: "rule", seedMode: "fixed", seed: "s" },
        grant: { roles: ["coordinator"] },
      });
      const ids = (caller: Parameters<typeof service.resolversFor>[0]) =>
        service.resolversFor(caller).pipe(Effect.map((list) => list.map((r) => r.resolverId)));

      assert.deepStrictEqual(
        yield* ids({ kind: "agent", projectId: "project-a", role: "worker" }),
        [],
      );
      assert.deepStrictEqual(
        yield* ids({ kind: "agent", projectId: "project-a", role: "coordinator" }),
        [coordinatorOnly.resolverId],
      );
      // Any project, including one nobody named when registering it.
      assert.deepStrictEqual(
        yield* ids({ kind: "agent", projectId: "project-b", role: "coordinator" }),
        [coordinatorOnly.resolverId],
      );
      assert.deepStrictEqual(yield* ids({ kind: "bot", projectId: "project-a" }), []);

      yield* service.update(coordinatorOnly.resolverId, {
        grant: { roles: ["coordinator"], bots: "bound" },
      });
      assert.deepStrictEqual(yield* ids({ kind: "bot", projectId: "project-z" }), [
        coordinatorOnly.resolverId,
      ]);

      // Revocation applies on the next call.
      yield* service.update(coordinatorOnly.resolverId, { enabled: false });
      assert.deepStrictEqual(
        yield* ids({ kind: "agent", projectId: "project-a", role: "coordinator" }),
        [],
      );

      const { resolver: jev } = yield* service.register(
        {
          name: "Jev",
          config: { kind: "jev", via: "openrouter", model: "jev" },
          grant: {},
        },
        FAKE_KEY,
      );
      assert.strictEqual(yield* service.check(jev.resolverId), "invalid");
      assert.deepStrictEqual(
        yield* ids({ kind: "agent", projectId: "project-a", role: "worker" }),
        [],
      );

      // A new key resets the state; the probe then accepts it.
      const replaced = yield* service.update(jev.resolverId, {}, "sk-fake-other-key-0000");
      assert.strictEqual(replaced.state, "unchecked");
      assert.strictEqual(replaced.secretHint, "0000");
      assert.strictEqual(yield* service.check(jev.resolverId), "ready");
      assert.deepStrictEqual(
        yield* ids({ kind: "agent", projectId: "project-a", role: "worker" }),
        [jev.resolverId],
      );

      const kindChange = yield* service
        .update(jev.resolverId, { config: { kind: "rule", seedMode: "random" } })
        .pipe(Effect.flip);
      assert.strictEqual(kindChange._tag, "DecisionServiceError");
      yield* service.remove(jev.resolverId);
      yield* service.remove(coordinatorOnly.resolverId);
      assert.strictEqual(store.size, 0);
    }),
  );

  it.effect("keeps a bot card thread in any project (DEC-21)", () =>
    Effect.gen(function* () {
      const service = yield* DecisionService;
      const card = (projectId: string) => ({
        kind: "human" as const,
        botCardThreads: [{ projectId: projectId as ProjectId, threadId: "thread-1" as never }],
      });
      const { resolver } = yield* service.register({
        name: "Owner",
        config: card("project-a"),
        grant: { bots: "bound" },
      });
      assert.deepStrictEqual(resolver.config, card("project-a"));
      const moved = yield* service.update(resolver.resolverId, { config: card("project-b") });
      assert.deepStrictEqual(moved.config, card("project-b"));
      yield* service.remove(resolver.resolverId);
    }),
  );

  it.effect("drops a legacy project list on save and serves every project", () =>
    Effect.gen(function* () {
      const service = yield* DecisionService;
      const { resolver } = yield* service.register({
        name: "Legacy",
        config: { kind: "rule", seedMode: "random" },
        grant: { projectIds },
      });
      assert.notProperty(resolver.grant, "projectIds");
      const ids = yield* service.resolversFor({
        kind: "agent",
        projectId: "project-other",
        role: "worker",
      });
      assert.deepStrictEqual(
        ids.map((r) => r.resolverId),
        [resolver.resolverId],
      );
      yield* service.remove(resolver.resolverId);
    }),
  );

  it("maps principals to decision roles", () => {
    const projectId = "project-a" as ProjectId;
    const threadId = "thread-1" as never;
    assert.strictEqual(decisionRoleOf({ kind: "user" }, projectId), null);
    assert.strictEqual(
      decisionRoleOf({ kind: "coordinator", threadId, projectId }, projectId),
      "coordinator",
    );
    assert.strictEqual(
      decisionRoleOf({ kind: "worker", threadId, projectId, taskId: null }, projectId),
      "worker",
    );
    assert.strictEqual(
      decisionRoleOf({ kind: "unmanaged", threadId, projectId }, projectId),
      "solo",
    );
    assert.strictEqual(
      decisionRoleOf({ kind: "coordinator", threadId, projectId: "other" as ProjectId }, projectId),
      null,
    );
  });
});
