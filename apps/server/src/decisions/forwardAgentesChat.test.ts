// DEC-22: a human decision forwarded to agentes.chat. The agentes.chat side is a fake bot
// that receives the push envelope and calls the external tools; nothing leaves the process.

import type {
  DecisionResolver,
  DecisionValue,
  ExternalMcpBotBinding,
  ExternalMcpCapability,
} from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import type { McpToolCallResult } from "../agentGateway/protocol.ts";
import { makeExternalDecisionTools } from "../externalMcp/decisionsExternal.ts";
import type { PushOutboxEnqueueInput } from "../externalMcp/push/pushOutbox.ts";
import type { ExternalMcpVerifiedClient } from "../externalMcp/Services/ExternalMcpService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  type AgentesChatForwardDeps,
  decisionRequestedDedupeKey,
  forwardDecisionToAgentesChat,
} from "./forwardAgentesChat.ts";
import { DecisionRepositoryLive } from "./Layers/DecisionRepository.ts";
import { resolveHumanDecision } from "./resolveHuman.ts";
import {
  DecisionRepository,
  type DecisionRepositoryShape,
  type InsertDecisionRequestInput,
} from "./Services/DecisionRepository.ts";

const layer = it.layer(DecisionRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)));

const NOW_MS = Date.parse("2026-12-09T12:00:00.000Z");
const FUTURE = "2026-12-10T00:00:00.000Z";
const PAST = "2026-12-08T00:00:00.000Z";

const humanResolver = (resolverId: string, forward: boolean, enabled = true): DecisionResolver =>
  ({
    resolverId,
    name: `Human ${resolverId}`,
    kind: "human",
    config: forward ? { kind: "human", forward: "agentes-chat" } : { kind: "human" },
    grant: { projectIds: ["project-a", "project-b"], roles: ["worker"], bots: "bound" },
    enabled,
    state: "ready",
  }) as unknown as DecisionResolver;

const request = (
  decisionId: string,
  overrides: Partial<InsertDecisionRequestInput> = {},
): InsertDecisionRequestInput => ({
  decisionId,
  projectId: "project-a",
  callerKind: "agent",
  callerThreadId: "thread-1",
  callerAgentId: null,
  resolverId: "human-fwd",
  type: "single_choice",
  question: "Which plan ships first?",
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
  deadlineAt: FUTURE,
  createdAt: "2026-12-09T11:59:00.000Z",
  ...overrides,
});

const binding = (
  bindingId: string,
  overrides: Partial<ExternalMcpBotBinding> = {},
): ExternalMcpBotBinding =>
  ({
    bindingId,
    integrationId: "int-1",
    callerOrg: "org",
    callerAgentId: "agent-1",
    agentLabel: "Radar",
    projectId: "project-a",
    capabilities: ["projects:read", "decisions:use"],
    writeGrants: {
      tasks: { state: "off", expiresAt: null },
      interrupt: { state: "off", expiresAt: null },
      automations: { state: "off", expiresAt: null },
      memory: { state: "off", expiresAt: null },
      decisions: { state: "on", expiresAt: FUTURE },
    },
    ...overrides,
  }) as unknown as ExternalMcpBotBinding;

const OFF = { state: "off", expiresAt: null } as const;

/** Push outbox stand-in that records envelopes and dedupes like the real one. */
const makeFakeOutbox = () => {
  const enqueued: PushOutboxEnqueueInput[] = [];
  const keys = new Set<string>();
  const enqueue: AgentesChatForwardDeps["enqueue"] = (input) =>
    Effect.sync(() => {
      const key = `${input.destinationId}|${input.dedupeKey}`;
      if (keys.has(key)) return { outcome: "duplicate" as const };
      keys.add(key);
      enqueued.push(input);
      return { outcome: "enqueued" as const, deliveryId: `d-${enqueued.length}`, expiredByCap: 0 };
    });
  return { enqueued, enqueue };
};

const destination = (
  destinationId: string,
  bindingId: string | null,
  overrides: Partial<{ projectIds: string[]; status: "active" | "needs-reconfigure" }> = {},
) => ({
  destinationId,
  integrationId: "int-1",
  projectIds: ["project-a"],
  status: "active" as const,
  bindingId,
  ...overrides,
});

