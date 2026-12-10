import type {
  DecisionRequestInput,
  DecisionResolverConfig,
  ProjectId,
  ThreadId,
} from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, vi } from "vitest";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import type { DecisionFetch } from "./adapters/http.ts";
import { DecisionRepositoryLive } from "./Layers/DecisionRepository.ts";
import { decisionSecretName, makeDecisionService } from "./Layers/DecisionService.ts";
import {
  RECOMMENDATION_MODEL,
  makeDecisionResolutionLive,
  redactKeyPatterns,
  type DecisionAdapter,
  type DecisionAdapterOutcome,
} from "./resolution.ts";
import { DecisionRepository } from "./Services/DecisionRepository.ts";
import { DecisionResolution, type DecisionRequester } from "./Services/DecisionResolution.ts";
import { DecisionService } from "./Services/DecisionService.ts";

// Fake keys only; every request goes to the fake fetch below.
const JEV_KEY = "ts-fake-key-0001";
const OPENAI_KEY = "sk-fake-openai-0002";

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

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Route = (url: string, init: RequestInit) => Promise<Response>;
const routes: { jev: Route; openai: Route } = {
  jev: async () => json({}, 503),
  openai: async () => json({}, 503),
};
const fetchSpy = vi.fn<DecisionFetch>((url, init) =>
  url.endsWith("/responses") ? routes.openai(url, init) : routes.jev(url, init),
);

beforeEach(() => {
  fakeAdapters.jev = async () => ({ ok: false, code: "resolver_down" });
  fakeAdapters.openai = async () => ({ ok: false, code: "resolver_down" });
  store.clear();
  fetchSpy.mockClear();
  routes.jev = async () => json({}, 503);
  routes.openai = async () => json({}, 503);
});

const engineLayer = (options: Parameters<typeof makeDecisionResolutionLive>[0]) =>
  makeDecisionResolutionLive(options).pipe(
    Layer.provideMerge(
      Layer.effect(
        DecisionService,
        makeDecisionService(() => Effect.succeed("ready")),
      ),
    ),
    Layer.provideMerge(DecisionRepositoryLive),
    Layer.provideMerge(memorySecretStore),
    Layer.provideMerge(SqlitePersistenceMemory),
  );

const layer = it.layer(engineLayer({ fetch: fetchSpy }));

// In-memory adapters for what a real adapter would already refuse: an answer
// outside the spec, or an adapter that ignores its deadline.
const fakeAdapters: { jev: DecisionAdapter; openai: DecisionAdapter } = {
  jev: async () => ({ ok: false, code: "resolver_down" }),
  openai: async () => ({ ok: false, code: "resolver_down" }),
};
const fakeLayer = it.layer(
  engineLayer({
    adapters: {
      jev: (request) => fakeAdapters.jev(request),
      openai: (request) => fakeAdapters.openai(request),
    },
  }),
);
const answered =
  (value: unknown): DecisionAdapter =>
  async (): Promise<DecisionAdapterOutcome> => ({
    ok: true,
    value: {
      value: value as never,
      costNanoUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    },
  });

const options = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
];
const choice: DecisionRequestInput = {
  question: "Which map?",
  spec: { type: "single_choice", options },
};

const jevConfig: DecisionResolverConfig = { kind: "jev", via: "typesafe", model: "jev-1" };
const openAiConfig: DecisionResolverConfig = {
  kind: "openai",
  model: "gpt-test",
  pricePerMInput: 1,
  pricePerMOutput: 1,
};

const agent = (projectId: string, threadId = `thread-${projectId}`, humanReachable = true) =>
  ({
    kind: "agent",
    projectId,
    role: "solo",
    threadId,
    humanReachable,
  }) satisfies DecisionRequester;

