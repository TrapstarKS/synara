import {
  CLAUDE_AUTO_EFFORT_OPTIONS,
  type ClaudeAutoEffort,
  type ModelAutoRoutingRuleId,
  type ModelAutoRoutingSlot,
} from "@synara/contracts";
import { Data } from "effect";
import { getModelCapabilities, hasEffortLevel } from "./model";

// Pure rules router for the Claude "Auto" model (MOD-11, D-164/D-166/D-167).
// Deterministic and free of I/O. The prompt text is untrusted: it only picks
// among the slots of the validated pool and never widens it.

export const CLAUDE_AUTO_SLOTS = [
  "light",
  "standard",
  "heavy",
] as const satisfies readonly ModelAutoRoutingSlot[];

export interface ClaudeAutoPoolSlot {
  readonly model: string;
  readonly effort: ClaudeAutoEffort;
  readonly maxEffort: ClaudeAutoEffort;
}

/** Slots that passed the availability filters (MOD-12). Absent = unavailable. */
export type ClaudeAutoPool = Partial<Record<ModelAutoRoutingSlot, ClaudeAutoPoolSlot>>;

export interface ClaudeAutoPreviousDecision {
  readonly slot: ModelAutoRoutingSlot;
  readonly model: string;
  readonly planMode: boolean;
}

export interface ClaudeAutoRouteInput {
  readonly text: string;
  readonly attachmentCount?: number | undefined;
  readonly planMode: boolean;
  /** A goal or ultracode was requested for this turn. */
  readonly deepWork?: boolean | undefined;
  /** Decision of the previous turn of the same task; absent on the first turn. */
  readonly previous?: ClaudeAutoPreviousDecision | undefined;
  readonly consecutiveFailures?: number | undefined;
  /** Prompt cache is cold or the context was just compacted. */
  readonly cacheCold?: boolean | undefined;
  readonly contextTokens?: number | undefined;
  readonly pool: ClaudeAutoPool;
  readonly usage: { readonly remainingPercent?: number | undefined; readonly fresh: boolean };
  readonly reservePercent: number;
}

export interface ClaudeAutoRouteDecision {
  readonly slot: ModelAutoRoutingSlot;
  readonly model: string;
  readonly effort: ClaudeAutoEffort;
  readonly reasons: readonly ModelAutoRoutingRuleId[];
  readonly confidence: number;
  readonly source: "rules" | "sticky";
}

export class AutoPoolEmpty extends Data.TaggedError("AutoPoolEmpty")<{}> {
  override get message() {
    return "Auto has no available model: enable at least one Auto slot model on this account.";
  }
}

/** Confidence band where the optional classifier (MOD-14) may break the tie. */
export const CLAUDE_AUTO_UNCERTAIN_CONFIDENCE = { min: 0.4, max: 0.6 } as const;

export function isClaudeAutoRouteUncertain(confidence: number): boolean {
  return (
    confidence >= CLAUDE_AUTO_UNCERTAIN_CONFIDENCE.min &&
    confidence <= CLAUDE_AUTO_UNCERTAIN_CONFIDENCE.max
  );
}

const HEAVY_TEXT_CHARS = 4_000;
const LIGHT_TEXT_CHARS = 200;
const HEAVY_FILE_COUNT = 3;
const CONTEXT_CEILING_SHARE = 0.7;
const FAILURE_ESCALATION = 2;

// Matched against lowercased, diacritic-free text (pt and en).
const HEAVY_KEYWORDS = [
  /\b(?:architect\w*|arquitet\w*)/,
  /\b(?:debug\w*|depur\w*)/,
  /\b(?:race|deadlock|condicao de corrida)\b/,
  /\bmigra\w*/,
  /\b(?:security|seguranc\w*|vulnerab\w*)/,
  /\b(?:refactor\w*|refator\w*)/,
];
const LIGHT_KEYWORDS = [
  /\b(?:renam\w*|renomea\w*)/,
  /\b(?:typos?|erro de digitacao)\b/,
  /\b(?:format\w*)/,
  /\b(?:translat\w*|tradu\w*)/,
  /\b(?:summar\w*|resum\w*)/,
  /\b(?:list|listing|listar?|liste)\b/,
];
const EXPLICIT_MODEL =
  /\b(?:use|using|usar|usa|uses|with|switch to|troca(?:r)? para|mude para|muda para)\s+(?:o |a |the )?(?:claude[\s-]+)?(opus|sonnet|haiku|fable)\b/;