const forwardDeps = (
  destinations: ReturnType<typeof destination>[],
  bindings: ExternalMcpBotBinding[],
  enqueue: AgentesChatForwardDeps["enqueue"],
): AgentesChatForwardDeps => ({
  listDestinations: () => Effect.succeed(destinations),
  listBotBindings: () => Effect.succeed(bindings),
  enqueue,
  now: () => new Date(NOW_MS),
});

/** The fake agentes.chat bot: an integration client calling Synara's external tools. */
const makeBot = (
  repository: DecisionRepositoryShape,
  options: {
    capabilities?: ExternalMcpCapability[];
    bindings?: ExternalMcpBotBinding[] | null;
    delivered?: string[];
  } = {},
) => {
  const tools = makeExternalDecisionTools({
    externalMcp: {
      assertProject: (client, projectId) =>
        client.allowedProjectIds.has(projectId)
          ? Effect.void
          : Effect.fail(new Error("project not granted") as never),
    },
    repository,
    now: () => NOW_MS,
    ...(options.delivered === undefined
      ? {}
      : {
          delivery: {
            deliver: (decisionId: string) =>
              Effect.sync(() => {
                options.delivered!.push(decisionId);
                return "delivered" as const;
              }),
          },
        }),
  });
  const client = {
    capabilities: new Set(options.capabilities ?? ["projects:read", "decisions:use"]),
    allowedProjectIds: new Set(["project-a"]),
  } as unknown as ExternalMcpVerifiedClient;
  const bindings = options.bindings === undefined ? [binding("b-1")] : options.bindings;
  const context = {
    client,
    caller: bindings === null ? null : { agentId: "agent-1", bindings },
    assertActive: () => Effect.void,
  };
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools.find((entry) => entry.definition.name === name);
    assert.isDefined(tool);
    return tool!.handler(args, context).pipe(Effect.map(parseResult));
  };
  return {
    get: (decisionId: string, projectId?: string) =>
      call("synara_get_decision", { decisionId, ...(projectId ? { projectId } : {}) }),
    resolve: (decisionId: string, value: unknown) =>
      call("synara_resolve_decision", { decisionId, value }),
  };
};

const parseResult = (result: McpToolCallResult) => {
  const content = result.content[0];
  const body = JSON.parse(content?.type === "text" ? content.text : "{}") as Record<
    string,
    unknown
  > & { error?: { code: string } };
  return { isError: result.isError === true, body, code: body.error?.code ?? null };
};

const CHOOSE_B: DecisionValue = { type: "single_choice", optionId: "b" } as DecisionValue;

const seed = (repo: DecisionRepositoryShape, ...requests: InsertDecisionRequestInput[]) =>
  Effect.gen(function* () {
    yield* repo.upsert(humanResolver("human-fwd", true), "2026-12-09T00:00:00.000Z");
    yield* repo.upsert(humanResolver("human-local", false), "2026-12-09T00:00:00.000Z");
    for (const entry of requests) yield* repo.insertRequest(entry);
  });

it.effect("sends only ids, to eligible bound destinations, once per decision", () =>
  Effect.gen(function* () {
    const outbox = makeFakeOutbox();
    const deps = forwardDeps(
      [
        destination("dest-ok", "b-ok"),
        destination("dest-unbound", null),
        destination("dest-other-project", "b-ok", { projectIds: ["project-b"] }),
        destination("dest-reconfigure", "b-ok", { status: "needs-reconfigure" }),
        destination("dest-grant-off", "b-off"),
        destination("dest-grant-expired", "b-expired"),
        destination("dest-no-capability", "b-nocap"),
        destination("dest-wrong-project-binding", "b-project-b"),
      ],
      [
        binding("b-ok"),
        binding("b-off", {
          writeGrants: { ...binding("x").writeGrants, decisions: OFF },
        }),
        binding("b-expired", {
          writeGrants: {
            ...binding("x").writeGrants,
            decisions: { state: "on", expiresAt: PAST },
          },
        }),
        binding("b-nocap", { capabilities: ["projects:read"] }),
        binding("b-project-b", { projectId: "project-b" as ExternalMcpBotBinding["projectId"] }),
      ],
      outbox.enqueue,
    );
    const input = {
      request: { ...request("dec-1"), resolverId: "human-fwd" },
      resolver: humanResolver("human-fwd", true),
    };

    const first = yield* forwardDecisionToAgentesChat(deps, input);
    assert.deepStrictEqual(first, { kind: "forwarded", destinationIds: ["dest-ok"] });
    assert.strictEqual(outbox.enqueued.length, 1);
    const [sent] = outbox.enqueued;
    assert.strictEqual(sent?.dedupeKey, decisionRequestedDedupeKey("dec-1"));
    // Metadata only: no question, options or context leaves through the push.
    assert.deepStrictEqual(sent?.envelope, {
      type: "synara.event.v1",
      kind: "decision-requested",
      threadId: "thread-1",
      projectId: "project-a",
      decisionId: "dec-1",
      occurredAt: "2026-12-09T11:59:00.000Z",
    } as unknown as PushOutboxEnqueueInput["envelope"]);

    // A replay reuses the dedupe key: nothing new is stored.
    const replay = yield* forwardDecisionToAgentesChat(deps, input);
    assert.deepStrictEqual(replay, { kind: "forwarded", destinationIds: ["dest-ok"] });
    assert.strictEqual(outbox.enqueued.length, 1);
  }),
);