const register = (
  projectId: string,
  name: string,
  config: DecisionResolverConfig,
  secret?: string,
  extra: { monthlyCapUsd?: number; roles?: ReadonlyArray<"coordinator" | "worker" | "solo"> } = {},
) =>
  Effect.gen(function* () {
    const service = yield* DecisionService;
    const { resolver } = yield* service.register(
      {
        name,
        config,
        grant: {
          projectIds: [projectId] as unknown as ReadonlyArray<ProjectId>,
          ...(extra.roles === undefined ? {} : { roles: extra.roles }),
        },
        ...(extra.monthlyCapUsd === undefined ? {} : { monthlyCapUsd: extra.monthlyCapUsd }),
      },
      secret,
    );
    return resolver;
  });

// Resolvers serve every project, so each test starts from an empty registry.
const clearResolvers = Effect.gen(function* () {
  const service = yield* DecisionService;
  for (const resolver of yield* service.list()) yield* service.remove(resolver.resolverId);
}).pipe(Effect.orDie);

const byId = (left: readonly string[], right: readonly string[]) =>
  left[0]!.localeCompare(right[0]!);

const openAiAnswer = (value: unknown) =>
  json({
    model: "gpt-test",
    output_text: JSON.stringify({ value, rationale: null }),
    usage: { input_tokens: 1_000, output_tokens: 1_000 },
  });

