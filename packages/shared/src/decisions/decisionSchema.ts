import {
  DECISION_CONTEXT_MAX_CHARS,
  type DecisionContext,
  type DecisionSpec,
} from "@synara/contracts";

import { DECISION_RATIONALE_MAX_CHARS } from "./normalize";

// JSON Schemas handed to schema-following resolvers (OpenAI strict
// `json_schema`, custom HTTP). They describe the shape only: the sum of a
// split, a ranking being a permutation, and the number step cannot be said in
// JSON Schema, so `normalizeAnswer` enforces them on the way back.

export type JsonSchema = { readonly [key: string]: unknown };

// Keywords OpenAI strict mode rejects; `normalizeAnswer` still enforces them.
const STRICT_UNSUPPORTED = new Set(["minLength", "maxLength"]);

const strictObject = (properties: Record<string, JsonSchema>, description?: string) => ({
  type: "object",
  ...(description ? { description } : {}),
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

/**
 * Rewrites a restricted structured schema into the strict-mode form: every
 * object lists all properties as required and closes additionalProperties;
 * an optional property becomes nullable, and `normalizeAnswer` drops the null.
 */
const strictStructured = (schema: unknown): JsonSchema => {
  const source = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!STRICT_UNSUPPORTED.has(key)) out[key] = value;
  }
  if (source.type === "array") out.items = strictStructured(source.items);
  if (source.type !== "object") return out;
  const required = new Set((source.required as string[] | undefined) ?? []);
  const properties: Record<string, JsonSchema> = {};
  for (const [key, child] of Object.entries((source.properties as object | undefined) ?? {})) {
    const strict = strictStructured(child);
    properties[key] = required.has(key) ? strict : { anyOf: [strict, { type: "null" }] };
  }
  return strictObject(properties, source.description as string | undefined);
};

/** JSON Schema of the `value` field for `spec`; `normalizeAnswer` reads it back. */
export const valueJsonSchemaOf = (spec: DecisionSpec): JsonSchema => {
  switch (spec.type) {
    case "single_choice": {
      const choice = { type: "string", enum: spec.options.map((option) => option.id) };
      if (!spec.allowOther) return choice;
      return {
        anyOf: [
          choice,
          strictObject({ other: { type: "string" } }, "An answer outside the listed options."),
        ],
      };
    }
    case "multi_choice":
      return {
        type: "array",
        description: "Distinct option ids.",
        items: { type: "string", enum: spec.options.map((option) => option.id) },
        minItems: spec.min ?? 0,
        maxItems: spec.max ?? spec.options.length,
      };
    case "boolean":
      return { type: "boolean" };
    case "scale":
      return {
        type: "integer",
        description: `Level from 1 (lowest) to ${spec.levels} (highest).`,
        minimum: 1,
        maximum: spec.levels,
      };
    case "percent":
      return { type: "number", minimum: 0, maximum: 100 };
    case "weighted_split":
      return strictObject(
        Object.fromEntries(
          spec.options.map((option) => [option.id, { type: "integer", minimum: 0, maximum: 100 }]),
        ),
        "Integer weight per option id; the weights sum to 100.",
      );
    case "ranking":
      return {
        type: "array",
        description: "Every option id exactly once, best first.",
        items: { type: "string", enum: spec.options.map((option) => option.id) },
        minItems: spec.options.length,
        maxItems: spec.options.length,
      };
    case "number":
      return {
        type: "number",
        description: `A value from ${spec.min} to ${spec.max} in steps of ${spec.step}${
          spec.unit ? ` (${spec.unit})` : ""
        }.`,
        minimum: spec.min,
        maximum: spec.max,
      };
    case "structured":
      return strictStructured(spec.jsonSchema);
  }
};

/**
 * Response schema for strict structured output: `{ value, rationale }`, every
 * field required (strict mode demands it), rationale nullable.
 */
export const responseJsonSchemaOf = (spec: DecisionSpec): JsonSchema =>
  strictObject({
    value: valueJsonSchemaOf(spec),
    rationale: {
      type: ["string", "null"],
      description: `Short reason, at most ${DECISION_RATIONALE_MAX_CHARS} characters.`,
    },
  });

/** Text of a decision context, cut to the 8,000 characters a resolver may receive. */
export const cutDecisionContext = (context: DecisionContext): string => {
  const text = typeof context === "string" ? context : JSON.stringify(context);
  if (text.length <= DECISION_CONTEXT_MAX_CHARS) return text;
  const cut = text.slice(0, DECISION_CONTEXT_MAX_CHARS);
  // Do not leave half of a surrogate pair at the end.
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
};
