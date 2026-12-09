import { createHash, randomUUID } from "node:crypto";

import type {
  DecisionId,
  DecisionResolverConfig,
  DecisionResolverId,
  DecisionResult,
  DecisionSpec,
  DecisionValue,
} from "@synara/contracts";
import { snapToStep } from "@synara/shared/decisions/normalize";

// The free local resolver: weighted randomness from a deterministic PRNG.
// Seed = sha256(decisionId + resolver seed), recorded in `resolvedBy.model`
// as `seed:<hex>` so any result can be replayed and audited.

type RuleConfig = Extract<DecisionResolverConfig, { kind: "rule" }>;

export interface RuleWeights {
  /** Relative weight per option id; a missing option weighs 1. */
  readonly options?: Readonly<Record<string, number>>;
  /** Probability of `true` for boolean decisions; defaults to 0.5. */
  readonly p?: number;
}

export interface RuleDecisionInput {
  readonly decisionId: DecisionId;
  readonly resolverId: DecisionResolverId;
  readonly config: RuleConfig;
  readonly spec: DecisionSpec;
  readonly weights?: RuleWeights | undefined;
}

/** sfc32 seeded from a hex digest; returns floats in [0, 1). */
export const seededRandom = (seedHex: string): (() => number) => {
  const words = [0, 8, 16, 24].map((at) => Number.parseInt(seedHex.slice(at, at + 8), 16) >>> 0);
  let [a = 0, b = 0, c = 0, d = 0] = words;
  const next = () => {
    const t = (((a + b) >>> 0) + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = ((c << 21) | (c >>> 11)) >>> 0;
    c = (c + t) >>> 0;
    return t / 4_294_967_296;
  };
  for (let i = 0; i < 15; i += 1) next();
  return next;
};

const cleanWeight = (value: number | undefined) =>
  value === undefined ? 1 : Number.isFinite(value) && value > 0 ? value : 0;

/** Index drawn by weight; all-zero weights fall back to uniform. */
const pickIndex = (weights: ReadonlyArray<number>, random: () => number): number => {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return Math.floor(random() * weights.length);
  let target = random() * total;
  for (const [index, weight] of weights.entries()) {
    target -= weight;
    if (target < 0) return index;
  }
  return weights.findLastIndex((weight) => weight > 0);
};

/** `count` distinct ids, each draw weighted among those left. */
const drawWithoutReplacement = (
  ids: ReadonlyArray<string>,
  weights: ReadonlyArray<number>,
  count: number,
  random: () => number,
): string[] => {
  const leftIds = [...ids];
  const leftWeights = [...weights];
  const drawn: string[] = [];
  while (drawn.length < count && leftIds.length > 0) {
    const index = pickIndex(leftWeights, random);
    drawn.push(...leftIds.splice(index, 1));
    leftWeights.splice(index, 1);
  }
  return drawn;
};

const probabilitiesOf = (ids: ReadonlyArray<string>, weights: ReadonlyArray<number>) => {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return Object.fromEntries(
    ids.map((id, index) => [id, total > 0 ? (weights[index] ?? 0) / total : 1 / ids.length]),
  );
};

export const resolveByRule = (input: RuleDecisionInput): DecisionResult => {
  const resolverSeed =
    input.config.seedMode === "fixed" && input.config.seed !== undefined
      ? input.config.seed
      : randomUUID();
  const seedHex = createHash("sha256").update(`${input.decisionId}${resolverSeed}`).digest("hex");
  const random = seededRandom(seedHex);
  const base = {
    decisionId: input.decisionId,
    resolvedBy: { kind: "rule" as const, resolverId: input.resolverId, model: `seed:${seedHex}` },
  };
  const resolved = (
    value: DecisionValue,
    probabilities?: Record<string, number>,
  ): DecisionResult => ({
    ...base,
    status: "resolved",
    value,
    ...(probabilities ? { probabilities } : {}),
  });

  const { spec } = input;
  switch (spec.type) {
    case "single_choice":
    case "multi_choice":
    case "weighted_split":
    case "ranking": {
      const ids = spec.options.map((option) => option.id);
      const weights = ids.map((id) => cleanWeight(input.weights?.options?.[id]));
      if (spec.type === "single_choice") {
        return resolved(
          { type: "single_choice", optionId: ids[pickIndex(weights, random)] },
          probabilitiesOf(ids, weights),
        );
      }
      if (spec.type === "multi_choice") {
        const low = spec.min ?? 1;
        const high = spec.max ?? ids.length;
        const count = low + Math.floor(random() * (high - low + 1));
        return resolved({
          type: "multi_choice",
          optionIds: drawWithoutReplacement(ids, weights, count, random),
        });
      }
      if (spec.type === "ranking") {
        return resolved({
          type: "ranking",
          order: drawWithoutReplacement(ids, weights, ids.length, random),
        });
      }
      // weighted_split: 100 weighted draws, so the split averages to the weights.
      const counts = ids.map(() => 0);
      for (let unit = 0; unit < 100; unit += 1) {
        const index = pickIndex(weights, random);
        counts[index] = (counts[index] ?? 0) + 1;
      }
      return resolved(
        {
          type: "weighted_split",
          weights: Object.fromEntries(ids.map((id, index) => [id, counts[index] ?? 0])),
        },
        probabilitiesOf(ids, weights),
      );
    }
    case "boolean": {
      const p = input.weights?.p;
      const pTrue = p !== undefined && Number.isFinite(p) ? Math.min(Math.max(p, 0), 1) : 0.5;
      return resolved(
        { type: "boolean", value: random() < pTrue },
        { true: pTrue, false: 1 - pTrue },
      );
    }
    case "number": {
      const steps = Math.floor((spec.max - spec.min) / spec.step + 1e-9);
      const k = Math.floor(random() * (steps + 1));
      return resolved({
        type: "number",
        value: snapToStep(spec.min + k * spec.step, spec.min, spec.max, spec.step),
      });
    }
    default:
      // scale, percent, structured: no rule defines them.
      return { ...base, status: "failed", error: { code: "unsupported_type" } };
  }
};
