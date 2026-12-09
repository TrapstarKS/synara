// FILE: decisions/resolveHuman.ts
// Purpose: One human answer to a pending decision, shared by the owner's
//          `decisionsResolve` RPC (DEC-17) and the external `synara_resolve_decision`
//          tool (DEC-22), so both apply the same spec check and "first answer wins".
// Layer: server decisions runtime

import type { DecisionResolverId, DecisionValue } from "@synara/contracts";
import { normalizeAnswer } from "@synara/shared/decisions/normalize";
import { Effect } from "effect";

import type { DecisionDeliveryShape } from "./Services/DecisionDelivery.ts";
import type {
  DecisionRepositoryError,
  DecisionRepositoryShape,
  DecisionRequestRecord,
} from "./Services/DecisionRepository.ts";

export type ResolveHumanDecisionOutcome =
  | { readonly kind: "resolved"; readonly record: DecisionRequestRecord }
  | { readonly kind: "not_found" }
  | { readonly kind: "already_resolved" }
  | { readonly kind: "expired" }
  | { readonly kind: "invalid_answer" };

/** The `normalizeAnswer` input shape of a typed value (see `valueJsonSchemaOf`). */
export const rawAnswerOf = (value: DecisionValue): unknown => {
  switch (value.type) {
    case "single_choice":
      return value.optionId ?? { other: value.other };
    case "multi_choice":
      return value.optionIds;
    case "boolean":
    case "percent":
    case "number":
    case "structured":
      return value.value;
    case "scale":
      return value.level;
    case "weighted_split":
      return value.weights;
    case "ranking":
      return value.order;
  }
};

export const isOpenDecision = (request: Pick<DecisionRequestRecord, "status">) =>
  request.status === "pending" || request.status === "provisional";

/**
 * Validates `value` against the stored spec, settles the request as a human answer and,
 * with `delivery`, delivers it to the asking thread (DEC-15).
 * `request` is the row the caller already read; the repository write is still the
 * authority, so a concurrent answer that lands first yields `already_resolved`.
 */
export const resolveHumanDecision = (
  repository: Pick<DecisionRepositoryShape, "resolveRequest" | "getRequest">,
  input: {
    readonly request: DecisionRequestRecord;
    readonly value: DecisionValue;
    readonly nowMs: number;
    /** DEC-15: hands the settled answer to the asking thread; best effort. */
    readonly delivery?: Pick<DecisionDeliveryShape, "deliver"> | undefined;
  },
): Effect.Effect<ResolveHumanDecisionOutcome, DecisionRepositoryError> =>
  Effect.gen(function* () {
    const { request, value, nowMs } = input;
    if (!isOpenDecision(request)) return { kind: "already_resolved" } as const;
    if (request.status === "pending" && Date.parse(request.deadlineAt) <= nowMs) {
      return { kind: "expired" } as const;
    }
    const normalized =
      value.type === request.spec.type
        ? normalizeAnswer(request.spec, rawAnswerOf(value))
        : ({ ok: false } as const);
    if (!normalized.ok) return { kind: "invalid_answer" } as const;
    const outcome = yield* repository.resolveRequest({
      decisionId: request.decisionId,
      status: "resolved",
      value: normalized.value,
      resolvedBy: { kind: "human", resolverId: request.resolverId as DecisionResolverId },
      costNanoUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      resolvedAt: new Date(nowMs).toISOString(),
    });
    if (outcome.kind === "already_resolved") return { kind: "already_resolved" } as const;
    if (input.delivery) yield* input.delivery.deliver(request.decisionId).pipe(Effect.ignore);
    const stored = yield* repository.getRequest(request.decisionId);
    if (stored === null) return { kind: "not_found" } as const;
    return { kind: "resolved", record: stored } as const;
  });
