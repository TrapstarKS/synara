import type {
  DecisionResolverConfig,
  OrchestrationThreadShell,
  ProjectId,
  RemoteAgentCallerPolicy,
} from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { beforeEach, vi } from "vitest";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import type { DecisionFetch } from "../decisions/adapters/http.ts";
import { DecisionRepositoryLive } from "../decisions/Layers/DecisionRepository.ts";
import { makeDecisionService } from "../decisions/Layers/DecisionService.ts";
import { makeDecisionResolutionLive } from "../decisions/resolution.ts";
import {
  DecisionRepository,
  type DecisionRequestRecord,
} from "../decisions/Services/DecisionRepository.ts";
import {
  DecisionResolution,
  type DecisionRequester,
} from "../decisions/Services/DecisionResolution.ts";
import { DecisionService } from "../decisions/Services/DecisionService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  DECISION_CAPABILITY,
  UNTRUSTED_DECISION_NOTE,
  makeDecisionTools,
} from "./decisionTools.ts";
import type { McpToolCallResult } from "./protocol.ts";
import type { ToolContext, ToolEntry } from "./toolRuntime.ts";

// Fake values only; the Jev fetch below never leaves the process.
const JEV_KEY = "ts-fake-key-0003";
const HOOK_SECRET_URL = "https://hooks.example/decide";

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

const jevFetch = vi.fn<DecisionFetch>(
  async () =>
    new Response(
      JSON.stringify({
        model: "jev-1",
        answers: {
          decision: {
            type: "choice",
            choice: "b",
            probabilities: { a: 0.2, b: 0.8 },
            confidence: 0.8,
          },
        },
      }),
    ),
);
beforeEach(() => {
  store.clear();
  jevFetch.mockClear();
});