it.effect("stays off without the forward option, for settled decisions and without a thread", () =>
  Effect.gen(function* () {
    const outbox = makeFakeOutbox();
    const deps = forwardDeps([destination("dest-ok", "b-ok")], [binding("b-ok")], outbox.enqueue);
    const forward = (
      overrides: Partial<InsertDecisionRequestInput>,
      resolver: DecisionResolver | null,
    ) => forwardDecisionToAgentesChat(deps, { request: request("dec-x", overrides), resolver });

    assert.deepStrictEqual(yield* forward({}, humanResolver("human-local", false)), {
      kind: "off",
    });
    assert.deepStrictEqual(yield* forward({}, null), { kind: "off" });
    assert.deepStrictEqual(
      yield* forward({ status: "resolved" as never }, humanResolver("human-fwd", true)),
      { kind: "off" },
    );
    assert.deepStrictEqual(
      yield* forward({ callerThreadId: null }, humanResolver("human-fwd", true)),
      { kind: "no_thread" },
    );
    assert.strictEqual(outbox.enqueued.length, 0);
  }),
);

it.effect("reports a failed route read without failing the decision", () =>
  Effect.gen(function* () {
    const outbox = makeFakeOutbox();
    const result = yield* forwardDecisionToAgentesChat(
      {
        listDestinations: () => Effect.fail(new Error("sql detail")),
        listBotBindings: () => Effect.succeed([]),
        enqueue: outbox.enqueue,
      },
      { request: request("dec-2"), resolver: humanResolver("human-fwd", true) },
    );
    assert.deepStrictEqual(result, { kind: "failed" });
  }),
);

