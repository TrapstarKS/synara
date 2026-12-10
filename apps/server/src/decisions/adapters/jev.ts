import type {
  DecisionErrorCode,
  DecisionResolverConfig,
  DecisionSpec,
  DecisionValue,
} from "@synara/contracts";
import { fromJevAnswers, jevQuestionsOf } from "@synara/shared/decisions/jevQuestions";

import {
  type DecisionFetch,
  ResponseTooLargeError,
  deadlineSignal,
  isRecord,
  nonNegativeInt,
  parseJsonOrUndefined,
  readCappedText,
  retryAfterMs,
  tokensCostNanoUsd,
} from "./http.ts";

/**
 * Jev decision resolver (TypeSafe's typed decision model, D-140/D-141).
 *
 * - TypeSafe direct: `POST {base}/systemone` (base `https://api.typesafe.ai/v1`).
 * - Experiential Labs (`via: "experiential"`): `POST {base}/systemone` on
 *   `https://api.experientiallabs.ai/v1`, the same body and answers, serving
 *   `jev-latest` and `clef` (https://docs.experientiallabs.ai/reference/create-system-one-decision).
 *   Its `usage.cost` is the US$ charged to the account. It is a gateway, so a
 *   `429` can also mean no credit (`insufficient_quota`), which the adapter
 *   reads from the short error code.
 * - OpenRouter Decisions: a `sk-or-` key (or `via: "openrouter"`) goes to
 *   `POST https://openrouter.ai/api/alpha/decisions` with generic attribution
 *   headers ("Synara"); nothing identifies the owner or the project.
 *
 * Body: `{ model, state, questions }`. `state` carries the question, the
 * context the agent passed, and its recommendation and reason, as given;
 * `questions` come from `jevQuestionsOf(spec)`. The answer is untrusted and is
 * read back by `fromJevAnswers`, which checks it against the spec.
 *
 * No automatic retry and a 4 s default timeout: the fallback chain (DEC-13)
 * decides what happens next. A refused key stays out for 30 minutes and three
 * consecutive outages keep the resolver out for 60 s (`JevCircuit`).
 */

export const JEV_TYPESAFE_BASE_URL = "https://api.typesafe.ai/v1";
export const JEV_EXPERIENTIAL_BASE_URL = "https://api.experientiallabs.ai/v1";
export const JEV_EXPERIENTIAL_DEFAULT_MODEL = "jev-latest";
export const CLEF_MODEL = "clef";
export const JEV_OPENROUTER_URL = "https://openrouter.ai/api/alpha/decisions";
export const JEV_OPENROUTER_DEFAULT_MODEL = "~typesafe/jev-latest";
export const JEV_DEFAULT_TIMEOUT_MS = 4_000;
/** US$ per million input tokens when the provider reports no cost (editable per call). */
export const JEV_DEFAULT_PRICE_PER_M_INPUT = 0.042;
/** Clef on Experiential Labs: US$ 0.24 per million input tokens, output free. */
export const CLEF_PRICE_PER_M_INPUT = 0.24;
export const JEV_MAX_RESPONSE_BYTES = 256 * 1024;
export const JEV_INVALID_KEY_COOLDOWN_MS = 30 * 60_000;
export const JEV_DOWN_COOLDOWN_MS = 60_000;
export const JEV_DOWN_STREAK = 3;

type JevConfig = Extract<DecisionResolverConfig, { kind: "jev" }>;

/** Why a Jev call did not produce a value. Never carries the response body. */
export type JevFailureReason =
  | "missing_key"
  | "invalid_key"
  | "no_credit"
  | "rate_limited"
  | "down"
  | "timeout"
  | "cooling_down"
  | "unsupported_type"
  | "invalid_answer";

