import { describe, expect, it } from "@effect/vitest";
import type { ClaudeAutoPool, ClaudeAutoRouteDecision } from "@synara/shared/modelAutoRouter";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import {
  buildClaudeAutoClassifierPrompt,
  classifyClaudeAutoDecision,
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
      expect(result).toEqual({ ...uncertain, classifierLatencyMs: 4_000 });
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
      expect(result).toEqual({ ...uncertain, classifierLatencyMs: 0 });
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
    expect(prompt).toContain(`<request>\n${"y".repeat(2_000)}\n</request>`);
  });
});
