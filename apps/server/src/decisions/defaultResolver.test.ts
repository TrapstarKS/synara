// Covers the owner's default resolver (used when a request names none) and the owner-chosen
// requester Claude Auto uses: no role grant, no handoff to another resolver, no person.

import { assert, it } from "@effect/vitest";
import type { DecisionRequestInput, DecisionResolverConfig } from "@synara/contracts";
import { Effect, Layer } from "effect";
import { beforeEach } from "vitest";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { DecisionRepositoryLive } from "./Layers/DecisionRepository.ts";
import { makeDecisionService } from "./Layers/DecisionService.ts";
import {
  makeDecisionResolutionLive,
  type DecisionAdapter,
  type DecisionAdapterOutcome,
} from "./resolution.ts";
import { DecisionResolution, type DecisionRequester } from "./Services/DecisionResolution.ts";
import { DecisionService } from "./Services/DecisionService.ts";

// Fake keys only; both adapters below are in-memory and never reach a network.
const KEY = "sk-fake-default-0001";

const store = new Map<string, Uint8Array>();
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

const state: { defaultId: string | undefined; jevDown: boolean; calls: string[] } = {
  defaultId: undefined,
  jevDown: false,
  calls: [],
};
beforeEach(() => {
  state.defaultId = undefined;
  state.jevDown = false;
  state.calls = [];
  store.clear();
});

const answers =
  (name: string, optionId: string): DecisionAdapter =>
  async (): Promise<DecisionAdapterOutcome> => {
    state.calls.push(name);
    if (name === "jev" && state.jevDown) return { ok: false, code: "resolver_down" };
    return {
      ok: true,
      value: {
        value: { type: "single_choice", optionId },
        costNanoUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    };
  };

const layer = it.layer(
  makeDecisionResolutionLive({
    defaultResolverId: Effect.sync(() => state.defaultId),
    adapters: { jev: answers("jev", "a"), openai: answers("openai", "b") },
  }).pipe(
    Layer.provideMerge(
      Layer.effect(
        DecisionService,
        makeDecisionService(() => Effect.succeed("ready")),
      ),
    ),
    Layer.provideMerge(DecisionRepositoryLive),
    Layer.provideMerge(memorySecretStore),
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
);

const choice: DecisionRequestInput = {
  question: "Which map?",
  spec: {
    type: "single_choice",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
  },
};
const jevConfig: DecisionResolverConfig = { kind: "jev", via: "typesafe", model: "jev-1" };
const openAiConfig: DecisionResolverConfig = {
  kind: "openai",
  model: "gpt-test",
  pricePerMInput: 1,
  pricePerMOutput: 1,
};

const agent = (extra: Partial<Extract<DecisionRequester, { kind: "agent" }>> = {}) =>
  ({
    kind: "agent",
    projectId: "p-default",
    role: "solo",
    threadId: "thread-default",
    humanReachable: true,
    ...extra,
  }) satisfies DecisionRequester;

const clearResolvers = Effect.gen(function* () {
  const service = yield* DecisionService;
  for (const resolver of yield* service.list()) yield* service.remove(resolver.resolverId);
}).pipe(Effect.orDie);

const registerPair = Effect.gen(function* () {
  const service = yield* DecisionService;
  const { resolver: jev } = yield* service.register({ name: "Jev", config: jevConfig }, KEY);
  const { resolver: openai } = yield* service.register(
    { name: "OpenAI", config: openAiConfig, monthlyCapUsd: 5 },
    KEY,
  );
  return { jev, openai };
});

layer("default decision resolver", (it) => {
  it.effect("the default resolver answers when the request names none", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const { jev, openai } = yield* registerPair;
      const engine = yield* DecisionResolution;
      for (const [chosen, expected] of [
        [openai, "openai"],
        [jev, "jev"],
      ] as const) {
        state.defaultId = chosen.resolverId;
        state.calls = [];
        const auto = yield* engine.decide(agent(), choice);
        assert.strictEqual(auto.result.resolvedBy.resolverId, chosen.resolverId);
        assert.deepStrictEqual(state.calls, [expected]);
        // "auto" spelled out behaves the same as naming nothing.
        const spelled = yield* engine.decide(agent(), { ...choice, resolverId: "auto" });
        assert.strictEqual(spelled.result.resolvedBy.resolverId, chosen.resolverId);
      }
    }),
  );

  it.effect("an explicit resolver beats the default", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const { jev, openai } = yield* registerPair;
      state.defaultId = openai.resolverId;
      const engine = yield* DecisionResolution;
      const named = yield* engine.decide(agent(), { ...choice, resolverId: jev.resolverId });
      assert.strictEqual(named.result.resolvedBy.resolverId, jev.resolverId);
    }),
  );

  it.effect("a removed, disabled or ungranted default is ignored", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const service = yield* DecisionService;
      const engine = yield* DecisionResolution;
      const { jev, openai } = yield* registerPair;
      // Unknown id: the first resolver that fits answers, no error.
      state.defaultId = "removed-resolver";
      const stale = yield* engine.decide(agent(), choice);
      assert.strictEqual(stale.result.status, "resolved");
      // Disabled default.
      yield* service.update(openai.resolverId, { enabled: false });
      state.defaultId = openai.resolverId;
      const disabled = yield* engine.decide(agent(), choice);
      assert.strictEqual(disabled.result.resolvedBy.resolverId, jev.resolverId);
      yield* service.update(openai.resolverId, { enabled: true });
      // Default whose grant excludes this role.
      yield* service.update(openai.resolverId, {
        grant: { roles: ["coordinator"], bots: "none" },
      });
      const ungranted = yield* engine.decide(agent({ role: "solo" }), choice);
      assert.strictEqual(ungranted.result.resolvedBy.resolverId, jev.resolverId);
    }),
  );

  it.effect("a default that cannot answer the type yields to one that can", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const service = yield* DecisionService;
      const engine = yield* DecisionResolution;
      const { resolver: rule } = yield* service.register({
        name: "Rule",
        config: { kind: "rule", seedMode: "fixed", seed: "s" },
      });
      yield* registerPair;
      state.defaultId = rule.resolverId;
      // A rule resolver cannot answer a percent decision.
      const percent: DecisionRequestInput = { question: "How much?", spec: { type: "percent" } };
      const decided = yield* engine
        .decide(agent(), percent)
        .pipe(Effect.map((result) => result.result.resolvedBy.kind));
      assert.notStrictEqual(decided, "rule");
      assert.isTrue(["jev", "openai"].includes(decided));
    }),
  );

  it.effect("a human default is skipped when no person is reachable", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const service = yield* DecisionService;
      const engine = yield* DecisionResolution;
      const { resolver: human } = yield* service.register({
        name: "Me",
        config: { kind: "human" },
      });
      yield* registerPair;
      state.defaultId = human.resolverId;
      const unreachable = yield* engine.decide(agent({ humanReachable: false }), choice);
      assert.strictEqual(unreachable.result.status, "resolved");
      assert.notStrictEqual(unreachable.result.resolvedBy.kind, "human");
      const reachable = yield* engine.decide(agent(), choice);
      assert.strictEqual(reachable.result.status, "pending");
      assert.strictEqual(reachable.result.resolvedBy.kind, "human");
    }),
  );
});