layer("DecisionResolution", (it) => {
  it.effect("falls back from a Jev outage to OpenAI and records both attempts", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const jev = yield* register("p-chain", "Jev", jevConfig, JEV_KEY);
      const openai = yield* register("p-chain", "OpenAI", openAiConfig, OPENAI_KEY, {
        monthlyCapUsd: 5,
      });
      routes.openai = async () => openAiAnswer("b");
      const engine = yield* DecisionResolution;
      // Named, so the chain does not hinge on two resolvers created in one millisecond.
      const decided = yield* engine.decide(agent("p-chain"), {
        ...choice,
        resolverId: jev.resolverId,
      });
      assert.strictEqual(decided.result.status, "resolved");
      assert.deepStrictEqual(decided.result.value, { type: "single_choice", optionId: "b" });
      assert.strictEqual(decided.result.resolvedBy.resolverId, openai.resolverId);
      assert.deepStrictEqual(
        decided.attempts.map(({ resolverId, outcome }) => [resolverId, outcome]),
        [
          [jev.resolverId, "resolver_down"],
          [openai.resolverId, "ok"],
        ],
      );
      // 2,000 tokens at US$ 1/M, recorded and already returned to the caller.
      assert.strictEqual(decided.record.costNanoUsd, 2_000_000);
      assert.isNotNull(decided.record.deliveredAt);
    }),
  );

  it.effect("hands the decision to a person when both API resolvers fail", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-human", "Jev", jevConfig, JEV_KEY);
      yield* register("p-human", "OpenAI", openAiConfig, OPENAI_KEY, { monthlyCapUsd: 5 });
      const human = yield* register("p-human", "Me", { kind: "human" });
      const engine = yield* DecisionResolution;
      const surfaced: string[] = [];
      const decided = yield* engine.decide(agent("p-human"), choice, {
        onHumanPending: (record) => Effect.sync(() => void surfaced.push(record.decisionId)),
      });
      assert.strictEqual(decided.result.status, "pending");
      assert.strictEqual(decided.result.resolvedBy.kind, "human");
      assert.strictEqual(decided.record.resolverId, human.resolverId);
      assert.isNull(decided.record.deliveredAt);
      assert.deepStrictEqual(surfaced, [decided.result.decisionId]);
      const hours =
        (Date.parse(decided.record.deadlineAt) - Date.parse(decided.record.createdAt)) / 3_600_000;
      assert.isAtLeast(hours, 23.9);
    }),
  );

  it.effect("shows a bot's decision on the owner's card thread for the project (DEC-21)", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const service = yield* DecisionService;
      const projectId = "p-bot-card" as ProjectId;
      const { resolver: human } = yield* service.register({
        name: "Owner",
        config: {
          kind: "human",
          botCardThreads: [{ projectId, threadId: "thread-card" as ThreadId }],
        },
        grant: { projectIds: [projectId], bots: "bound" },
      });
      const engine = yield* DecisionResolution;
      const bot = (threadId: string | null) =>
        ({
          kind: "bot",
          projectId,
          agentId: "agent-1",
          threadId,
          humanReachable: threadId !== null,
        }) satisfies DecisionRequester;
      const surfaced: string[] = [];
      const decided = yield* engine.decide(bot("thread-card"), choice, {
        onHumanPending: (record) => Effect.sync(() => void surfaced.push(record.decisionId)),
      });
      assert.strictEqual(decided.result.status, "pending");
      assert.strictEqual(decided.record.resolverId, human.resolverId);
      assert.strictEqual(decided.record.callerKind, "bot");
      assert.strictEqual(decided.record.callerThreadId, "thread-card");
      assert.deepStrictEqual(surfaced, [decided.result.decisionId]);

      // Another thread is not the one the owner picked, and no thread means no person:
      // with no API resolver either, nothing can answer.
      for (const threadId of ["thread-other", null]) {
        const refused = yield* Effect.flip(engine.decide(bot(threadId), choice));
        assert.strictEqual(refused.code, "unsupported_type");
      }
      assert.strictEqual(surfaced.length, 1);
    }),
  );

  it.effect("returns the agent's recommendation as provisional without a human", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const jev = yield* register("p-prov", "Jev", jevConfig, JEV_KEY);
      yield* register("p-prov", "Me", { kind: "human" });
      const engine = yield* DecisionResolution;
      // The thread has no person to answer, so the human resolver is skipped.
      const decided = yield* engine.decide(agent("p-prov", "thread-p-prov", false), {
        ...choice,
        recommendation: { type: "single_choice", optionId: "a" },
      });
      assert.strictEqual(decided.result.status, "provisional");
      assert.deepStrictEqual(decided.result.value, { type: "single_choice", optionId: "a" });
      assert.deepStrictEqual(decided.result.resolvedBy, {
        kind: "jev",
        resolverId: jev.resolverId,
        model: RECOMMENDATION_MODEL,
      });
    }),
  );

  it.effect("fails without a recommendation and never invents a value", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-fail", "Jev", jevConfig, JEV_KEY);
      const engine = yield* DecisionResolution;
      const decided = yield* engine.decide(agent("p-fail"), {
        ...choice,
        recommendation: { type: "single_choice", optionId: "a" },
        onTimeout: "fail",
      });
      assert.strictEqual(decided.result.status, "failed");
      assert.isUndefined(decided.result.value);
      assert.deepStrictEqual(decided.result.error, { code: "resolver_down" });
    }),
  );

  it.effect("reports a missing key clearly and skips the resolver without a fetch", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const jev = yield* register("p-nokey", "Jev", jevConfig, JEV_KEY);
      store.delete(decisionSecretName(jev.resolverId));
      const engine = yield* DecisionResolution;
      const decided = yield* engine.decide(agent("p-nokey"), choice);
      assert.deepStrictEqual(decided.attempts, [
        {
          resolverId: jev.resolverId,
          kind: "jev",
          outcome: "resolver_down",
          reason: "missing_key",
        },
      ]);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    }),
  );

  it.effect("blocks a capped resolver before the fetch", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-cap", "OpenAI", openAiConfig, OPENAI_KEY, { monthlyCapUsd: 0 });
      const engine = yield* DecisionResolution;
      const decided = yield* engine.decide(agent("p-cap"), choice);
      assert.strictEqual(decided.attempts[0]?.outcome, "budget_exceeded");
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    }),
  );

  it.effect("escalates below minConfidence", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const rule = yield* register("p-conf", "Dice", {
        kind: "rule",
        seedMode: "fixed",
        seed: "s",
      });
      const openai = yield* register("p-conf", "OpenAI", openAiConfig, OPENAI_KEY, {
        monthlyCapUsd: 5,
      });
      routes.openai = async () => openAiAnswer("a");
      const engine = yield* DecisionResolution;
      const decided = yield* engine.decide(agent("p-conf"), { ...choice, minConfidence: 0.9 });
      // Neither resolver reports a confidence, so both escalate. Resolvers
      // registered in the same millisecond are chained by id, so compare sorted.
      assert.deepStrictEqual(
        decided.attempts.map(({ resolverId, outcome }) => [resolverId, outcome]).toSorted(byId),
        [
          [rule.resolverId, "low_confidence"],
          [openai.resolverId, "low_confidence"],
        ].toSorted(byId),
      );
      assert.strictEqual(decided.result.status, "failed");
    }),
  );

  it.effect("returns the earlier request for the same idempotency key", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-idem", "Dice", { kind: "rule", seedMode: "random" });
      const engine = yield* DecisionResolution;
      const first = yield* engine.decide(agent("p-idem"), { ...choice, idempotencyKey: "k1" });
      const second = yield* engine.decide(agent("p-idem"), { ...choice, idempotencyKey: "k1" });
      assert.isFalse(first.duplicate);
      assert.isTrue(second.duplicate);
      assert.deepStrictEqual(second.result, first.result);
    }),
  );

  it.effect("refuses without a resolver and without a grant for the role", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const engine = yield* DecisionResolution;
      const none = yield* Effect.flip(engine.decide(agent("p-none"), choice));
      assert.strictEqual(none.code, "no_resolver");
      yield* register("p-role", "Dice", { kind: "rule", seedMode: "random" }, undefined, {
        roles: ["coordinator"],
      });
      const worker = { ...agent("p-role"), role: "worker" } as const;
      const denied = yield* Effect.flip(engine.decide(worker, choice));
      assert.strictEqual(denied.code, "not_granted");
    }),
  );

  it.effect("redacts key shapes from what it sends", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-redact", "Jev", jevConfig, JEV_KEY);
      const engine = yield* DecisionResolution;
      yield* engine.decide(agent("p-redact"), {
        ...choice,
        context: "token ghp_abcdefghijklmnopqrstuvwxyz0123 here",
      });
      const body = fetchSpy.mock.calls[0]![1].body as string;
      assert.include(body, "[redacted]");
      assert.notInclude(body, "ghp_abcdefghijklmnopqrstuvwxyz0123");
      assert.strictEqual(redactKeyPatterns("a sk-or-v1-0123456789abcdef0123 b"), "a [redacted] b");
    }),
  );

  it.effect("aborts the in-flight fetch when the caller is interrupted", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-cancel", "Jev", jevConfig, JEV_KEY);
      let aborted = false;
      let started!: () => void;
      const fetching = new Promise<void>((resolve) => {
        started = resolve;
      });
      routes.jev = (_url, init) =>
        new Promise((_resolve, reject) => {
          started();
          init.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
      const engine = yield* DecisionResolution;
      const fiber = yield* Effect.forkChild(
        engine.decide(agent("p-cancel"), { ...choice, timeoutMs: 60_000 }),
      );
      yield* Effect.promise(() => fetching);
      yield* Fiber.interrupt(fiber);
      assert.isTrue(aborted);
      const repo = yield* DecisionRepository;
      const page = yield* repo.listRequests("p-cancel", null);
      // The row closes as an already-delivered timeout: no late message to the thread.
      assert.strictEqual(page.items[0]?.status, "failed");
      assert.strictEqual(page.items[0]?.errorCode, "timeout");
      assert.isNotNull(page.items[0]?.deliveredAt);
    }),
  );
  // Ported from the parallel DEC-13 (synara/db85f93d@0355ec07d).
  it.effect("auto skips resolvers that cannot answer the type; an explicit one is refused", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const rule = yield* register("p-type", "Rule", {
        kind: "rule",
        seedMode: "fixed",
        seed: "s",
      });
      yield* register("p-type", "OpenAI", openAiConfig, OPENAI_KEY, { monthlyCapUsd: 5 });
      routes.openai = async () => openAiAnswer(40);
      const engine = yield* DecisionResolution;
      const percent: DecisionRequestInput = { question: "How much?", spec: { type: "percent" } };

      const auto = yield* engine.decide(agent("p-type"), percent);
      assert.strictEqual(auto.result.resolvedBy.kind, "openai");
      assert.deepStrictEqual(auto.result.value, { type: "percent", value: 40 });

      const explicit = yield* Effect.flip(
        engine.decide(agent("p-type"), { ...percent, resolverId: rule.resolverId }),
      );
      assert.strictEqual(explicit.code, "unsupported_type");

      // The built-in rule adapter answers a choice without any network.
      fetchSpy.mockClear();
      const ruled = yield* engine.decide(agent("p-type"), {
        ...choice,
        resolverId: rule.resolverId,
      });
      assert.strictEqual(ruled.result.status, "resolved");
      assert.strictEqual(ruled.result.resolvedBy.kind, "rule");
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
    }),
  );

  it.effect("an explicit human resolver creates the pending card directly", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-direct", "Jev", jevConfig, JEV_KEY);
      const human = yield* register("p-direct", "Owner", { kind: "human" });
      const engine = yield* DecisionResolution;
      const surfaced: string[] = [];
      const decided = yield* engine.decide(
        agent("p-direct"),
        { ...choice, resolverId: human.resolverId },
        { onHumanPending: (record) => Effect.sync(() => void surfaced.push(record.decisionId)) },
      );
      assert.strictEqual(decided.result.status, "pending");
      assert.strictEqual(decided.record.resolverId, human.resolverId);
      assert.strictEqual(fetchSpy.mock.calls.length, 0);
      assert.deepStrictEqual(surfaced, [decided.result.decisionId]);

      const unreachable = yield* Effect.flip(
        engine.decide(agent("p-direct", "thread-p-direct", false), {
          ...choice,
          resolverId: human.resolverId,
        }),
      );
      assert.strictEqual(unreachable.code, "not_granted");
    }),
  );
});

