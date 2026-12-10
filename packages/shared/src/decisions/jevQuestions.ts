import type { DecisionOption, DecisionSpec, DecisionValue } from "@synara/contracts";

import {
  type DecisionOutcome,
  decisionFail,
  decisionOk,
  largestRemainder,
  normalizeAnswer,
} from "./normalize";

// Maps a DecisionSpec onto Jev's typed questions (TypeSafe public API:
// `choice`, `score`, `noul`) and reads the answers back. The decision question
// and context travel in the request `state`; the questions here only carry the
// options. Jev answers are untrusted and pass through `normalizeAnswer`.

export type JevQuestion =
  | {
      readonly type: "choice";
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: string[] }
  | {
      readonly type: "noul";
      readonly instructions: string;
      readonly criteria?: { readonly true: string; readonly false: string };
    };

export type JevQuestions = Readonly<Record<string, JevQuestion>>;

/** Jev's `score` scale is capped; a `number` spec with more steps is unsupported. */
export const JEV_MAX_SCORE_LEVELS = 32;

const DECISION_KEY = "decision";
const optionKey = (id: string) => `option:${id}`;

const optionText = (option: DecisionOption) =>
  option.criteria ?? (option.description ? `${option.label}: ${option.description}` : option.label);

const numberGrid = (spec: Extract<DecisionSpec, { type: "number" }>): number[] | undefined => {
  const steps = Math.floor((spec.max - spec.min) / spec.step + 1e-9) + 1;
  if (steps > JEV_MAX_SCORE_LEVELS) return undefined;
  return Array.from({ length: steps }, (_, k) =>
    Number.parseFloat((spec.min + k * spec.step).toPrecision(12)),
  );
};

const choiceQuestion = (options: ReadonlyArray<DecisionOption>, instructions: string) => ({
  [DECISION_KEY]: {
    type: "choice" as const,
    instructions,
    criteria: Object.fromEntries(options.map((option) => [option.id, optionText(option)])),
  },
});

/** Jev questions for `spec`, or `unsupported_type` (`structured`, `number` over 32 steps). */
export const jevQuestionsOf = (spec: DecisionSpec): DecisionOutcome<JevQuestions> => {
  switch (spec.type) {
    case "single_choice":
      return decisionOk(
        choiceQuestion(spec.options, "Pick the option that best answers the question."),
      );
    case "weighted_split":
      return decisionOk(
        choiceQuestion(spec.options, "How likely is each option to be the best answer?"),
      );
    case "ranking":
      return decisionOk(choiceQuestion(spec.options, "Which option is the best answer?"));
    case "multi_choice":
      return decisionOk(
        Object.fromEntries(
          spec.options.map((option) => [
            optionKey(option.id),
            {
              type: "noul" as const,
              instructions: `Should this option be selected? ${optionText(option)}`,
            },
          ]),
        ),
      );
    case "boolean":
      return decisionOk({
        [DECISION_KEY]: {
          type: "noul",
          instructions: "Is the answer to the question true?",
          criteria: { true: spec.trueCriteria, false: spec.falseCriteria },
        },
      });
    case "percent":
      return decisionOk({
        [DECISION_KEY]: {
          type: "noul",
          instructions: "How likely is the answer to the question yes?",
        },
      });
    case "scale":
      return decisionOk({
        [DECISION_KEY]: {
          type: "score",
          instructions: `Rate the answer from level 1 (lowest) to level ${spec.levels} (highest).`,
          criteria: Array.from(
            { length: spec.levels },
            (_, index) => `Level ${index + 1} of ${spec.levels}`,
          ),
        },
      });
    case "number": {
      const grid = numberGrid(spec);
      if (!grid) return decisionFail("unsupported_type");
      const unit = spec.unit ? ` ${spec.unit}` : "";
      return decisionOk({
        [DECISION_KEY]: {
          type: "score",
          instructions: "Pick the value that best answers the question.",
          criteria: grid.map((value) => `${value}${unit}`),
        },
      });
    }
    case "structured":
      return decisionFail("unsupported_type");
  }
};

