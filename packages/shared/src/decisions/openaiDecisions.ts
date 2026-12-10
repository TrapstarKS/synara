import type { DecisionSpec } from "@synara/contracts";

import { type JevDecision, type JevQuestion, fromJevAnswers, jevQuestionsOf } from "./jevQuestions";
import { type DecisionOutcome, decisionFail, decisionOk } from "./normalize";

// Maps a DecisionSpec onto OpenAI's Decisions API (`POST /v1/decisions`: `predicate`,
// `choice` and `score` questions) and reads the answers back. The questions come from the
// Jev mapping, so both resolvers ask the same thing; the answers are rebuilt in Jev's shape
// and decoded by `fromJevAnswers`, so there is one strict decoder. Answers are untrusted.

/** `score` takes 2 to 10 ordered levels; a spec that needs more is unsupported. */
export const OPENAI_DECISIONS_MAX_SCORE_LEVELS = 10;

export type OpenAiDecisionQuestion =
  | { readonly type: "predicate"; readonly name: string; readonly instructions: string }
  | {
      readonly type: "choice";
      readonly name: string;
      readonly instructions: string;
      readonly choices: ReadonlyArray<{ readonly value: string; readonly description: string }>;
    }
  | {
      readonly type: "score";
      readonly name: string;
      readonly instructions: string;
      readonly levels: ReadonlyArray<{ readonly label: string }>;
    };

const questionOf = (name: string, question: JevQuestion): OpenAiDecisionQuestion | undefined => {
  switch (question.type) {
    case "choice":
      return {
        type: "choice",
        name,
        instructions: question.instructions,
        choices: Object.entries(question.criteria).map(([value, description]) => ({
          value,
          description,
        })),
      };
    case "score":
      return question.criteria.length > OPENAI_DECISIONS_MAX_SCORE_LEVELS
        ? undefined
        : {
            type: "score",
            name,
            instructions: question.instructions,
            levels: question.criteria.map((label) => ({ label })),
          };
    case "noul":
      // A predicate has no criteria field, so the yes and no meanings join the instructions.
      return {
        type: "predicate",
        name,
        instructions: question.criteria
          ? `${question.instructions} Yes means: ${question.criteria.true} No means: ${question.criteria.false}`
          : question.instructions,
      };
  }
};

/** Decisions questions for `spec`, or `unsupported_type` (`structured`, a score over 10 levels). */
export const openAiDecisionQuestionsOf = (
  spec: DecisionSpec,
): DecisionOutcome<ReadonlyArray<OpenAiDecisionQuestion>> => {
  const jev = jevQuestionsOf(spec);
  if (!jev.ok) return decisionFail(jev.code);
  const questions: OpenAiDecisionQuestion[] = [];
  for (const [name, question] of Object.entries(jev.value)) {
    const mapped = questionOf(name, question);
    if (!mapped) return decisionFail("unsupported_type");
    questions.push(mapped);
  }
  return decisionOk(questions);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isProbability = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/** `[{ value, probability }]` as `{ [value]: probability }`; undefined when empty or anything is off. */
const probabilityMap = (
  entries: unknown,
  keyOf: (entry: Record<string, unknown>) => string | undefined,
): Record<string, number> | undefined => {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const map: Record<string, number> = {};
  for (const entry of entries) {
    if (!isRecord(entry) || !isProbability(entry.probability)) return undefined;
    const key = keyOf(entry);
    if (key === undefined || key in map) return undefined;
    map[key] = entry.probability;
  }
  return map;
};

/** One Decisions answer as the Jev answer `fromJevAnswers` reads; undefined when malformed. */
const asJevAnswer = (
  question: OpenAiDecisionQuestion,
  answer: Record<string, unknown>,
): Record<string, unknown> | undefined => {
  if (answer.type !== question.type || answer.name !== question.name) return undefined;
  switch (question.type) {
    case "predicate":
      return { type: "noul", noul: answer.probability };
    case "choice": {
      const probabilities = probabilityMap(answer.probabilities, (entry) =>
        typeof entry.value === "string" ? entry.value : undefined,
      );
      return probabilities && typeof answer.choice === "string"
        ? { type: "choice", choice: answer.choice, probabilities, confidence: answer.confidence }
        : undefined;
    }
    case "score": {
      const probabilities = probabilityMap(answer.probabilities, (entry) =>
        Number.isInteger(entry.value) ? String(entry.value) : undefined,
      );
      return probabilities
        ? { type: "score", score: answer.score, probabilities, confidence: answer.confidence }
        : undefined;
    }
  }
};

/** Whether any answer is a refusal, so the caller can tell it apart from a bad answer. */
export const hasOpenAiDecisionRefusal = (answers: unknown): boolean =>
  Array.isArray(answers) && answers.some((a) => isRecord(a) && a.type === "refusal");

/**
 * Reads a Decisions `answers` array back into a DecisionValue for `spec`. The array must hold
 * exactly one answer per question, in order, with the question's name and type; anything else
 * is `invalid_answer`. A refusal is not an answer.
 */
export const fromOpenAiDecisionAnswers = (
  spec: DecisionSpec,
  answers: unknown,
): DecisionOutcome<JevDecision> => {
  const questions = openAiDecisionQuestionsOf(spec);
  if (!questions.ok) return decisionFail(questions.code);
  if (!Array.isArray(answers) || answers.length !== questions.value.length) {
    return decisionFail("invalid_answer");
  }
  const converted: Record<string, unknown> = {};
  for (const [index, question] of questions.value.entries()) {
    const answer = answers[index];
    const mapped = isRecord(answer) ? asJevAnswer(question, answer) : undefined;
    if (!mapped) return decisionFail("invalid_answer");
    converted[question.name] = mapped;
  }
  return fromJevAnswers(spec, converted);
};
