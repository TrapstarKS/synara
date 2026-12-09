import type {
  DecisionRequestInput,
  OrchestrationThreadShell,
  ProjectId,
  ThreadId,
  ThreadTurnStartCommand,
} from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { beforeEach, describe } from "vitest";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  DECISION_PRUNE_INTERVAL_MS,
  DECISION_RETENTION_MS,
  DECISION_SWEEP_GRACE_MS,
  makeDecisionDeliveryWith,
} from "./delivery.ts";
import { DecisionRepositoryLive } from "./Layers/DecisionRepository.ts";
import { makeDecisionService } from "./Layers/DecisionService.ts";
import { DECISION_HUMAN_DEADLINE_MS, makeDecisionResolutionLive } from "./resolution.ts";
import { DecisionRepository } from "./Services/DecisionRepository.ts";
import { DecisionResolution } from "./Services/DecisionResolution.ts";
import { DecisionService } from "./Services/DecisionService.ts";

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

// A fresh database per test: a sweep reads every project's rows.
const freshLayer = () =>
  makeDecisionResolutionLive().pipe(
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

type Command = typeof ThreadTurnStartCommand.Type;
let dispatched: Command[] = [];
let archived = new Set<string>();
let failDispatch = false;
beforeEach(() => {
  store.clear();
  dispatched = [];
  archived = new Set();
  failDispatch = false;
});

const threadShell = (threadId: string) =>
  ({
    id: threadId,
    runtimeMode: "full-access",
    interactionMode: "default",
    archivedAt: archived.has(threadId) ? "2026-12-09T00:00:00.000Z" : null,
  }) as unknown as OrchestrationThreadShell;

const makeDelivery = (now?: () => number) =>
  Effect.gen(function* () {
    const resolution = yield* DecisionResolution;
    return makeDecisionDeliveryWith({
      repository: yield* DecisionRepository,
      resultOf: resolution.resultOf,
      threadOf: (threadId) => Effect.succeed(threadShell(threadId)),
      dispatch: (command) =>
        failDispatch
          ? Effect.fail(new Error("thread refused"))
          : Effect.sync(() => void dispatched.push(command)),
      ...(now === undefined ? {} : { now }),
    });
  });

const options = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Beta" },
];
const choice: DecisionRequestInput = {
  question: "Which map?",
  spec: { type: "single_choice", options },
};

/** A pending human decision asked from `thread-<projectId>`. */
const askHuman = (projectId: string, input: DecisionRequestInput = choice) =>
  Effect.gen(function* () {
    const service = yield* DecisionService;
    yield* service.register({
      name: "Me",
      config: { kind: "human" },
      grant: { projectIds: [projectId] as unknown as ReadonlyArray<ProjectId> },
    });
    const engine = yield* DecisionResolution;
    const decided = yield* engine.decide(
      {
        kind: "agent",
        projectId,
        role: "solo",
        threadId: `thread-${projectId}`,
        humanReachable: true,
      },
      input,
    );
    assert.strictEqual(decided.result.status, "pending");
    return decided.record;
  });

const answer = (decisionId: string, optionId: string) =>
  Effect.gen(function* () {
    const repository = yield* DecisionRepository;
    return yield* repository.resolveRequest({
      decisionId,
      status: "resolved",
      value: { type: "single_choice", optionId },
      resolvedBy: { kind: "human", resolverId: "x" as never },
      costNanoUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      resolvedAt: "2026-12-09T12:00:00.000Z",
    });
  });

