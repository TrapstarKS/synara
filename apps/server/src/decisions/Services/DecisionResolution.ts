import type {
  DecisionErrorCode,
  DecisionRequestInput,
  DecisionResolverKind,
  DecisionResolverRole,
  DecisionResult,
} from "@synara/contracts";
import { Schema, ServiceMap } from "effect";
import type { Effect } from "effect";

import type { DecisionRequestRecord } from "./DecisionRepository.ts";

/**
 * A decision refused before any resolver ran, so no audit row exists. Never
 * carries a secret or a resolver response.
 */
export class DecisionResolutionError extends Schema.TaggedErrorClass<DecisionResolutionError>()(
  "DecisionResolutionError",
  {
    code: Schema.Literals([
      "no_resolver",
      "not_granted",
      "unsupported_type",
      "rate_limited",
      "unavailable",
    ]),
    message: Schema.String,
  },
) {}

/** Who asks. Resolved server-side; never taken from tool arguments. */
export type DecisionRequester =
  | {
      readonly kind: "agent";
      readonly projectId: string;
      readonly role: DecisionResolverRole;
      readonly threadId: string;
      /** A person can answer a card in this thread. */
      readonly humanReachable: boolean;
      /**
       * The owner chose the resolver in Settings (Claude Auto's judge), so the agent role
       * grant does not apply: any enabled, non-invalid resolver may answer. Never from tool input.
       */
      readonly ownerChosen?: boolean;
    }
  | {
      readonly kind: "bot";
      readonly projectId: string;
      readonly agentId: string;
      /** A project thread chosen by the owner for human cards, if any. */
      readonly threadId: string | null;
      readonly humanReachable: boolean;
    };

/** One resolver the chain tried. `reason` is a fixed label, never provider text. */
export interface DecisionAttempt {
  readonly resolverId: string;
  readonly kind: DecisionResolverKind;
  readonly outcome: "ok" | "low_confidence" | DecisionErrorCode;
  readonly reason?: string;
}

export interface DecideResult {
  readonly result: DecisionResult;
  readonly attempts: ReadonlyArray<DecisionAttempt>;
  /** The same idempotency key was seen before; `result` is the earlier request. */
  readonly duplicate: boolean;
  /** The audit row behind `result` (pending for a human, settled otherwise). */
  readonly record: DecisionRequestRecord;
}

export interface DecideHooks {
  /** Runs once when a request is handed to a human (DEC-19 shows the card). */
  readonly onHumanPending?: (
    record: DecisionRequestRecord,
    // What the card may show beyond the audit row: cut and redacted, never stored.
    detail: { readonly context?: string | undefined; readonly why?: string | undefined },
  ) => Effect.Effect<void>;
}

export interface DecisionResolutionShape {
  /**
   * Idempotency, grant, resolver choice, rate and budget, adapter with deadline,
   * post-validation, `minConfidence`, fallback chain and audit (DEC-13). The
   * effect is interruptible: interrupting it aborts the in-flight fetch, while a
   * request already handed to a human stays pending.
   */
  readonly decide: (
    requester: DecisionRequester,
    input: DecisionRequestInput,
    hooks?: DecideHooks,
  ) => Effect.Effect<DecideResult, DecisionResolutionError>;
  /** The result an agent sees for a stored request. */
  readonly resultOf: (record: DecisionRequestRecord) => Effect.Effect<DecisionResult>;
}

export class DecisionResolution extends ServiceMap.Service<
  DecisionResolution,
  DecisionResolutionShape
>()("synara/decisions/Services/DecisionResolution") {}
