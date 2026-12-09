import {
  DecisionValue,
  type DecisionErrorCode,
  type DecisionSpec,
  type DecisionStructuredSchema,
} from "@synara/contracts";
import { Option, Schema } from "effect";

// Resolver answers are untrusted. Everything here checks a raw answer against
// its spec and returns either a decoded `DecisionValue` or an error code; it
// never throws and never trusts a field it did not check.

export type DecisionOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: DecisionErrorCode };

export const decisionOk = <T>(value: T): DecisionOutcome<T> => ({ ok: true, value });
export const decisionFail = <T = never>(code: DecisionErrorCode): DecisionOutcome<T> => ({
  ok: false,
  code,
});

const invalid = decisionFail("invalid_answer");

const decodeValue = Schema.decodeUnknownOption(DecisionValue);

const decoded = (value: unknown): DecisionOutcome<DecisionValue> =>
  Option.match(decodeValue(value), {
    onNone: () => invalid,
    onSome: decisionOk,
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Splits `total` into integers proportional to `weights` (Hamilton's largest
 * remainder method). Ties in the remainder go to the earlier entry, so three
 * equal weights give 34/33/33. All-zero weights give all zeros.
 */
export const largestRemainder = (weights: ReadonlyArray<number>, total = 100): number[] => {
  const sum = weights.reduce((acc, weight) => acc + weight, 0);
  if (sum <= 0) return weights.map(() => 0);
  const exact = weights.map((weight) => (weight / sum) * total);
  const result = exact.map(Math.floor);
  let left = total - result.reduce((acc, value) => acc + value, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .toSorted((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of byRemainder) {
    if (left <= 0) break;
    result[index] = (result[index] ?? 0) + 1;
    left -= 1;
  }
  return result;
};

/** Nearest `min + k*step` inside `[min, max]`, without float noise. */
export const snapToStep = (value: number, min: number, max: number, step: number): number => {
  const lastStep = Math.floor((max - min) / step + 1e-9);
  const k = Math.min(Math.max(Math.round((value - min) / step), 0), lastStep);
  return Number.parseFloat((min + k * step).toPrecision(12));
};

const INVALID = Symbol("invalid");

/**
 * Checks `value` against the restricted structured schema and returns it with
 * `null` removed from optional properties (the strict response schema sends
 * `null` for an omitted optional field). Returns INVALID on any mismatch.
 */
const conformStructured = (schema: unknown, value: unknown): unknown => {
  if (!isRecord(schema)) return INVALID;
  if (Array.isArray(schema.enum)) {
    return schema.enum.some((item) => item === value) ? value : INVALID;
  }
  const inRange = (n: number, low: string, high: string) =>
    (!isFiniteNumber(schema[low]) || n >= schema[low]) &&
    (!isFiniteNumber(schema[high]) || n <= schema[high]);
  switch (schema.type) {
    case "string":
      return typeof value === "string" && inRange(value.length, "minLength", "maxLength")
        ? value
        : INVALID;
    case "number":
      return isFiniteNumber(value) && inRange(value, "minimum", "maximum") ? value : INVALID;
    case "integer":
      return Number.isInteger(value) && inRange(value as number, "minimum", "maximum")
        ? value
        : INVALID;
    case "boolean":
      return typeof value === "boolean" ? value : INVALID;
    case "array": {
      if (!Array.isArray(value) || !inRange(value.length, "minItems", "maxItems")) return INVALID;
      const items = value.map((item) => conformStructured(schema.items, item));
      return items.includes(INVALID) ? INVALID : items;
    }
    case "object": {
      if (!isRecord(value)) return INVALID;
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const required = new Set(isStringArray(schema.required) ? schema.required : []);
      const result: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value)) {
        if (!(key in properties)) {
          if (schema.additionalProperties === false) return INVALID;
          result[key] = child;
          continue;
        }
        if (child === null && !required.has(key)) continue;
        const conformed = conformStructured(properties[key], child);
        if (conformed === INVALID) return INVALID;
        result[key] = conformed;
      }
      return [...required].every((key) => key in result) ? result : INVALID;
    }
    default:
      return INVALID;
  }
};

export const matchesStructuredSchema = (schema: DecisionStructuredSchema, value: unknown) =>
  conformStructured(schema, value) !== INVALID;

/**
 * Turns a raw resolver answer — the `value` field shaped by
 * `valueJsonSchemaOf(spec)` — into a `DecisionValue` that matches `spec`.
 * A `weighted_split` summing to 95..105 is renormalized to 100; a `number` is
 * snapped to the nearest step inside the range; a `ranking` must be an exact
 * permutation. Anything else that does not fit is `invalid_answer`.
 */
export const normalizeAnswer = (
  spec: DecisionSpec,
  raw: unknown,
): DecisionOutcome<DecisionValue> => {
  switch (spec.type) {
    case "single_choice": {
      if (typeof raw === "string") {
        return spec.options.some((option) => option.id === raw)
          ? decoded({ type: spec.type, optionId: raw })
          : invalid;
      }
      if (spec.allowOther && isRecord(raw) && typeof raw.other === "string") {
        return decoded({ type: spec.type, other: raw.other.trim() });
      }
      return invalid;
    }
    case "multi_choice": {
      if (!isStringArray(raw) || new Set(raw).size !== raw.length) return invalid;
      const ids = new Set(spec.options.map((option) => option.id));
      const min = spec.min ?? 0;
      const max = spec.max ?? spec.options.length;
      if (!raw.every((id) => ids.has(id)) || raw.length < min || raw.length > max) return invalid;
      return decoded({ type: spec.type, optionIds: raw });
    }
    case "boolean":
      return typeof raw === "boolean" ? decoded({ type: spec.type, value: raw }) : invalid;
    case "scale":
      return Number.isInteger(raw) && (raw as number) >= 1 && (raw as number) <= spec.levels
        ? decoded({ type: spec.type, level: raw })
        : invalid;
    case "percent":
      return isFiniteNumber(raw) && raw >= 0 && raw <= 100
        ? decoded({ type: spec.type, value: raw })
        : invalid;
    case "weighted_split": {
      if (!isRecord(raw)) return invalid;
      const ids = spec.options.map((option) => option.id);
      const keys = Object.keys(raw);
      if (keys.length !== ids.length || !ids.every((id) => id in raw)) return invalid;
      const weights = ids.map((id) => raw[id]);
      if (!weights.every((weight) => isFiniteNumber(weight) && weight >= 0)) return invalid;
      const sum = (weights as number[]).reduce((acc, weight) => acc + weight, 0);
      if (sum < 95 || sum > 105) return invalid;
      const split = largestRemainder(weights as number[]);
      return decoded({
        type: spec.type,
        weights: Object.fromEntries(ids.map((id, index) => [id, split[index]])),
      });
    }
    case "ranking": {
      if (!isStringArray(raw) || raw.length !== spec.options.length) return invalid;
      const ids = new Set(spec.options.map((option) => option.id));
      if (new Set(raw).size !== raw.length || !raw.every((id) => ids.has(id))) return invalid;
      return decoded({ type: spec.type, order: raw });
    }
    case "number":
      return isFiniteNumber(raw) && raw >= spec.min && raw <= spec.max
        ? decoded({ type: spec.type, value: snapToStep(raw, spec.min, spec.max, spec.step) })
        : invalid;
    case "structured": {
      const value = conformStructured(spec.jsonSchema, raw);
      return value === INVALID ? invalid : decoded({ type: spec.type, value });
    }
  }
};

export const DECISION_RATIONALE_MAX_CHARS = 1_000;

/**
 * Reads the `{ value, rationale }` envelope from `responseJsonSchemaOf(spec)`.
 * The rationale is resolver text: it is trimmed, capped and returned as data.
 */
export const normalizeResponse = (
  spec: DecisionSpec,
  raw: unknown,
): DecisionOutcome<{ readonly value: DecisionValue; readonly rationale?: string }> => {
  if (!isRecord(raw) || !("value" in raw)) return invalid;
  const value = normalizeAnswer(spec, raw.value);
  if (!value.ok) return value;
  const rationale =
    typeof raw.rationale === "string"
      ? raw.rationale.trim().slice(0, DECISION_RATIONALE_MAX_CHARS)
      : "";
  return decisionOk(rationale ? { value: value.value, rationale } : { value: value.value });
};