layer("external decision tools", (it) => {
  it.effect("an answer in agentes.chat closes the Synara card; a second answer is refused", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* seed(repo, request("dec-bot-first"));
      const bot = makeBot(repo);

      const read = yield* bot.get("dec-bot-first");
      assert.isFalse(read.isError);
      assert.strictEqual(read.body.untrusted, true);
      assert.strictEqual(read.body.question, "Which plan ships first?");
      assert.strictEqual(read.body.status, "pending");

      const answered = yield* bot.resolve("dec-bot-first", CHOOSE_B);
      assert.isFalse(answered.isError);
      assert.strictEqual(answered.body.status, "resolved");
      const stored = yield* repo.getRequest("dec-bot-first");
      assert.strictEqual(stored?.status, "resolved");
      assert.deepStrictEqual(stored?.value, CHOOSE_B);
      assert.deepStrictEqual(stored?.resolvedBy as unknown, {
        kind: "human",
        resolverId: "human-fwd",
      });

      // The owner's card in Synara now loses.
      const owner = yield* resolveHumanDecision(repo, {
        request: stored!,
        value: { type: "single_choice", optionId: "a" } as DecisionValue,
        nowMs: NOW_MS,
      });
      assert.strictEqual(owner.kind, "already_resolved");
      // And so does a second bot answer.
      const again = yield* bot.resolve("dec-bot-first", CHOOSE_B);
      assert.strictEqual(again.code, "already_resolved");
    }),
  );

  it.effect("an answer in Synara first makes the agentes.chat answer already_resolved", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* seed(repo, request("dec-owner-first"));
      const pending = yield* repo.getRequest("dec-owner-first");
      const owner = yield* resolveHumanDecision(repo, {
        request: pending!,
        value: { type: "single_choice", optionId: "a" } as DecisionValue,
        nowMs: NOW_MS,
      });
      assert.strictEqual(owner.kind, "resolved");

      const bot = makeBot(repo);
      const late = yield* bot.resolve("dec-owner-first", CHOOSE_B);
      assert.strictEqual(late.code, "already_resolved");
      const read = yield* bot.get("dec-owner-first");
      assert.strictEqual(read.body.status, "resolved");
      assert.deepStrictEqual(read.body.value, { type: "single_choice", optionId: "a" });
    }),
  );

  it.effect("refuses answers outside the forward, grant, capability and spec", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* seed(
        repo,
        request("dec-guard"),
        request("dec-local", { resolverId: "human-local" }),
        request("dec-other-project", { projectId: "project-b" }),
        request("dec-expired", { deadlineAt: PAST }),
      );
      const bot = makeBot(repo);

      assert.strictEqual((yield* bot.resolve("dec-local", CHOOSE_B)).code, "not_found");
      assert.strictEqual((yield* bot.get("dec-local")).code, "not_found");
      assert.strictEqual((yield* bot.resolve("dec-other-project", CHOOSE_B)).code, "not_found");
      assert.strictEqual((yield* bot.resolve("dec-missing", CHOOSE_B)).code, "not_found");
      assert.strictEqual((yield* bot.resolve("dec-expired", CHOOSE_B)).code, "expired");
      assert.strictEqual(
        (yield* bot.resolve("dec-guard", { type: "single_choice", optionId: "zzz" })).code,
        "invalid_answer",
      );
      assert.strictEqual(
        (yield* bot.resolve("dec-guard", { type: "boolean", value: true })).code,
        "invalid_answer",
      );
      assert.strictEqual((yield* bot.resolve("dec-guard", "b")).code, "invalid_arguments");

      const noGrant = makeBot(repo, {
        bindings: [
          binding("b-1", { writeGrants: { ...binding("x").writeGrants, decisions: OFF } }),
        ],
      });
      assert.strictEqual((yield* noGrant.resolve("dec-guard", CHOOSE_B)).code, "write_denied");
      assert.strictEqual((yield* noGrant.get("dec-guard")).code, "write_denied");

      const noCapability = makeBot(repo, { capabilities: ["projects:read"] });
      assert.strictEqual(
        (yield* noCapability.resolve("dec-guard", CHOOSE_B)).code,
        "capability_denied",
      );

      // The owner disabling the resolver hides its decisions from bots.
      yield* repo.upsert(humanResolver("human-fwd", true, false), "2026-12-09T00:00:01.000Z");
      assert.strictEqual((yield* bot.resolve("dec-guard", CHOOSE_B)).code, "not_found");

      const stillOpen = yield* repo.getRequest("dec-guard");
      assert.strictEqual(stillOpen?.status, "pending");
    }),
  );

  // Integration of DEC-21 and DEC-22: one synara_get_decision for both kinds.
  it.effect("a bot reads the decision it asked, never another bot's", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      const asked = {
        resolverId: "human-local",
        callerKind: "bot",
        callerThreadId: null,
      } as const;
      yield* seed(
        repo,
        request("dec-own", { ...asked, callerAgentId: "agent-1" }),
        request("dec-peer", { ...asked, callerAgentId: "agent-2" }),
      );
      const bot = makeBot(repo);

      const own = yield* bot.get("dec-own", "project-a");
      assert.isFalse(own.isError);
      assert.isUndefined(own.body.untrusted);
      assert.strictEqual((own.body.decision as { status: string }).status, "pending");
      assert.strictEqual((yield* bot.get("dec-own", "project-b")).code, "not_found");
      assert.strictEqual((yield* bot.get("dec-peer")).code, "not_found");
      // Asking does not make a decision answerable from outside.
      assert.strictEqual((yield* bot.resolve("dec-own", CHOOSE_B)).code, "not_found");
    }),
  );

  it.effect("delivers a forwarded answer to the asking thread once", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* seed(repo, request("dec-deliver"));
      const delivered: string[] = [];
      const bot = makeBot(repo, { delivered });
      assert.isFalse((yield* bot.resolve("dec-deliver", CHOOSE_B)).isError);
      assert.strictEqual((yield* bot.resolve("dec-deliver", CHOOSE_B)).code, "already_resolved");
      assert.deepStrictEqual(delivered, ["dec-deliver"]);
    }),
  );
});