export interface JevDecision {
  readonly value: DecisionValue;
  /** Keyed by option id, "true"/"false", or level/value index as a string. */
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly confidence?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isProbability = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

const answerOf = (answers: unknown, key: string, type: JevQuestion["type"]) => {
  const answer = isRecord(answers) ? answers[key] : undefined;
  return isRecord(answer) && answer.type === type ? answer : undefined;
};

const confidenceOf = (answer: Record<string, unknown>) =>
  isProbability(answer.confidence) ? { confidence: answer.confidence } : {};

/** Probabilities for `keys`, missing ones as 0; undefined when any reported value is bad. */
const probabilitiesOf = (answer: Record<string, unknown>, keys: ReadonlyArray<string>) => {
  const reported = isRecord(answer.probabilities) ? answer.probabilities : {};
  const values = keys.map((key) => reported[key] ?? 0);
  return values.every(isProbability) ? values : undefined;
};

const withValue = (
  outcome: DecisionOutcome<DecisionValue>,
  extra: Omit<JevDecision, "value">,
): DecisionOutcome<JevDecision> =>
  outcome.ok ? decisionOk({ value: outcome.value, ...extra }) : outcome;

/**
 * Reads Jev's `answers` back into a DecisionValue for `spec`. `percent` is
 * `noul × 100` rounded; `weighted_split` is the choice probabilities as
 * integers summing to 100; `ranking` orders options by probability, ties by
 * the original order; `multi_choice` selects every option with `noul ≥ 0.5`,
 * then trims or fills by probability to honour `min`/`max`.
 */
export const fromJevAnswers = (
  spec: DecisionSpec,
  answers: unknown,
): DecisionOutcome<JevDecision> => {
  const invalid = decisionFail<JevDecision>("invalid_answer");
  switch (spec.type) {
    case "single_choice":
    case "weighted_split":
    case "ranking": {
      const answer = answerOf(answers, DECISION_KEY, "choice");
      const ids = spec.options.map((option) => option.id);
      const probs = answer && probabilitiesOf(answer, ids);
      if (!answer || !probs) return invalid;
      const extra = {
        probabilities: Object.fromEntries(ids.map((id, index) => [id, probs[index] ?? 0])),
        ...confidenceOf(answer),
      };
      if (spec.type === "single_choice")
        return withValue(normalizeAnswer(spec, answer.choice), extra);
      if (probs.every((p) => p === 0)) return invalid;
      if (spec.type === "weighted_split") {
        const split = largestRemainder(probs);
        return withValue(
          normalizeAnswer(spec, Object.fromEntries(ids.map((id, index) => [id, split[index]]))),
          extra,
        );
      }
      const order = ids
        .map((id, index) => ({ id, p: probs[index] ?? 0 }))
        .toSorted((a, b) => b.p - a.p)
        .map(({ id }) => id);
      return withValue(normalizeAnswer(spec, order), extra);
    }
    case "multi_choice": {
      const ranked: { id: string; p: number }[] = [];
      for (const option of spec.options) {
        const p = answerOf(answers, optionKey(option.id), "noul")?.noul;
        if (!isProbability(p)) return invalid;
        ranked.push({ id: option.id, p });
      }
      const min = spec.min ?? 0;
      const max = spec.max ?? spec.options.length;
      const count = Math.min(Math.max(ranked.filter(({ p }) => p >= 0.5).length, min), max);
      const chosen = new Set(
        ranked
          .toSorted((a, b) => b.p - a.p)
          .slice(0, count)
          .map(({ id }) => id),
      );
      return withValue(
        normalizeAnswer(
          spec,
          ranked.filter(({ id }) => chosen.has(id)).map(({ id }) => id),
        ),
        { probabilities: Object.fromEntries(ranked.map(({ id, p }) => [id, p])) },
      );
    }
    case "boolean":
    case "percent": {
      const p = answerOf(answers, DECISION_KEY, "noul")?.noul;
      // Experiential Labs documents a `noul` as "true"/"false" text. A verdict says nothing
      // about how likely it is, so only a `boolean` takes it; a `percent` never invents one.
      if (spec.type === "boolean" && (p === "true" || p === "false"))
        return withValue(normalizeAnswer(spec, p === "true"), {});
      if (!isProbability(p)) return invalid;
      const raw = spec.type === "boolean" ? p >= 0.5 : Math.round(p * 100);
      return withValue(normalizeAnswer(spec, raw), {
        probabilities: { true: p, false: Number.parseFloat((1 - p).toPrecision(12)) },
      });
    }
    case "scale":
    case "number": {
      const answer = answerOf(answers, DECISION_KEY, "score");
      const grid =
        spec.type === "scale"
          ? Array.from({ length: spec.levels }, (_, index) => index + 1)
          : numberGrid(spec);
      if (!grid) return decisionFail("unsupported_type");
      const keys = grid.map((_, index) => String(index));
      const probs = answer && probabilitiesOf(answer, keys);
      if (!answer || !probs) return invalid;
      // The most probable level; Jev's `score` is the fallback when no probabilities came back.
      let index = probs.indexOf(Math.max(...probs));
      if (probs.every((p) => p === 0)) {
        if (typeof answer.score !== "number" || !Number.isFinite(answer.score)) return invalid;
        index = Math.round(answer.score);
      }
      if (index < 0 || index >= grid.length) return invalid;
      const extra = {
        probabilities: Object.fromEntries(keys.map((key, i) => [key, probs[i] ?? 0])),
        ...confidenceOf(answer),
      };
      return withValue(normalizeAnswer(spec, grid[index]), extra);
    }
    case "structured":
      return decisionFail("unsupported_type");
  }
};
