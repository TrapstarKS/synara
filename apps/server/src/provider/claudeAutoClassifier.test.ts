import { describe, expect, it } from "@effect/vitest";
import type { ClaudeAutoPool, ClaudeAutoRouteDecision } from "@synara/shared/modelAutoRouter";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import type { DecisionRequestInput, DecisionResult } from "@synara/contracts";

import {
  buildClaudeAutoClassifierPrompt,
  buildClaudeAutoResolverQuestion,
  classifyClaudeAutoDecision,
  resolveClaudeAutoSlotWithDecision,
  type ClaudeAutoClassifierAnswer,
} from "./claudeAutoClassifier.ts";

const pool: ClaudeAutoPool = {
  light: { model: "claude-haiku-4-5", effort: "low", maxEffort: "medium" },
  standard: { model: "claude-sonnet-5", effort: "medium", maxEffort: "high" },
};

const uncertain: ClaudeAutoRouteDecision = {
  slot: "standard",
  model: "claude-sonnet-5",
  effort: "medium",
  reasons: ["R6"],
  confidence: 0.5,
  source: "rules",
};

const counting = (answer: Effect.Effect<ClaudeAutoClassifierAnswer>) => {
  const calls: unknown[] = [];
  return {
    calls,
    classify: (request: unknown) => {
      calls.push(request);
      return answer;
    },
  };
};

describe("classifyClaudeAutoDecision", () => {
  it.effect("off by default does not call", () =>
    Effect.gen(function* () {
      const mock = counting(Effect.succeed({ slot: "light", effort: "low" }));
      const result = yield* classifyClaudeAutoDecision({
        enabled: false,
        decision: uncertain,
        pool,
        text: "hello",
        classify: mock.classify,
      });
      expect(mock.calls).toHaveLength(0);
      expect(result).toEqual(uncertain);
    }),
  );

  it.effect("never runs on sticky or confident turns", () =>
    Effect.gen(function* () {
      const mock = counting(Effect.succeed({ slot: "light", effort: "low" }));
      for (const decision of [
        { ...uncertain, source: "sticky" as const, reasons: ["R3" as const] },
        { ...uncertain, confidence: 1 },
        { ...uncertain, reasons: ["R6" as const, "R7" as const] },
      ]) {
        const result = yield* classifyClaudeAutoDecision({
          enabled: true,
          decision,
          pool,
          text: "hello",
          classify: mock.classify,
        });
        expect(result).toEqual(decision);
      }
      expect(mock.calls).toHaveLength(0);
    }),
  );

  it.effect("timeout falls back to rules", () =>
    Effect.gen(function* () {
      const fiber = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        classify: () => Effect.never,
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("4 seconds");
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual({ ...uncertain, classifierLatencyMs: 4_000, judge: "model" });
    }),
  );

  it.effect("out-of-pool answer is ignored", () =>
    Effect.gen(function* () {
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        classify: () => Effect.succeed({ slot: "heavy", effort: "high" }),
      });
      expect(result).toEqual({ ...uncertain, classifierLatencyMs: 0, judge: "model" });
    }),
  );

  it.effect("in-pool answer picks the slot, clamps effort and sends truncated text", () =>
    Effect.gen(function* () {
      const mock = counting(Effect.succeed({ slot: "light", effort: "xhigh" }));
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "x".repeat(5_000),
        classify: mock.classify,
      });
      expect(result).toMatchObject({
        slot: "light",
        model: "claude-haiku-4-5",
        effort: "low",
        source: "classifier",
        judge: "model",
      });
      expect(mock.calls).toEqual([
        { text: "x".repeat(2_000), slots: ["light", "standard"], model: "claude-haiku-4-5" },
      ]);
    }),
  );

  it.effect("a failed call falls back to rules", () =>
    Effect.gen(function* () {
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        classify: () => Effect.fail("boom"),
      });
      expect(result.source).toBe("rules");
      expect(result.slot).toBe("standard");
    }),
  );
});

describe("buildClaudeAutoClassifierPrompt", () => {
  it("fences and truncates the untrusted text", () => {
    const { prompt } = buildClaudeAutoClassifierPrompt({
      text: "y".repeat(3_000),
      slots: ["light", "heavy"],
    });
    expect(prompt).toContain("Available tiers: light, heavy.");
    expect(prompt).not.toContain("- standard:");
    expect(prompt).toContain(`<request>\n${"y".repeat(2_000)}\n</request>`);
  });
});

