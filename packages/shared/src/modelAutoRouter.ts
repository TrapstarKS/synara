import {
  CLAUDE_AUTO_EFFORT_OPTIONS,
  CLAUDE_AUTO_SLOT_IDS,
  type ClaudeAutoEffort,
  type ModelAutoRoutingRuleId,
  type ModelAutoRoutingSlot,
} from "@synara/contracts";
import { Data } from "effect";
import { getModelCapabilities, hasEffortLevel } from "./model";

// Pure rules router for the Claude "Auto" model (MOD-11, D-164/D-166/D-167).
// Deterministic and free of I/O. The prompt text is untrusted: it only picks
// among the slots of the validated pool and never widens it.

// Cheapest to most capable. Basic is optional: it only exists in a pool when the owner set it.
export const CLAUDE_AUTO_SLOTS = CLAUDE_AUTO_SLOT_IDS satisfies readonly ModelAutoRoutingSlot[];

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
  /** Effort of that turn; a sticky turn keeps it, since an effort change also drops the cache. */
  readonly effort?: ClaudeAutoEffort | undefined;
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
const BASIC_CONFIDENCE_FLOOR = CLAUDE_AUTO_UNCERTAIN_CONFIDENCE.max;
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
// Basic is for mechanical work only: searching, reading and listing, or running a check. Every
// signal here is deliberately narrow, and any intent to change something rules Basic out.
const BASIC_KEYWORDS = [
  // Run a check: "run the tests", "roda o typecheck", "execute lint".
  /\b(?:run|rod(?:ar|a|e)|execut(?:e|a\w*))\s+(?:(?:the|all|os|as|o|a|my|meus?)\s+)*(?:[\w-]+\s+){0,2}?(?:typecheck|type-check|lint\w*|tests?|testes?|test suite|build|checks?|fmt)\b/,
  // Search or locate: "find where X is defined", "grep for", "onde fica".
  /\b(?:find|search|grep|locate|look up|procur\w+|busca\w*|encontr\w+|onde (?:esta|fica|e definid\w+))\b/,
  /\bwhere (?:is|are|does|do)\b/,
  // Read or show: "show the contents of", "read file", "mostra o arquivo".
  /\b(?:read|show|print|cat|display|le|leia|mostr\w+|exib\w+)\s+(?:me\s+)?(?:(?:the|this|that|o|a|esse|essa|este|esta)\s+)?(?:contents?|conteudo|files?|arquivos?|config\w*|readme|log\w*)\b/,
  // List files: "list the files in src", "lista os arquivos".
  /\b(?:list|listar?|liste|ls)\s+(?:(?:all|the|every|os|as|todos|todas)\s+)*(?:[\w./-]+\s+){0,2}?(?:files?|arquivos?|dirs?|director\w+|pastas?|folders?)\b/,
  /\b(?:how many|quantos|quantas)\s+(?:[\w-]+\s+){0,2}?(?:files?|arquivos?|lines?|linhas?|tests?|testes?)\b/,
];
// Any wish to change, write or decide rules Basic out and leaves the request to Light or above.
const CHANGE_INTENT =
  /\b(?:fix\w*|corrig\w+|corrij\w+|consert\w+|troc\w+|implement\w*|add\w*|adicion\w+|creat\w+|cri(?:a|ar|e)\b|writ\w+|escrev\w+|chang\w+|mud(?:a|ar|e)\b|alter\w+|updat\w+|atualiz\w+|edit\w*|modif\w+|remov\w+|delet\w+|apag\w+|refactor\w*|refator\w*|renam\w*|renomea\w*|migra\w*|why|porque|por que|explain\w*|explic\w+|review\w*|revis\w+|plan\w*|design\w*|compar\w+|decid\w+|should|devo|better|melhor|optimi\w+|otimiz\w+|debug\w*|depur\w*|push|commit|deploy|install\w*|instal\w+)\b/;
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
  readonly basicHits: number;
  readonly changeIntent: boolean;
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
    basicHits: BASIC_KEYWORDS.filter((re) => re.test(normalized)).length,
    changeIntent: CHANGE_INTENT.test(normalized),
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

