import { DecisionSpec } from "@synara/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { fromJevAnswers, jevQuestionsOf } from "./jevQuestions";
import { largestRemainder, normalizeAnswer, normalizeResponse, snapToStep } from "./normalize";

const spec = Schema.decodeUnknownSync(DecisionSpec);
const opts = (...ids: string[]) => ids.map((id) => ({ id, label: id.toUpperCase() }));

const single = spec({ type: "single_choice", options: opts("a", "b", "c"), allowOther: true });
const multi = spec({ type: "multi_choice", options: opts("a", "b", "c"), min: 1, max: 2 });
const bool = spec({ type: "boolean", trueCriteria: "yes", falseCriteria: "no" });
const scale = spec({ type: "scale", levels: 5 });
const percent = spec({ type: "percent" });
const split = spec({ type: "weighted_split", options: opts("a", "b", "c") });
const ranking = spec({ type: "ranking", options: opts("a", "b", "c") });
const number = spec({ type: "number", min: 0, max: 1, step: 0.1, unit: "x" });
const wideNumber = spec({ type: "number", min: 0, max: 100, step: 1 });
const structured = spec({
  type: "structured",
  jsonSchema: {
    type: "object",
    properties: {
      name: { type: "string", maxLength: 5 },
      count: { type: "integer", minimum: 0 },
      tags: { type: "array", items: { enum: ["x", "y"] } },
    },
    required: ["name"],
    additionalProperties: false,
  },
});

describe("largestRemainder", () => {
  it("splits three equal thirds into 34/33/33", () => {
    expect(largestRemainder([1 / 3, 1 / 3, 1 / 3])).toEqual([34, 33, 33]);
  });
  it("always sums to the total", () => {
    expect(largestRemainder([2, 1])).toEqual([67, 33]);
    expect(largestRemainder([0.6, 0.25, 0.15])).toEqual([60, 25, 15]);
    expect(largestRemainder([0, 0])).toEqual([0, 0]);
  });
});

describe("snapToStep", () => {
  it("snaps to the nearest in-range step without float noise", () => {
    expect(snapToStep(0.34, 0, 1, 0.1)).toBe(0.3);
    expect(snapToStep(0.96, 0, 1, 0.1)).toBe(1);
    expect(snapToStep(9.9, 0, 10, 3)).toBe(9);
  });
});

