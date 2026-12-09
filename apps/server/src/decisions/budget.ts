import type { DecisionResolver, DecisionResolverConfig } from "@synara/contracts";
import { Effect, Schema } from "effect";

import { DecisionRepository } from "./Services/DecisionRepository.ts";

/** D-146 defaults. */
export const DECISION_RATE_LIMITS = { perThreadPerHour: 30, perProjectPerDay: 300 } as const;
export const DEFAULT_JEV_MONTHLY_CAP_USD = 5;

const NANO_PER_USD = 1_000_000_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A paid resolver call refused before it happens; DEC-13 maps `code` to the decision error. */
export class DecisionBudgetError extends Schema.TaggedErrorClass<DecisionBudgetError>()(
  "DecisionBudgetError",
  {
    code: Schema.Literals(["rate_limited", "budget_exceeded"]),
    message: Schema.String,
  },
) {}

/**
 * D-146: a paid `openai` (any non-zero price) and any `custom-http` (Synara cannot tell
 * whether it is free) must be registered with `monthlyCapUsd`.
 */
export const requiresMonthlyCap = (config: DecisionResolverConfig): boolean =>
  config.kind === "custom-http" ||
  (config.kind === "openai" && (config.pricePerMInput > 0 || config.pricePerMOutput > 0));

/** Cap in USD, or null when the resolver is uncapped. `jev` falls back to US$ 5/month. */
export const effectiveMonthlyCapUsd = (
  resolver: Pick<DecisionResolver, "config" | "monthlyCapUsd">,
): number | null =>
  resolver.monthlyCapUsd ?? (resolver.config.kind === "jev" ? DEFAULT_JEV_MONTHLY_CAP_USD : null);

const nanoUsd = (tokens: number, usdPerMillionTokens: number): number =>
  Math.ceil(tokens * usdPerMillionTokens * 1_000);

/** Real cost from reported usage. Only `openai` carries a price; others report 0 here. */
export const decisionCostNanoUsd = (
  config: DecisionResolverConfig,
  usage: { readonly inputTokens: number; readonly outputTokens: number },
): number =>
  config.kind === "openai"
    ? nanoUsd(usage.inputTokens, config.pricePerMInput) +
      nanoUsd(usage.outputTokens, config.pricePerMOutput)
    : 0;

/** Pre-call estimate: (question + context) characters / 4 as input tokens, times the price. */
export const estimateDecisionCostNanoUsd = (
  config: DecisionResolverConfig,
  question: string,
  context: string | undefined,
): number =>
  decisionCostNanoUsd(config, {
    inputTokens: Math.ceil((question.length + (context?.length ?? 0)) / 4),
    outputTokens: 0,
  });

const monthStartIso = (now: Date): string =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

/** Once per decision, before any resolver: 30/h per thread and 300/day per project. */
export const checkDecisionRate = (input: {
  readonly projectId: string;
  readonly callerThreadId: string | null;
  readonly now: Date;
}) =>
  Effect.gen(function* () {
    const repo = yield* DecisionRepository;
    const now = input.now.getTime();
    if (input.callerThreadId !== null) {
      const perThread = yield* repo.countRequests({
        projectId: input.projectId,
        callerThreadId: input.callerThreadId,
        since: new Date(now - HOUR_MS).toISOString(),
      });
      if (perThread >= DECISION_RATE_LIMITS.perThreadPerHour) {
        return yield* new DecisionBudgetError({
          code: "rate_limited",
          message: `Thread reached ${DECISION_RATE_LIMITS.perThreadPerHour} decisions per hour.`,
        });
      }
    }
    const perProject = yield* repo.countRequests({
      projectId: input.projectId,
      since: new Date(now - DAY_MS).toISOString(),
    });
    if (perProject >= DECISION_RATE_LIMITS.perProjectPerDay) {
      return yield* new DecisionBudgetError({
        code: "rate_limited",
        message: `Project reached ${DECISION_RATE_LIMITS.perProjectPerDay} decisions per day.`,
      });
    }
  });

/**
 * Per resolver attempt, before the fetch: month-to-date cost + estimate must fit the cap.
 * A resolver that needs a cap but has none is refused (fail closed). Returns the estimate.
 */
export const checkResolverBudget = (input: {
  readonly resolver: Pick<DecisionResolver, "resolverId" | "config" | "monthlyCapUsd">;
  readonly question: string;
  readonly context?: string;
  readonly now: Date;
}) =>
  Effect.gen(function* () {
    const { resolver } = input;
    const estimate = estimateDecisionCostNanoUsd(resolver.config, input.question, input.context);
    const capUsd = effectiveMonthlyCapUsd(resolver);
    if (capUsd === null) {
      if (requiresMonthlyCap(resolver.config)) {
        return yield* new DecisionBudgetError({
          code: "budget_exceeded",
          message: "Resolver is paid but has no monthly cap.",
        });
      }
      return estimate;
    }
    const repo = yield* DecisionRepository;
    const spent = yield* repo.monthCost(resolver.resolverId, monthStartIso(input.now));
    if (spent + estimate > capUsd * NANO_PER_USD) {
      return yield* new DecisionBudgetError({
        code: "budget_exceeded",
        message: "Resolver reached its monthly cap.",
      });
    }
    return estimate;
  });