describe("classifyClaudeAutoDecision judge selection", () => {
  const richPool: ClaudeAutoPool = {
    basic: { model: "claude-haiku-5-5", effort: "low", maxEffort: "low" },
    ...pool,
    heavy: { model: "claude-opus-5-5", effort: "high", maxEffort: "xhigh" },
  };
  const slotAnswer = (slot: ClaudeAutoClassifierAnswer["slot"]) =>
    Effect.succeed<ClaudeAutoClassifierAnswer>({ slot, effort: "low" });

  it.effect("runs the classifier on the chosen slot's model, not always Light", () =>
    Effect.gen(function* () {
      const mock = counting(slotAnswer("heavy"));
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool: richPool,
        text: "hello",
        judge: { kind: "model", slot: "standard" },
        classify: mock.classify,
      });
      expect(mock.calls).toEqual([
        {
          text: "hello",
          slots: ["basic", "light", "standard", "heavy"],
          model: "claude-sonnet-5",
        },
      ]);
      expect(result).toMatchObject({ slot: "heavy", source: "classifier", judge: "model" });
    }),
  );

  it.effect("defaults to the Light slot and can pick Basic when it is in the pool", () =>
    Effect.gen(function* () {
      const mock = counting(slotAnswer("basic"));
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool: richPool,
        text: "hello",
        classify: mock.classify,
      });
      expect(mock.calls).toMatchObject([{ model: "claude-haiku-4-5" }]);
      expect(result).toMatchObject({ slot: "basic", model: "claude-haiku-5-5", effort: "low" });
    }),
  );

  it.effect("never answers Basic when it is unset, and skips a judge slot that is not set", () =>
    Effect.gen(function* () {
      const picked = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        classify: () => slotAnswer("basic"),
      });
      expect(picked).toEqual({ ...uncertain, classifierLatencyMs: 0, judge: "model" });
      const mock = counting(slotAnswer("light"));
      const skipped = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        judge: { kind: "model", slot: "basic" },
        classify: mock.classify,
      });
      expect(mock.calls).toHaveLength(0);
      expect(skipped).toEqual(uncertain);
    }),
  );

  it.effect("rules only: a disabled classifier calls neither judge", () =>
    Effect.gen(function* () {
      const model = counting(slotAnswer("light"));
      const resolver = counting(Effect.succeed({ slot: "light" }) as never);
      for (const judge of [{ kind: "model" as const }, { kind: "resolver" as const }]) {
        const result = yield* classifyClaudeAutoDecision({
          enabled: false,
          decision: uncertain,
          pool: richPool,
          text: "hello",
          judge,
          classify: model.classify,
          resolve: resolver.classify as never,
        });
        expect(result).toEqual(uncertain);
      }
      expect(model.calls).toHaveLength(0);
      expect(resolver.calls).toHaveLength(0);
    }),
  );

  it.effect("a decision resolver picks the slot and keeps the rules effort when it agrees", () =>
    Effect.gen(function* () {
      const calls: unknown[] = [];
      const model = counting(slotAnswer("light"));
      const resolve = (request: unknown) => {
        calls.push(request);
        return Effect.succeed({ slot: "standard" as const });
      };
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: { ...uncertain, effort: "high" },
        pool: richPool,
        text: "hello",
        judge: { kind: "resolver" },
        classify: model.classify,
        resolve,
      });
      expect(model.calls).toHaveLength(0);
      expect(calls).toEqual([{ text: "hello", slots: ["basic", "light", "standard", "heavy"] }]);
      expect(result).toMatchObject({
        slot: "standard",
        effort: "high",
        source: "classifier",
        judge: "resolver",
      });
    }),
  );

  it.effect("a resolver choosing another slot starts at that slot's effort", () =>
    Effect.gen(function* () {
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool: richPool,
        text: "hello",
        judge: { kind: "resolver" },
        resolve: () => Effect.succeed({ slot: "heavy" as const }),
      });
      expect(result).toMatchObject({ slot: "heavy", model: "claude-opus-5-5", effort: "high" });
    }),
  );

  it.effect("a resolver that fails, answers outside the pool or times out keeps the rules", () =>
    Effect.gen(function* () {
      const failed = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        judge: { kind: "resolver" },
        resolve: () => Effect.fail("down"),
      });
      expect(failed).toEqual({ ...uncertain, classifierLatencyMs: 0, judge: "resolver" });
      const outside = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        judge: { kind: "resolver" },
        resolve: () => Effect.succeed({ slot: "heavy" as const }),
      });
      expect(outside).toEqual({ ...uncertain, classifierLatencyMs: 0, judge: "resolver" });
      const fiber = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        judge: { kind: "resolver" },
        resolve: () => Effect.never,
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("4 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({
        ...uncertain,
        classifierLatencyMs: 4_000,
        judge: "resolver",
      });
    }),
  );

  it.effect("without a resolve callback a resolver judge does nothing", () =>
    Effect.gen(function* () {
      const model = counting(slotAnswer("light"));
      const result = yield* classifyClaudeAutoDecision({
        enabled: true,
        decision: uncertain,
        pool,
        text: "hello",
        judge: { kind: "resolver" },
        classify: model.classify,
      });
      expect(model.calls).toHaveLength(0);
      expect(result).toEqual(uncertain);
    }),
  );
});