fakeLayer("DecisionResolution post-validation and deadline", (it) => {
  it.effect("escalates an answer outside the spec to the next resolver", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      const jev = yield* register("p-spec", "Jev", jevConfig, JEV_KEY);
      yield* register("p-spec", "OpenAI", openAiConfig, OPENAI_KEY, { monthlyCapUsd: 5 });
      // An option id outside the spec is untrusted output: invalid_answer, next resolver.
      fakeAdapters.jev = answered({ type: "single_choice", optionId: "zzz" });
      fakeAdapters.openai = answered({ type: "single_choice", optionId: "b" });
      const decided = yield* (yield* DecisionResolution).decide(agent("p-spec"), {
        ...choice,
        resolverId: jev.resolverId,
      });
      assert.deepStrictEqual(
        decided.attempts.map((attempt) => attempt.outcome),
        ["invalid_answer", "ok"],
      );
      assert.strictEqual(decided.result.resolvedBy.kind, "openai");
      assert.deepStrictEqual(decided.result.value, { type: "single_choice", optionId: "b" });
    }),
  );

  it.effect("enforces the request deadline even when an adapter ignores it", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      yield* register("p-deadline", "Jev", jevConfig, JEV_KEY);
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      fakeAdapters.jev = () => {
        started();
        return new Promise<DecisionAdapterOutcome>(() => undefined);
      };
      const fiber = yield* Effect.forkChild(
        (yield* DecisionResolution).decide(agent("p-deadline", "thread-p-deadline", false), {
          ...choice,
          timeoutMs: 2_000,
        }),
      );
      yield* Effect.promise(() => running);
      yield* TestClock.adjust("3 seconds");
      const { result, attempts } = yield* Fiber.join(fiber);
      assert.strictEqual(result.status, "failed");
      assert.deepStrictEqual(result.error, { code: "timeout" });
      assert.strictEqual(attempts[0]?.reason, "deadline");
    }),
  );
});