function stepSlot(
  slot: ModelAutoRoutingSlot,
  by: number,
  lowest: ModelAutoRoutingSlot = CLAUDE_AUTO_SLOTS[0],
): ModelAutoRoutingSlot {
  const index = Math.min(
    Math.max(slotIndex(slot) + by, slotIndex(lowest)),
    CLAUDE_AUTO_SLOTS.length - 1,
  );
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

/** The previous turn's effort while it still fits the slot's range and the model. */
function keptEffort(
  config: ClaudeAutoPoolSlot,
  previous: ClaudeAutoEffort | undefined,
): ClaudeAutoEffort | undefined {
  if (previous === undefined) return undefined;
  const floor = effortIndex(config.effort);
  const wanted = effortIndex(previous);
  if (wanted < floor || wanted > Math.max(floor, effortIndex(config.maxEffort))) return undefined;
  const caps = getModelCapabilities("claudeAgent", config.model);
  if (caps.reasoningEffortLevels.length > 0 && !hasEffortLevel(caps, previous)) return undefined;
  return previous;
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
    // Sticky: a follow-up keeps the model so the warm prompt cache is reused. A heavier request
    // does not escalate here (that would re-read the whole context on a pricier model); R11 marks
    // it so the owner can start a new thread for it instead.
    slot = previous!.slot;
    source = "sticky";
    reasons.push("R3");
    const freshHeavySignals = heavySignals - (input.deepWork ? 1 : 0);
    if (freshHeavySignals > 0 && slotIndex(slot) < slotIndex("heavy") && pool.heavy) {
      reasons.push("R11");
    }
  } else if (previous && failures >= FAILURE_ESCALATION) {
    slot = stepSlot(previous.slot, 1);
    reasons.push("R3");
  } else {
    const short =
      features.length <= LIGHT_TEXT_CHARS &&
      features.codeBlocks === 0 &&
      (input.attachmentCount ?? 0) === 0;
    // R10: Basic is considered only when the owner set it, the request is short, has no
    // change intent and carries a mechanical signal. Without a Basic slot nothing changes.
    const basicScore =
      pool.basic && short && !features.changeIntent && features.basicHits > 0
        ? 2 * features.basicHits
        : 0;
    const scores: Record<ModelAutoRoutingSlot, number> = {
      basic: basicScore,
      light: short ? 1 + features.lightHits : 0,
      standard: 1,
      heavy: heavySignals,
    };
    // Basic needs a clear lead over the best alternative: when unsure the router prefers Light.
    const basicLead =
      basicScore > 0 &&
      basicScore / (basicScore + Math.max(scores.light, scores.standard)) > BASIC_CONFIDENCE_FLOOR;
    if (heavySignals > 0) {
      slot = "heavy";
      reasons.push("R4");
    } else if (basicLead) {
      slot = "basic";
      reasons.push("R10");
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

  // R7: fresh usage under the reserve steps down one slot; under half of it, two (Heavy lands
  // on Light and Light on Basic).
  const remaining = input.usage.fresh ? input.usage.remainingPercent : undefined;
  if (!explicit && remaining !== undefined) {
    // Without a Basic slot the chain stops at Light, as it did before Basic existed.
    const lowest = pool.basic ? "basic" : "light";
    const next =
      remaining < input.reservePercent / 2
        ? stepSlot(slot, -2, lowest)
        : remaining < input.reservePercent
          ? stepSlot(slot, -1, lowest)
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
  const kept = source === "sticky" ? keptEffort(config, previous?.effort) : undefined;
  if (kept) return { slot, model: config.model, effort: kept, reasons, confidence, source };
  const raise = heavySignals >= 2 || failures >= FAILURE_ESCALATION;
  const { effort, raised } = resolveEffort(config, raise, input.planMode);
  if (raised) reasons.push("R9");

  return { slot, model: config.model, effort, reasons, confidence, source };
}