layer("owner-chosen requester (Claude Auto)", (it) => {
  it.effect("ignores the role grant", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const service = yield* DecisionService;
      const engine = yield* DecisionResolution;
      yield* service.register(
        { name: "Jev", config: jevConfig, grant: { roles: ["coordinator"], bots: "none" } },
        KEY,
      );
      const asAgent = yield* Effect.flip(engine.decide(agent({ role: "solo" }), choice));
      assert.strictEqual(asAgent.code, "not_granted");
      const owner = yield* engine.decide(
        agent({ ownerChosen: true, humanReachable: false }),
        choice,
      );
      assert.strictEqual(owner.result.status, "resolved");
      assert.strictEqual(owner.record.callerKind, "agent");
    }),
  );

  it.effect("never hands the request to another resolver or a person", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const service = yield* DecisionService;
      const engine = yield* DecisionResolution;
      const { jev } = yield* registerPair;
      yield* service.register({ name: "Me", config: { kind: "human" } });
      state.jevDown = true;
      state.defaultId = jev.resolverId;
      const decided = yield* engine.decide(agent({ ownerChosen: true, humanReachable: false }), {
        ...choice,
        onTimeout: "fail",
      });
      assert.strictEqual(decided.result.status, "failed");
      assert.deepStrictEqual(state.calls, ["jev"]);
      assert.deepStrictEqual(
        decided.attempts.map(({ resolverId }) => resolverId),
        [jev.resolverId],
      );
    }),
  );

  it.effect("respects the resolver's monthly cap", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const service = yield* DecisionService;
      const engine = yield* DecisionResolution;
      const { resolver } = yield* service.register(
        { name: "OpenAI", config: openAiConfig, monthlyCapUsd: 0 },
        KEY,
      );
      const decided = yield* engine.decide(agent({ ownerChosen: true, humanReachable: false }), {
        ...choice,
        resolverId: resolver.resolverId,
        onTimeout: "fail",
      });
      assert.strictEqual(decided.result.status, "failed");
      assert.deepStrictEqual(state.calls, []);
    }),
  );
});