describe("resolveClaudeAutoSlotWithDecision", () => {
  const request = { text: "run the tests", slots: ["basic", "light", "standard"] } as const;
  const decided = (result: Partial<DecisionResult> & Pick<DecisionResult, "status">) =>
    Effect.succeed({ result: { decisionId: "d-1", resolvedBy: {}, ...result } as DecisionResult });

  it("offers one single_choice option per available slot", () => {
    const { question, spec } = buildClaudeAutoResolverQuestion(request);
    expect(question).toBe("Which model tier should handle this coding-agent turn?");
    expect(spec.type).toBe("single_choice");
    expect(spec.options.map((option) => option.id)).toEqual(["basic", "light", "standard"]);
    expect(spec.options.every((option) => option.criteria.length > 0)).toBe(true);
  });

  it.effect("sends the turn as context only, the default resolver, the 4 s deadline", () =>
    Effect.gen(function* () {
      const seen: DecisionRequestInput[] = [];
      const answer = yield* resolveClaudeAutoSlotWithDecision({
        request,
        resolverId: "",
        decide: (input) => {
          seen.push(input);
          return decided({
            status: "resolved",
            value: { type: "single_choice", optionId: "basic" },
          });
        },
      });
      expect(answer).toEqual({ slot: "basic" });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        context: "run the tests",
        resolverId: "auto",
        timeoutMs: 4_000,
        onTimeout: "fail",
      });
      expect(seen[0]!.question).not.toContain("run the tests");
    }),
  );

  it.effect("names the configured resolver", () =>
    Effect.gen(function* () {
      const seen: DecisionRequestInput[] = [];
      yield* resolveClaudeAutoSlotWithDecision({
        request,
        resolverId: "resolver-7",
        decide: (input) => {
          seen.push(input);
          return decided({
            status: "resolved",
            value: { type: "single_choice", optionId: "light" },
          });
        },
      });
      expect(seen[0]!.resolverId).toBe("resolver-7");
    }),
  );

  it.effect("refuses anything but a resolved choice among the offered slots", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<Parameters<typeof decided>[0]> = [
        { status: "failed" as const },
        { status: "pending" as const },
        {
          status: "provisional" as const,
          value: { type: "single_choice" as const, optionId: "light" },
        },
        {
          status: "resolved" as const,
          value: { type: "single_choice" as const, optionId: "heavy" },
        },
        {
          status: "resolved" as const,
          value: { type: "single_choice" as const, other: "use opus" },
        },
        { status: "resolved" as const, value: { type: "boolean" as const, value: true } },
      ];
      for (const result of cases) {
        const refusal = yield* resolveClaudeAutoSlotWithDecision({
          request,
          decide: () => decided(result),
        }).pipe(Effect.flip);
        expect(refusal._tag).toBe("ClaudeAutoResolverRefused");
      }
    }),
  );
});