const FILE_PATH =
  /(?:[\w.@~-]+\/)+[\w.@-]+|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|py|rs|go|swift|kt|java|rb|css|html|ya?ml|toml|sql|sh)\b/g;

interface TextFeatures {
  readonly length: number;
  readonly codeBlocks: number;
  readonly files: number;
  readonly heavyHits: number;
  readonly lightHits: number;
  readonly explicitFamily: string | undefined;
}

function textFeatures(text: string): TextFeatures {
  const normalized = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const withoutUrls = normalized.replace(/\b[a-z]+:\/\/\S+/g, " ");
  return {
    length: text.length,
    codeBlocks: Math.floor((text.match(/```/g)?.length ?? 0) / 2),
    files: new Set(withoutUrls.match(FILE_PATH) ?? []).size,
    heavyHits: HEAVY_KEYWORDS.filter((re) => re.test(normalized)).length,
    lightHits: LIGHT_KEYWORDS.filter((re) => re.test(normalized)).length,
    explicitFamily: EXPLICIT_MODEL.exec(normalized)?.[1],
  };
}

const slotIndex = (slot: ModelAutoRoutingSlot) => CLAUDE_AUTO_SLOTS.indexOf(slot);

/** Nearest available slot; on a tie the heavier one wins. */
function nearestAvailable(
  pool: ClaudeAutoPool,
  wanted: ModelAutoRoutingSlot,
): ModelAutoRoutingSlot {
  const target = slotIndex(wanted);
  let best: ModelAutoRoutingSlot | undefined;
  for (const slot of CLAUDE_AUTO_SLOTS) {
    if (!pool[slot]) continue;
    const distance = Math.abs(slotIndex(slot) - target);
    if (best === undefined || distance <= Math.abs(slotIndex(best) - target)) best = slot;
  }
  // Callers check the pool is non-empty first.
  return best!;
}

function stepSlot(slot: ModelAutoRoutingSlot, by: number): ModelAutoRoutingSlot {
  const index = Math.min(Math.max(slotIndex(slot) + by, 0), CLAUDE_AUTO_SLOTS.length - 1);
  return CLAUDE_AUTO_SLOTS[index]!;
}

const effortIndex = (effort: ClaudeAutoEffort) => CLAUDE_AUTO_EFFORT_OPTIONS.indexOf(effort);

function contextCeiling(model: string): number | undefined {
  return getModelCapabilities("claudeAgent", model).contextWindowTokens;
}

/** R9: effort inside [slot.effort, slot.maxEffort], limited to what the model supports. */
function resolveEffort(
  config: ClaudeAutoPoolSlot,
  raise: boolean,
  planMode: boolean,
): { effort: ClaudeAutoEffort; raised: boolean } {
  const floor = effortIndex(config.effort);
  const ceiling = Math.max(floor, effortIndex(config.maxEffort));
  let wanted = floor + (raise ? 1 : 0);
  if (planMode) wanted = Math.max(wanted, effortIndex("high"));
  wanted = Math.min(wanted, ceiling);
  const caps = getModelCapabilities("claudeAgent", config.model);
  if (caps.reasoningEffortLevels.length > 0) {
    let supported = wanted;
    while (supported >= 0 && !hasEffortLevel(caps, CLAUDE_AUTO_EFFORT_OPTIONS[supported]!)) {
      supported -= 1;
    }
    if (supported >= 0) wanted = supported;
  }
  return { effort: CLAUDE_AUTO_EFFORT_OPTIONS[wanted]!, raised: wanted > floor };
}

/**
 * Routes one Claude Auto turn. Throws `AutoPoolEmpty` when no slot is available;
 * otherwise always returns a model taken from `input.pool`.
 */
export function routeClaudeAutoTurn(input: ClaudeAutoRouteInput): ClaudeAutoRouteDecision {
  const { pool } = input;
  if (!CLAUDE_AUTO_SLOTS.some((slot) => pool[slot])) throw new AutoPoolEmpty();

  const features = textFeatures(input.text);
  const failures = input.consecutiveFailures ?? 0;
  const reasons: ModelAutoRoutingRuleId[] = [];
  let slot: ModelAutoRoutingSlot;
  let confidence = 1;
  let source: ClaudeAutoRouteDecision["source"] = "rules";
  let explicit = false;

  const explicitSlot = features.explicitFamily
    ? CLAUDE_AUTO_SLOTS.find((s) => pool[s]?.model.toLowerCase().includes(features.explicitFamily!))
    : undefined;
  const previous =
    input.previous && pool[input.previous.slot]?.model === input.previous.model
      ? input.previous
      : undefined;
  const reevaluate =
    !previous ||
    explicitSlot !== undefined ||
    previous.planMode !== input.planMode ||
    failures >= FAILURE_ESCALATION ||
    input.cacheCold === true;

  const heavySignals =
    features.heavyHits +
    (features.length > HEAVY_TEXT_CHARS ? 1 : 0) +
    (features.files >= HEAVY_FILE_COUNT ? 1 : 0) +
    (input.deepWork ? 1 : 0);

  if (explicitSlot) {
    slot = explicitSlot;
    explicit = true;
    reasons.push("R1");
  } else if (input.planMode) {
    slot = "heavy";
    reasons.push("R2");
  } else if (!reevaluate) {
    slot = previous!.slot;
    source = "sticky";
    reasons.push("R3");
  } else if (previous && failures >= FAILURE_ESCALATION) {
    slot = stepSlot(previous.slot, 1);
    reasons.push("R3");
  } else {
    const short =
      features.length <= LIGHT_TEXT_CHARS &&
      features.codeBlocks === 0 &&
      (input.attachmentCount ?? 0) === 0;
    const scores: Record<ModelAutoRoutingSlot, number> = {
      light: short ? 1 + features.lightHits : 0,
      standard: 1,
      heavy: heavySignals,
    };
    if (heavySignals > 0) {
      slot = "heavy";
      reasons.push("R4");
    } else if (short && features.lightHits > 0) {
      slot = "light";
      reasons.push("R5");
    } else {
      slot = "standard";
      reasons.push("R6");
    }
    // Share of the chosen slot against the strongest alternative: 0.5 is a tie.
    const chosen = scores[slot];
    const rival = Math.max(...CLAUDE_AUTO_SLOTS.filter((s) => s !== slot).map((s) => scores[s]));
    confidence = chosen / (chosen + rival);
  }

  // R7: fresh usage under the reserve steps down; under half of it goes light.
  const remaining = input.usage.fresh ? input.usage.remainingPercent : undefined;
  if (!explicit && remaining !== undefined) {
    const next =
      remaining < input.reservePercent / 2
        ? "light"
        : remaining < input.reservePercent
          ? stepSlot(slot, -1)
          : slot;
    if (next !== slot) {
      slot = next;
      source = "rules";
      reasons.push("R7");
    }
  }

  slot = nearestAvailable(pool, slot);

  // R8: context above 70% of the chosen model's ceiling moves to the largest window.
  if (input.contextTokens !== undefined) {
    const ceiling = contextCeiling(pool[slot]!.model);
    if (ceiling !== undefined && input.contextTokens > ceiling * CONTEXT_CEILING_SHARE) {
      let best = slot;
      let bestCeiling = ceiling;
      for (const candidate of CLAUDE_AUTO_SLOTS) {
        const candidateCeiling = pool[candidate]
          ? contextCeiling(pool[candidate].model)
          : undefined;
        if (candidateCeiling !== undefined && candidateCeiling > bestCeiling) {
          best = candidate;
          bestCeiling = candidateCeiling;
        }
      }
      if (best !== slot) {
        slot = best;
        source = "rules";
        reasons.push("R8");
      }
    }
  }

  const config = pool[slot]!;
  const raise = heavySignals >= 2 || failures >= FAILURE_ESCALATION;
  const { effort, raised } = resolveEffort(config, raise, input.planMode);
  if (raised) reasons.push("R9");

  return { slot, model: config.model, effort, reasons, confidence, source };
}