describe("normalizeAnswer", () => {
  it.each([
    ["single_choice id", single, "b", { type: "single_choice", optionId: "b" }],
    ["single_choice other", single, { other: " mine " }, { type: "single_choice", other: "mine" }],
    ["multi_choice", multi, ["c", "a"], { type: "multi_choice", optionIds: ["c", "a"] }],
    ["boolean", bool, false, { type: "boolean", value: false }],
    ["scale", scale, 5, { type: "scale", level: 5 }],
    ["percent", percent, 12.5, { type: "percent", value: 12.5 }],
    [
      "weighted_split exact",
      split,
      { a: 50, b: 30, c: 20 },
      { type: "weighted_split", weights: { a: 50, b: 30, c: 20 } },
    ],
    [
      "weighted_split renormalized",
      split,
      { a: 33, b: 33, c: 33 },
      { type: "weighted_split", weights: { a: 34, b: 33, c: 33 } },
    ],
    ["ranking", ranking, ["c", "a", "b"], { type: "ranking", order: ["c", "a", "b"] }],
    ["number snapped", number, 0.34, { type: "number", value: 0.3 }],
    [
      "structured with null optional dropped",
      structured,
      { name: "ok", count: null, tags: ["x"] },
      { type: "structured", value: { name: "ok", tags: ["x"] } },
    ],
  ])("accepts %s", (_, decisionSpec, raw, expected) => {
    expect(normalizeAnswer(decisionSpec, raw)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ["single_choice unknown id", single, "z"],
    [
      "single_choice other when not allowed",
      spec({ type: "single_choice", options: opts("a", "b") }),
      { other: "x" },
    ],
    ["multi_choice over max", multi, ["a", "b", "c"]],
    ["multi_choice under min", multi, []],
    ["multi_choice duplicate", multi, ["a", "a"]],
    ["boolean as string", bool, "true"],
    ["scale out of range", scale, 6],
    ["scale fraction", scale, 2.5],
    ["percent over 100", percent, 101],
    ["weighted_split sum 94", split, { a: 50, b: 30, c: 14 }],
    ["weighted_split sum 106", split, { a: 50, b: 30, c: 26 }],
    ["weighted_split missing option", split, { a: 50, b: 50 }],
    ["weighted_split extra key", split, { a: 50, b: 30, c: 20, d: 0 }],
    ["weighted_split negative", split, { a: 110, b: -10, c: 0 }],
    ["ranking with duplicate", ranking, ["a", "a", "b"]],
    ["ranking missing option", ranking, ["a", "b"]],
    ["ranking unknown option", ranking, ["a", "b", "z"]],
    ["number out of range", number, 1.2],
    ["number not finite", number, Number.NaN],
    ["structured too long string", structured, { name: "toolong" }],
    ["structured missing required", structured, { count: 1 }],
    ["structured extra property", structured, { name: "a", extra: 1 }],
    ["structured bad enum", structured, { name: "a", tags: ["z"] }],
    ["structured non-integer", structured, { name: "a", count: 1.5 }],
  ])("rejects %s", (_, decisionSpec, raw) => {
    expect(normalizeAnswer(decisionSpec, raw)).toEqual({ ok: false, code: "invalid_answer" });
  });
});

describe("normalizeResponse", () => {
  it("reads the envelope and caps the rationale", () => {
    expect(normalizeResponse(bool, { value: true, rationale: ` ${"r".repeat(1_200)} ` })).toEqual({
      ok: true,
      value: { value: { type: "boolean", value: true }, rationale: "r".repeat(1_000) },
    });
    expect(normalizeResponse(bool, { value: true, rationale: null })).toEqual({
      ok: true,
      value: { value: { type: "boolean", value: true } },
    });
    expect(normalizeResponse(bool, { rationale: "x" })).toEqual({
      ok: false,
      code: "invalid_answer",
    });
  });
});

describe("jevQuestionsOf", () => {
  it("maps each type onto choice, noul or score", () => {
    const types = (s: DecisionSpec) => {
      const result = jevQuestionsOf(s);
      return result.ok ? Object.values(result.value).map((q) => q.type) : result.code;
    };
    expect(types(single)).toEqual(["choice"]);
    expect(types(split)).toEqual(["choice"]);
    expect(types(ranking)).toEqual(["choice"]);
    expect(types(multi)).toEqual(["noul", "noul", "noul"]);
    expect(types(bool)).toEqual(["noul"]);
    expect(types(percent)).toEqual(["noul"]);
    expect(types(scale)).toEqual(["score"]);
    expect(types(number)).toEqual(["score"]);
    expect(types(wideNumber)).toBe("unsupported_type");
    expect(types(structured)).toBe("unsupported_type");
  });

  it("uses option criteria and number bands", () => {
    const withCriteria = spec({
      type: "single_choice",
      options: [
        { id: "a", label: "A", criteria: "Pick A when fast" },
        { id: "b", label: "B", description: "slow" },
      ],
    });
    expect(jevQuestionsOf(withCriteria)).toMatchObject({
      ok: true,
      value: { decision: { criteria: { a: "Pick A when fast", b: "B: slow" } } },
    });
    expect(jevQuestionsOf(number)).toMatchObject({
      ok: true,
      value: {
        decision: {
          criteria: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1].map((v) => `${v} x`),
        },
      },
    });
  });
});

