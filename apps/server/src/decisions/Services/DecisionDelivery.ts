import { ServiceMap } from "effect";
import type { Effect, Scope } from "effect";

export type DecisionDeliveryOutcome =
  | "delivered"
  | "audit_only"
  | "pending"
  | "already"
  | "missing";

export interface DecisionDeliveryShape {
  /**
   * Sends a settled decision to its caller thread once. A pending request, an
   * already delivered one, or a missing one is left alone.
   */
  readonly deliver: (decisionId: string) => Effect.Effect<DecisionDeliveryOutcome, unknown>;
  /**
   * Applies onTimeout to overdue pending requests, delivers every owed outcome and, at most
   * every DECISION_PRUNE_INTERVAL_MS, deletes requests past the 90-day retention (D-148).
   */
  readonly sweep: () => Effect.Effect<
    { readonly expired: number; readonly delivered: number; readonly pruned: number },
    unknown
  >;
  /** Boot scan, then a periodic sweep, for the server's lifetime. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class DecisionDelivery extends ServiceMap.Service<DecisionDelivery, DecisionDeliveryShape>()(
  "synara/decisions/Services/DecisionDelivery",
) {}