const layer = it.layer(
  makeDecisionResolutionLive({ fetch: jevFetch }).pipe(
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

// Thread id -> requester. A thread missing here is not a project agent.
const requesters = new Map<string, DecisionRequester>();
const agentThread = (
  threadId: string,
  projectId: string,
  role: "coordinator" | "worker" | "solo",
) => requesters.set(threadId, { kind: "agent", projectId, role, threadId, humanReachable: true });

const makeTools = (surfaced: DecisionRequestRecord[] = []) =>
  Effect.gen(function* () {
    const tools = makeDecisionTools({
      resolution: yield* DecisionResolution,
      repository: yield* DecisionRepository,
      service: yield* DecisionService,
      requesterFor: (threadId) => Effect.succeed(requesters.get(threadId) ?? null),
      onHumanPending: (record) => Effect.sync(() => void surfaced.push(record)),
    });
    return new Map<string, ToolEntry>(tools.map((tool) => [tool.definition.name, tool]));
  });

const context = (threadId: string, remoteCaller?: RemoteAgentCallerPolicy): ToolContext => ({
  ...(remoteCaller ? { remoteCaller } : {}),
  principal: {
    kind: "provider-session",
    sessionKey: "gateway-session:test",
    threadId,
    provider: "codex",
    turnId: "turn-1",
  },
  callerThreadId: threadId,
  callerThreadLabel: null,
  callerSessionKey: "gateway-session:test",
  callerProvider: "codex",
  callerCapabilities: new Set([DECISION_CAPABILITY]),
  callerTurnId: "turn-1",
  assertCallerTurnActive: () => Effect.void,
  jsonRpcRequestId: 1,
});

const call = (
  tools: Map<string, ToolEntry>,
  name: string,
  args: Record<string, unknown>,
  threadId: string,
  remoteCaller?: RemoteAgentCallerPolicy,
) => tools.get(name)!.handler(args, context(threadId, remoteCaller));

const payload = (result: McpToolCallResult): Record<string, any> => {
  const text = result.content.find((entry) => entry.type === "text");
  return JSON.parse(text && "text" in text ? text.text : "{}");
};

const listedIn = (tools: Map<string, ToolEntry>, threadId: string) =>
  Effect.forEach([...tools.values()], (tool) =>
    tool.listedForEffect!({ id: threadId } as unknown as OrchestrationThreadShell, "codex"),
  );

const register = (
  projectId: string,
  config: DecisionResolverConfig,
  secret?: string,
  roles?: ReadonlyArray<"coordinator" | "worker" | "solo">,
) =>
  Effect.gen(function* () {
    const service = yield* DecisionService;
    return (yield* service.register(
      {
        name: config.kind,
        config,
        grant: {
          projectIds: [projectId] as unknown as ReadonlyArray<ProjectId>,
          ...(roles === undefined ? {} : { roles }),
        },
        ...(config.kind === "custom-http" ? { monthlyCapUsd: 1 } : {}),
      },
      secret,
    )).resolver;
  });

// Resolvers serve every project, so each test starts from an empty registry.
const clearResolvers = Effect.gen(function* () {
  const service = yield* DecisionService;
  for (const resolver of yield* service.list()) yield* service.remove(resolver.resolverId);
}).pipe(Effect.orDie);

const choiceArgs = {
  question: "Which map?",
  spec: {
    type: "single_choice",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
  },
};

layer("decision tools", (it) => {
  it.effect("stay hidden and refuse without a resolver", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      agentThread("t-empty", "p-empty", "solo");
      const tools = yield* makeTools();
      assert.deepStrictEqual(yield* listedIn(tools, "t-empty"), [false, false, false]);
      const refused = payload(yield* call(tools, "synara_decide", choiceArgs, "t-empty"));
      assert.strictEqual(refused.error.code, "no_resolver");
    }),
  );

  it.effect("give a worker not_granted when only the coordinator is granted", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      agentThread("t-coord", "p-roles", "coordinator");
      agentThread("t-worker", "p-roles", "worker");
      yield* register("p-roles", { kind: "rule", seedMode: "random" }, undefined, ["coordinator"]);
      const tools = yield* makeTools();
      assert.deepStrictEqual(yield* listedIn(tools, "t-coord"), [true, true, true]);
      assert.deepStrictEqual(yield* listedIn(tools, "t-worker"), [false, false, false]);
      const refused = payload(yield* call(tools, "synara_decide", choiceArgs, "t-worker"));
      assert.strictEqual(refused.error.code, "not_granted");
    }),
  );

  it.effect("return a typed Jev choice framed as untrusted data", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      agentThread("t-jev", "p-jev", "solo");
      const jev = yield* register(
        "p-jev",
        { kind: "jev", via: "typesafe", model: "jev-1" },
        JEV_KEY,
      );
      const tools = yield* makeTools();
      const result = payload(yield* call(tools, "synara_decide", choiceArgs, "t-jev"));
      assert.strictEqual(result.note, UNTRUSTED_DECISION_NOTE);
      assert.strictEqual(result.decision.status, "resolved");
      assert.deepStrictEqual(result.decision.value, { type: "single_choice", optionId: "b" });
      assert.strictEqual(result.decision.resolvedBy.resolverId, jev.resolverId);
      assert.deepStrictEqual(result.decision.probabilities, { a: 0.2, b: 0.8 });

      const read = payload(
        yield* call(
          tools,
          "synara_get_decision",
          { decisionId: result.decision.decisionId },
          "t-jev",
        ),
      );
      assert.deepStrictEqual(read.decision, result.decision);
      agentThread("t-other", "p-other", "solo");
      const hidden = payload(
        yield* call(
          tools,
          "synara_get_decision",
          { decisionId: result.decision.decisionId },
          "t-other",
        ),
      );
      assert.strictEqual(hidden.error.code, "not_found");
    }),
  );

  it.effect("hand a human decision back as pending and surface its card once", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      agentThread("t-human", "p-human", "solo");
      yield* register("p-human", { kind: "human" });
      const surfaced: DecisionRequestRecord[] = [];
      const tools = yield* makeTools(surfaced);
      const result = payload(yield* call(tools, "synara_decide", choiceArgs, "t-human"));
      assert.strictEqual(result.status, "pending");
      assert.strictEqual(result.message, "The answer will arrive as a message in this thread.");
      assert.strictEqual(result.decisionId, result.decision.decisionId);
      assert.deepStrictEqual(
        surfaced.map((record) => record.decisionId),
        [result.decisionId],
      );
    }),
  );

  it.effect("report invalid input by field without deciding", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      agentThread("t-bad", "p-bad", "solo");
      yield* register("p-bad", { kind: "rule", seedMode: "random" });
      const tools = yield* makeTools();
      const result = payload(
        yield* call(
          tools,
          "synara_decide",
          { question: "q", spec: { type: "percent", extra: 1 } },
          "t-bad",
        ),
      );
      assert.strictEqual(result.error.code, "invalid_input");
      assert.include(result.error.message, "extra");
    }),
  );

  it.effect("list resolvers without secrets or URLs and keep a remote caller read-only", () =>
    Effect.gen(function* () {
      yield* clearResolvers;
      agentThread("t-list", "p-list", "solo");
      yield* register("p-list", { kind: "custom-http", url: HOOK_SECRET_URL });
      yield* register("p-list", { kind: "jev", via: "openrouter", model: "jev-1" }, JEV_KEY);
      const tools = yield* makeTools();
      const listed = yield* call(tools, "synara_list_decision_resolvers", {}, "t-list");
      const text = JSON.stringify(listed);
      assert.notInclude(text, HOOK_SECRET_URL);
      assert.notInclude(text, JEV_KEY);
      const resolvers = (payload(listed).resolvers as Array<Record<string, unknown>>).toSorted(
        (a, b) => String(a.kind).localeCompare(String(b.kind)),
      );
      assert.deepStrictEqual(
        resolvers.map(({ kind, approxCostUsd }) => [kind, approxCostUsd]),
        [
          ["custom-http", null],
          ["jev", 0.000042],
        ],
      );
      assert.notInclude(resolvers[1]!.types as string[], "structured");

      const remote = { peerOwnerId: "peer" } as unknown as RemoteAgentCallerPolicy;
      const refused = payload(yield* call(tools, "synara_decide", choiceArgs, "t-list", remote));
      assert.strictEqual(refused.error.code, "capability_denied");
      assert.strictEqual(jevFetch.mock.calls.length, 0);
    }),
  );
});
