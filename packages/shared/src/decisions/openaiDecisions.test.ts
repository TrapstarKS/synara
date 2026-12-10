import type { DecisionSpec } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  OPENAI_DECISIONS_MAX_SCORE_LEVELS,
  fromOpenAiDecisionAnswers,
  hasOpenAiDecisionRefusal,
  openAiDecisionQuestionsOf,
} from "./openaiDecisions";

const options = [
  { id: "a", label: "A", description: "first" },
  { id: "b", label: "B" },
];

const choice = (value: string, probabilities: Array<[string, number]>, name = "decision") => ({
  type: "choice",
  name,
  choice: value,
  confidence: 0.8,
  probabilities: probabilities.map(([v, probability]) => ({ value: v, probability })),
});

describe("openAiDecisionQuestionsOf", () => {
  it("asks a choice with the option ids as values and their text as descriptions", () => {
    const questions = openAiDecisionQuestionsOf({ type: "single_choice", options });
    expect(questions).toEqual({
      ok: true,
      value: [
        {
          type: "choice",
          name: "decision",
          instructions: expect.any(String),
          choices: [
            { value: "a", description: "A: first" },
            { value: "b", description: "B" },
          ],
        },
      ],
    });
  });

  it("asks a predicate per option for multi_choice and a score for scale and number", () => {
    const multi = openAiDecisionQuestionsOf({ type: "multi_choice", options });
    expect(multi.ok && multi.value.map(({ type, name }) => [type, name])).toEqual([
      ["predicate", "option:a"],
      ["predicate", "option:b"],
    ]);
    const scale = openAiDecisionQuestionsOf({ type: "scale", levels: 4 });
    expect(scale.ok && scale.value[0]).toMatchObject({ type: "score" });
    expect(scale.ok && scale.value[0]?.type === "score" && scale.value[0].levels).toHaveLength(4);
  });

  it("marks structured and a score over 10 levels unsupported", () => {
    const structured: DecisionSpec = {
      type: "structured",
      jsonSchema: { type: "object", properties: {}, additionalProperties: false },
    };
    expect(openAiDecisionQuestionsOf(structured)).toEqual({
      ok: false,
      code: "unsupported_type",
    });
    expect(openAiDecisionQuestionsOf({ type: "scale", levels: 10 }).ok).toBe(true);
    expect(OPENAI_DECISIONS_MAX_SCORE_LEVELS).toBe(10);
    expect(openAiDecisionQuestionsOf({ type: "scale", levels: 11 })).toEqual({
      ok: false,
      code: "unsupported_type",
    });
  });
});

describe("fromOpenAiDecisionAnswers", () => {
  const spec: DecisionSpec = { type: "single_choice", options };

  it("decodes the answer and keeps its probabilities and confidence", () => {
    expect(
      fromOpenAiDecisionAnswers(spec, [
        choice("b", [
          ["a", 0.25],
          ["b", 0.75],
        ]),
      ]),
    ).toEqual({
      ok: true,
      value: {
        value: { type: "single_choice", optionId: "b" },
        probabilities: { a: 0.25, b: 0.75 },
        confidence: 0.8,
      },
    });
  });

  it("requires one answer per question, in order, with the question's name and type", () => {
    const good = choice("a", [
      ["a", 0.6],
      ["b", 0.4],
    ]);
    for (const answers of [
      undefined,
      [],
      [good, good],
      [{ ...good, name: "x" }],
      [{ ...good, name: null }],
      [{ type: "predicate", name: "decision", probability: 0.5 }],
      [{ ...good, choice: "other" }],
      [{ ...good, probabilities: [] }],
      [{ ...good, probabilities: [{ value: "a", probability: -0.1 }] }],
      ["a"],
    ]) {
      expect(fromOpenAiDecisionAnswers(spec, answers)).toEqual({
        ok: false,
        code: "invalid_answer",
      });
    }
  });

  it("reports structured as unsupported rather than invalid", () => {
    expect(
      fromOpenAiDecisionAnswers(
        {
          type: "structured",
          jsonSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        [],
      ),
    ).toEqual({ ok: false, code: "unsupported_type" });
  });

  it("tells a refusal apart", () => {
    expect(hasOpenAiDecisionRefusal([{ type: "refusal", name: "decision" }])).toBe(true);
    expect(hasOpenAiDecisionRefusal([choice("a", [["a", 1]])])).toBe(false);
    expect(hasOpenAiDecisionRefusal(undefined)).toBe(false);
  });
});