describe("fromJevAnswers", () => {
  const choice = (probabilities: Record<string, number>, pick = "a") => ({
    decision: { type: "choice", choice: pick, probabilities, confidence: 0.8 },
  });

  it("reads single_choice with probabilities and confidence", () => {
    expect(fromJevAnswers(single, choice({ a: 0.2, b: 0.7, c: 0.1 }, "b"))).toEqual({
      ok: true,
      value: {
        value: { type: "single_choice", optionId: "b" },
        probabilities: { a: 0.2, b: 0.7, c: 0.1 },
        confidence: 0.8,
      },
    });
  });

  it("turns choice probabilities into a split summing to 100", () => {
    const result = fromJevAnswers(split, choice({ a: 1 / 3, b: 1 / 3, c: 1 / 3 }));
    expect(result.ok && result.value.value).toEqual({
      type: "weighted_split",
      weights: { a: 34, b: 33, c: 33 },
    });
  });

  it("ranks by probability with ties in original order", () => {
    const result = fromJevAnswers(ranking, choice({ a: 0.25, b: 0.25, c: 0.5 }));
    expect(result.ok && result.value.value).toEqual({ type: "ranking", order: ["c", "a", "b"] });
  });

  it("selects multi_choice options at 0.5 and honours min/max", () => {
    const noul = (a: number, b: number, c: number) => ({
      "option:a": { type: "noul", noul: a },
      "option:b": { type: "noul", noul: b },
      "option:c": { type: "noul", noul: c },
    });
    const pick = (answers: unknown) => {
      const result = fromJevAnswers(multi, answers);
      return result.ok && result.value.value;
    };
    expect(pick(noul(0.6, 0.1, 0.5))).toEqual({ type: "multi_choice", optionIds: ["a", "c"] });
    expect(pick(noul(0.9, 0.7, 0.8))).toEqual({ type: "multi_choice", optionIds: ["a", "c"] });
    expect(pick(noul(0.1, 0.3, 0.2))).toEqual({ type: "multi_choice", optionIds: ["b"] });
  });

  it("reads boolean and percent from noul", () => {
    const noul = (p: number) => ({ decision: { type: "noul", noul: p } });
    const value = (s: DecisionSpec, p: number) => {
      const result = fromJevAnswers(s, noul(p));
      return result.ok && result.value.value;
    };
    expect(value(bool, 0.5)).toEqual({ type: "boolean", value: true });
    expect(value(bool, 0.49)).toEqual({ type: "boolean", value: false });
    expect(value(percent, 0.426)).toEqual({ type: "percent", value: 43 });
  });

  it("reads scale and number from score probabilities", () => {
    const score = (probabilities: Record<string, number>, scoreValue = 0) => ({
      decision: { type: "score", score: scoreValue, probabilities, confidence: 0.6 },
    });
    const value = (s: DecisionSpec, answers: unknown) => {
      const result = fromJevAnswers(s, answers);
      return result.ok && result.value.value;
    };
    expect(value(scale, score({ "0": 0.1, "3": 0.9 }))).toEqual({ type: "scale", level: 4 });
    expect(value(number, score({ "2": 0.7, "3": 0.3 }))).toEqual({ type: "number", value: 0.2 });
    expect(value(scale, score({}, 1))).toEqual({ type: "scale", level: 2 });
  });

  it("rejects malformed or unsupported answers", () => {
    expect(fromJevAnswers(single, choice({ a: 1 }, "z"))).toEqual({
      ok: false,
      code: "invalid_answer",
    });
    expect(fromJevAnswers(split, choice({ a: 2 }))).toEqual({ ok: false, code: "invalid_answer" });
    expect(fromJevAnswers(bool, { decision: { type: "choice" } })).toEqual({
      ok: false,
      code: "invalid_answer",
    });
    expect(fromJevAnswers(bool, null)).toEqual({ ok: false, code: "invalid_answer" });
    expect(fromJevAnswers(structured, {})).toEqual({ ok: false, code: "unsupported_type" });
    expect(fromJevAnswers(wideNumber, {})).toEqual({ ok: false, code: "unsupported_type" });
  });
});