describe("decision delivery", () => {
  it.effect("delivers a resolved decision once, as a queued typed message", () =>
    Effect.gen(function* () {
      const record = yield* askHuman("p-once");
      const delivery = yield* makeDelivery();
      assert.strictEqual(yield* delivery.deliver(record.decisionId), "pending");
      assert.deepStrictEqual(yield* answer(record.decisionId, "b"), { kind: "resolved" });
      // A second answer loses, and a second delivery sends nothing.
      assert.deepStrictEqual(yield* answer(record.decisionId, "a"), { kind: "already_resolved" });
      assert.strictEqual(yield* delivery.deliver(record.decisionId), "delivered");
      assert.strictEqual(yield* delivery.deliver(record.decisionId), "already");
      assert.strictEqual((yield* delivery.sweep()).delivered, 0);
      assert.lengthOf(dispatched, 1);
      const [command] = dispatched;
      assert.strictEqual(command!.commandId, `decision:${record.decisionId}:delivered:resolved`);
      assert.strictEqual(command!.threadId, "thread-p-once");
      assert.strictEqual(command!.dispatchMode, "queue");
      assert.strictEqual(command!.createdAt, "2026-12-09T12:00:00.000Z");
      assert.isTrue(command!.message.text.startsWith(`Decision ${record.decisionId}: Beta\n`));
      assert.include(command!.message.text, "grants no permission");
    }).pipe(Effect.provide(freshLayer())),
  );

  it.effect("expires an overdue request after a restart and delivers expired", () =>
    Effect.gen(function* () {
      const record = yield* askHuman("p-expire");
      // A fresh delivery (as after a restart) past the deadline and its grace.
      const later = Date.now() + DECISION_HUMAN_DEADLINE_MS + DECISION_SWEEP_GRACE_MS + 1_000;
      const delivery = yield* makeDelivery(() => later);
      assert.deepStrictEqual(yield* delivery.sweep(), { expired: 1, delivered: 1, pruned: 0 });
      const repository = yield* DecisionRepository;
      const stored = yield* repository.getRequest(record.decisionId);
      assert.strictEqual(stored?.status, "expired");
      assert.strictEqual(stored?.errorCode, "timeout");
      assert.isNotNull(stored?.deliveredAt);
      assert.include(dispatched[0]!.message.text, "expired without an answer");
      assert.deepStrictEqual(yield* delivery.sweep(), { expired: 0, delivered: 0, pruned: 0 });
    }).pipe(Effect.provide(freshLayer())),
  );

  it.effect("turns an expired request with a recommendation into a provisional answer", () =>
    Effect.gen(function* () {
      const record = yield* askHuman("p-prov", {
        ...choice,
        recommendation: { type: "single_choice", optionId: "a" },
      });
      const later = Date.now() + DECISION_HUMAN_DEADLINE_MS + DECISION_SWEEP_GRACE_MS + 1_000;
      const delivery = yield* makeDelivery(() => later);
      yield* delivery.sweep();
      const repository = yield* DecisionRepository;
      const stored = yield* repository.getRequest(record.decisionId);
      assert.strictEqual(stored?.status, "provisional");
      assert.deepStrictEqual(stored?.value, { type: "single_choice", optionId: "a" });
      assert.include(dispatched[0]!.message.text, "Alpha (provisional");
      // The owner may still answer; the revision is delivered as its own message.
      yield* answer(record.decisionId, "b");
      yield* delivery.sweep();
      assert.deepStrictEqual(
        dispatched.map((command) => command.commandId),
        [
          `decision:${record.decisionId}:delivered:provisional`,
          `decision:${record.decisionId}:delivered:resolved`,
        ],
      );
    }).pipe(Effect.provide(freshLayer())),
  );

  it.effect("only audits a decision whose thread is archived", () =>
    Effect.gen(function* () {
      const record = yield* askHuman("p-archived");
      archived.add("thread-p-archived");
      yield* answer(record.decisionId, "a");
      const delivery = yield* makeDelivery();
      assert.strictEqual(yield* delivery.deliver(record.decisionId), "audit_only");
      assert.lengthOf(dispatched, 0);
    }).pipe(Effect.provide(freshLayer())),
  );

  it.effect("updates the card of a bot's decision but queues nothing to that thread", () =>
    Effect.gen(function* () {
      const projectId = "p-bot" as ProjectId;
      const threadId = "thread-p-bot" as ThreadId;
      const service = yield* DecisionService;
      yield* service.register({
        name: "Me",
        config: { kind: "human", botCardThreads: [{ projectId, threadId }] },
        grant: { projectIds: [projectId], bots: "bound" },
      });
      const engine = yield* DecisionResolution;
      const decided = yield* engine.decide(
        { kind: "bot", projectId, agentId: "agent-1", threadId, humanReachable: true },
        choice,
      );
      assert.strictEqual(decided.result.status, "pending");
      yield* answer(decided.record.decisionId, "a");
      const settled: string[] = [];
      const resolution = yield* DecisionResolution;
      const delivery = makeDecisionDeliveryWith({
        repository: yield* DecisionRepository,
        resultOf: resolution.resultOf,
        threadOf: (id) => Effect.succeed(threadShell(id)),
        dispatch: (command) => Effect.sync(() => void dispatched.push(command)),
        onSettled: (record) => Effect.sync(() => void settled.push(record.decisionId)),
      });
      assert.strictEqual(yield* delivery.deliver(decided.record.decisionId), "audit_only");
      assert.deepStrictEqual(settled, [decided.record.decisionId]);
      assert.lengthOf(dispatched, 0);
    }).pipe(Effect.provide(freshLayer())),
  );

  it.effect("keeps a refused delivery owed until a later sweep succeeds", () =>
    Effect.gen(function* () {
      const record = yield* askHuman("p-retry");
      yield* answer(record.decisionId, "a");
      const delivery = yield* makeDelivery();
      failDispatch = true;
      assert.deepStrictEqual(yield* delivery.sweep(), { expired: 0, delivered: 0, pruned: 0 });
      failDispatch = false;
      assert.deepStrictEqual(yield* delivery.sweep(), { expired: 0, delivered: 1, pruned: 0 });
      assert.lengthOf(dispatched, 1);
    }).pipe(Effect.provide(freshLayer())),
  );

  it.effect("deletes delivered requests past the 90-day retention, at most every 6 hours", () =>
    Effect.gen(function* () {
      const repository = yield* DecisionRepository;
      const old = yield* askHuman("p-old");
      yield* answer(old.decisionId, "a");
      assert.strictEqual(yield* (yield* makeDelivery()).deliver(old.decisionId), "delivered");
      // Settled but still owed: kept until it is delivered.
      const owed = yield* askHuman("p-owed");
      yield* answer(owed.decisionId, "b");
      const pending = yield* askHuman("p-pending");

      let at = Date.parse(old.createdAt) + DECISION_RETENTION_MS + 60_000;
      const delivery = yield* makeDelivery(() => at);
      failDispatch = true;
      const first = yield* delivery.sweep();
      // The overdue pending request expires, but its delivery is refused too.
      assert.deepStrictEqual(first, { expired: 1, delivered: 0, pruned: 1 });
      assert.isNull(yield* repository.getRequest(old.decisionId));
      assert.isNotNull(yield* repository.getRequest(owed.decisionId));
      assert.isNotNull(yield* repository.getRequest(pending.decisionId));

      failDispatch = false;
      at += 60_000;
      // Delivered now, but the next retention pass waits for its interval.
      assert.deepStrictEqual(yield* delivery.sweep(), { expired: 0, delivered: 2, pruned: 0 });
      at += DECISION_PRUNE_INTERVAL_MS;
      assert.deepStrictEqual(yield* delivery.sweep(), { expired: 0, delivered: 0, pruned: 2 });
      assert.isNull(yield* repository.getRequest(owed.decisionId));
    }).pipe(Effect.provide(freshLayer())),
  );
});
