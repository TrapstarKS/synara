import {
  DecisionResult,
  type DecisionId,
  type DecisionResolverId,
  type DecisionSpec,
} from "@synara/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { resolveByRule, type RuleWeights } from "./rule";

const resolverId = "rule-1" as DecisionResolverId;
const fixed = { kind: "rule", seedMode: "fixed", seed: "abc" } as const;
const options = (...ids: string[]) => ids.map((id) => ({ id, label: id.toUpperCase() }));
const isResult = Schema.is(DecisionResult);

const run = (spec: DecisionSpec, decisionId = "d-1", weights?: RuleWeights) =>
  resolveByRule({ decisionId: decisionId as DecisionId, resolverId, config: fixed, spec, weights });

describe("resolveByRule", () => {
  it("replays the same result for the same seed and records the seed", () => {
    const spec: DecisionSpec = { type: "ranking", options: options("a", "b", "c", "d") };
    const first = run(spec);
    expect(run(spec)).toEqual(first);
    expect(first.resolvedBy.model).toMatch(/^seed:[0-9a-f]{64}$/);
    expect(isResult(first)).toBe(true);
  });

  it("draws a fresh seed in random mode", () => {
    const spec: DecisionSpec = { type: "number", min: 0, max: 1_000, step: 1 };
    const random = { kind: "rule", seedMode: "random" } as const;
    const seeds = new Set(
      [1, 2, 3].map(
        () =>
          resolveByRule({ decisionId: "d" as DecisionId, resolverId, config: random, spec })
            .resolvedBy.model,
      ),
    );
    expect(seeds.size).toBe(3);
  });

  it("respects single_choice weights within 2% over 10,000 decisions", () => {
    const spec: DecisionSpec = { type: "single_choice", options: options("a", "b", "c") };
    const weights = { options: { a: 1, b: 3, c: 6 } };
    const counts: Record<string, number> = { a: 0, b: 0, c: 0 };
    for (let i = 0; i < 10_000; i += 1) {
      const result = run(spec, `d-${i}`, weights);
      if (result.value?.type === "single_choice") counts[result.value.optionId!]! += 1;
    }
    expect(Math.abs(counts.a! / 10_000 - 0.1)).toBeLessThan(0.02);
    expect(Math.abs(counts.b! / 10_000 - 0.3)).toBeLessThan(0.02);
    expect(Math.abs(counts.c! / 10_000 - 0.6)).toBeLessThan(0.02);
    expect(run(spec, "d-0", weights).probabilities).toEqual({ a: 0.1, b: 0.3, c: 0.6 });
  });

  it("respects boolean p within 2% over 10,000 decisions", () => {
    const spec: DecisionSpec = { type: "boolean", trueCriteria: "yes", falseCriteria: "no" };
    let trues = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const result = run(spec, `d-${i}`, { p: 0.25 });
      if (result.value?.type === "boolean" && result.value.value) trues += 1;
    }
    expect(Math.abs(trues / 10_000 - 0.25)).toBeLessThan(0.02);
  });

  it("produces valid values for every supported type", () => {
    const specs: DecisionSpec[] = [
      { type: "multi_choice", options: options("a", "b", "c", "d"), min: 2, max: 3 },
      { type: "weighted_split", options: options("a", "b", "c") },
      { type: "ranking", options: options("a", "b", "c") },
      { type: "number", min: 0.1, max: 0.5, step: 0.1 },
    ];
    for (let i = 0; i < 200; i += 1) {
      for (const spec of specs) {
        const result = run(spec, `d-${i}`, { options: { a: 0, b: 5 } });
        expect(isResult(result)).toBe(true);
        const value = result.value!;
        if (value.type === "multi_choice") {
          expect(value.optionIds.length).toBeGreaterThanOrEqual(2);
          expect(value.optionIds.length).toBeLessThanOrEqual(3);
        }
        if (value.type === "weighted_split") expect(value.weights.a).toBe(0);
        if (value.type === "ranking") {
          expect(value.order.toSorted()).toEqual(["a", "b", "c"]);
          expect(value.order.at(-1)).toBe("a");
        }
        if (value.type === "number") expect([0.1, 0.2, 0.3, 0.4, 0.5]).toContain(value.value);
      }
    }
  });

  it("refuses types without a rule", () => {
    const specs: DecisionSpec[] = [
      { type: "scale", levels: 5 },
      { type: "percent" },
      { type: "structured", jsonSchema: { type: "string" } },
    ];
    for (const spec of specs) {
      const result = run(spec);
      expect(result).toMatchObject({ status: "failed", error: { code: "unsupported_type" } });
      expect(isResult(result)).toBe(true);
    }
  });
});