export interface JevAnswer {
  readonly value: DecisionValue;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly confidence?: number;
  readonly model: string;
  readonly costNanoUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export type JevOutcome =
  | { readonly ok: true; readonly value: JevAnswer }
  | {
      readonly ok: false;
      readonly code: DecisionErrorCode;
      readonly reason: JevFailureReason;
      readonly retryAfterMs?: number;
    };

export interface ResolveWithJevInput {
  readonly config: JevConfig;
  /** From `ServerSecretStore` (`decision-resolver/<resolverId>`). Never logged. */
  readonly key: string | null;
  readonly question: string;
  /** Already cut and redacted by the caller. */
  readonly context?: string;
  readonly recommendation?: DecisionValue;
  readonly why?: string;
  readonly spec: DecisionSpec;
  readonly fetch?: DecisionFetch;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly pricePerMInput?: number;
  /** Base URL override for the TypeSafe or Experiential endpoint (tests, self-hosted Jev). */
  readonly typesafeBaseUrl?: string;
  readonly now?: () => number;
}

const fail = (code: DecisionErrorCode, reason: JevFailureReason, retryAfter?: number): JevOutcome =>
  retryAfter === undefined
    ? { ok: false, code, reason }
    : { ok: false, code, reason, retryAfterMs: retryAfter };

export const usesOpenRouter = (config: JevConfig, key: string): boolean =>
  config.via === "openrouter" || (config.via === "typesafe" && key.startsWith("sk-or-"));

/** The price used when a provider reports no cost: Clef is dearer than Jev. */
export const jevFallbackPricePerMInput = (config: JevConfig): number =>
  config.model === CLEF_MODEL ? CLEF_PRICE_PER_M_INPUT : JEV_DEFAULT_PRICE_PER_M_INPUT;

const CREDIT_WORDS = /credit|insufficient|balance|payment|billing|quota/i;
const NO_CREDIT_CODES = /insufficient_quota|promo_credits_now/;

const costOf = (usage: unknown, pricePerMInput: number) => {
  const record = isRecord(usage) ? usage : {};
  const inputTokens = nonNegativeInt(record.input_tokens);
  const outputTokens = nonNegativeInt(record.output_tokens);
  const reported = record.cost;
  const costNanoUsd =
    typeof reported === "number" && Number.isFinite(reported) && reported >= 0
      ? Math.ceil(reported * 1_000_000_000)
      : tokensCostNanoUsd(inputTokens, pricePerMInput);
  return { costNanoUsd, inputTokens, outputTokens };
};

export const resolveWithJev = async ({
  config,
  key,
  question,
  context,
  recommendation,
  why,
  spec,
  fetch = globalThis.fetch as DecisionFetch,
  timeoutMs = JEV_DEFAULT_TIMEOUT_MS,
  signal,
  pricePerMInput = jevFallbackPricePerMInput(config),
  typesafeBaseUrl,
  now = Date.now,
}: ResolveWithJevInput): Promise<JevOutcome> => {
  if (key === null || key.length === 0) return fail("resolver_down", "missing_key");
  const questions = jevQuestionsOf(spec);
  if (!questions.ok) return fail(questions.code, "unsupported_type");

  const openRouter = usesOpenRouter(config, key);
  const base =
    typesafeBaseUrl ??
    (config.via === "experiential" ? JEV_EXPERIENTIAL_BASE_URL : JEV_TYPESAFE_BASE_URL);
  const url = openRouter ? JEV_OPENROUTER_URL : `${base.replace(/\/+$/, "")}/systemone`;
  const model =
    openRouter && !config.model.includes("/") ? JEV_OPENROUTER_DEFAULT_MODEL : config.model;
  const body = JSON.stringify({
    model,
    state: {
      question,
      ...(context === undefined ? {} : { context }),
      ...(recommendation === undefined ? {} : { recommendation }),
      ...(why === undefined ? {} : { why }),
    },
    questions: questions.value,
  });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${key}`,
    ...(openRouter ? { "x-title": "Synara" } : {}),
  };
  const deadline = deadlineSignal(timeoutMs, signal);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: deadline,
    });
  } catch {
    return deadline.aborted ? fail("timeout", "timeout") : fail("resolver_down", "down");
  }

  if (!response.ok) {
    const status = response.status;
    let text = "";
    if (status === 400 || status === 402 || status === 403 || status === 429) {
      text = await readCappedText(response, 4_096).catch(() => "");
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    if (status === 402 || (status !== 429 && CREDIT_WORDS.test(text))) {
      return fail("resolver_down", "no_credit");
    }
    // A gateway answers an empty balance with 429 too; only its short code tells (Experiential).
    if (status === 429 && NO_CREDIT_CODES.test(text)) return fail("resolver_down", "no_credit");
    if (status === 401 || status === 403) return fail("resolver_down", "invalid_key");
    if (status === 429) return fail("rate_limited", "rate_limited", retryAfterMs(response, now()));
    return fail("resolver_down", "down");
  }

  let parsed: unknown;
  try {
    parsed = parseJsonOrUndefined(await readCappedText(response, JEV_MAX_RESPONSE_BYTES));
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return fail("invalid_answer", "invalid_answer");
    return deadline.aborted ? fail("timeout", "timeout") : fail("resolver_down", "down");
  }
  if (!isRecord(parsed) || !isRecord(parsed.answers))
    return fail("invalid_answer", "invalid_answer");
  const answer = fromJevAnswers(spec, parsed.answers);
  if (!answer.ok) {
    return fail(
      answer.code,
      answer.code === "unsupported_type" ? "unsupported_type" : "invalid_answer",
    );
  }
  const reportedModel =
    typeof parsed.model === "string" && parsed.model.trim()
      ? parsed.model.trim().slice(0, 128)
      : model;
  return {
    ok: true,
    value: {
      ...answer.value,
      model: reportedModel,
      ...costOf(parsed.usage, pricePerMInput),
    },
  };
};

/**
 * In-memory breaker per resolver: a refused key (or no credit) is skipped for
 * 30 minutes, and three consecutive outages for 60 s. A success clears both.
 */
export const makeJevCircuit = (now: () => number = Date.now) => {
  const blockedUntil = new Map<string, { at: number; reason: JevFailureReason }>();
  const downStreak = new Map<string, number>();
  return {
    /** The reason this resolver is skipped right now, or null. */
    check: (resolverId: string): JevFailureReason | null => {
      const block = blockedUntil.get(resolverId);
      if (!block) return null;
      if (block.at > now()) return block.reason;
      blockedUntil.delete(resolverId);
      return null;
    },
    record: (resolverId: string, outcome: JevOutcome) => {
      if (outcome.ok) {
        blockedUntil.delete(resolverId);
        downStreak.delete(resolverId);
        return;
      }
      if (outcome.reason === "invalid_key" || outcome.reason === "no_credit") {
        blockedUntil.set(resolverId, {
          at: now() + JEV_INVALID_KEY_COOLDOWN_MS,
          reason: outcome.reason,
        });
        return;
      }
      if (outcome.reason === "down" || outcome.reason === "timeout") {
        const streak = (downStreak.get(resolverId) ?? 0) + 1;
        if (streak >= JEV_DOWN_STREAK) {
          downStreak.delete(resolverId);
          blockedUntil.set(resolverId, { at: now() + JEV_DOWN_COOLDOWN_MS, reason: "down" });
        } else downStreak.set(resolverId, streak);
        return;
      }
      if (outcome.reason === "rate_limited" && outcome.retryAfterMs !== undefined) {
        // A provider cannot park the resolver for longer than a refused key (DEC-08 parallel).
        const wait = Math.min(outcome.retryAfterMs, JEV_INVALID_KEY_COOLDOWN_MS);
        blockedUntil.set(resolverId, { at: now() + wait, reason: "rate_limited" });
      }
    },
  };
};
export type JevCircuit = ReturnType<typeof makeJevCircuit>;
