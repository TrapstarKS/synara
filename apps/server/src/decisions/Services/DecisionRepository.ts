import type {
  DecisionCallerKind,
  DecisionErrorCode,
  DecisionOnTimeout,
  DecisionResolvedBy,
  DecisionResolver,
  DecisionSpec,
  DecisionStatus,
  DecisionType,
  DecisionValue,
} from "@synara/contracts";
import { Schema, ServiceMap } from "effect";
import type { Effect } from "effect";

/**
 * A row in `decision_resolvers` or `decision_requests` that could not be read
 * or written. Corrupt JSON columns surface here, never as an untyped value.
 */
export class DecisionRepositoryError extends Schema.TaggedErrorClass<DecisionRepositoryError>()(
  "DecisionRepositoryError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {}

/** A registered resolver. Never carries its secret; only `secretHint`. */
export interface DecisionResolverRecord extends DecisionResolver {
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One audited decision request. `contextDigest` is a sha256, never the context. */
export interface DecisionRequestRecord {
  readonly decisionId: string;
  readonly projectId: string;
  readonly callerKind: DecisionCallerKind;
  readonly callerThreadId: string | null;
  readonly callerAgentId: string | null;
  readonly resolverId: string;
  readonly type: DecisionType;
  readonly question: string;
  readonly spec: DecisionSpec;
  readonly contextDigest: string;
  readonly status: DecisionStatus;
  readonly value: DecisionValue | null;
  readonly probabilities: Readonly<Record<string, number>> | null;
  readonly confidence: number | null;
  readonly resolvedBy: DecisionResolvedBy | null;
  readonly costNanoUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly idempotencyKey: string | null;
  readonly deadlineAt: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  /** Why the decision failed or expired. */
  readonly errorCode: DecisionErrorCode | null;
  /** The caller's policy when a human deadline passes; null means "fallback". */
  readonly onTimeout: DecisionOnTimeout | null;
  /** The caller's recommended value, the provisional answer after a deadline. */
  readonly recommendation: DecisionValue | null;
  /** When the settled outcome reached the caller; null on a settled row = still owed. */
  readonly deliveredAt: string | null;
}

export type InsertDecisionRequestInput = Omit<
  DecisionRequestRecord,
  | "value"
  | "probabilities"
  | "confidence"
  | "resolvedBy"
  | "costNanoUsd"
  | "inputTokens"
  | "outputTokens"
  | "resolvedAt"
  | "errorCode"
  | "onTimeout"
  | "recommendation"
  | "deliveredAt"
> & {
  readonly status: "pending" | "provisional";
  readonly onTimeout?: DecisionOnTimeout;
  readonly recommendation?: DecisionValue;
};

export type InsertDecisionRequestResult =
  | { readonly kind: "inserted" }
  // Same (projectId, idempotencyKey) already recorded; the earlier request is returned.
  | { readonly kind: "duplicate"; readonly existing: DecisionRequestRecord };

export interface ResolveDecisionRequestInput {
  readonly decisionId: string;
  readonly status: Exclude<DecisionStatus, "pending">;
  readonly value?: DecisionValue;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly confidence?: number;
  readonly resolvedBy?: DecisionResolvedBy;
  // Added to the cost already recorded (a provisional answer may have cost too).
  readonly costNanoUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly resolvedAt: string;
  readonly errorCode?: DecisionErrorCode;
  /**
   * Set when the outcome is already with the caller (a synchronous tool result).
   * Absent leaves the row owing a delivery to its caller thread (DEC-15).
   */
  readonly deliveredAt?: string;
}

export interface UpdatePendingDecisionInput {
  readonly decisionId: string;
  readonly resolverId: string;
  readonly deadlineAt: string;
  // Added to the cost already recorded (failed paid attempts before a human).
  readonly costNanoUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export type ResolveDecisionRequestResult =
  | { readonly kind: "resolved" }
  | { readonly kind: "already_resolved" };

export interface DecisionRequestCursor {
  readonly createdAt: string;
  readonly decisionId: string;
}

export interface DecisionRequestPage {
  readonly items: ReadonlyArray<DecisionRequestRecord>;
  readonly nextCursor: DecisionRequestCursor | null;
}

export interface DecisionResolverMonthUsageRecord {
  readonly resolverId: string;
  readonly costNanoUsd: number;
  readonly count: number;
}

export interface DecisionRepositoryShape {
  /** Every non-deleted resolver, for the owner's global list. */
  readonly list: () => Effect.Effect<
    ReadonlyArray<DecisionResolverRecord>,
    DecisionRepositoryError
  >;
  /** Non-deleted resolvers granted to the project, enabled or not. */
  readonly listForProject: (
    projectId: string,
  ) => Effect.Effect<ReadonlyArray<DecisionResolverRecord>, DecisionRepositoryError>;
  readonly get: (
    resolverId: string,
  ) => Effect.Effect<DecisionResolverRecord | null, DecisionRepositoryError>;
  /** Inserts or replaces a resolver and its project grant. Revives a soft-deleted id. */
  readonly upsert: (
    resolver: DecisionResolver,
    now: string,
  ) => Effect.Effect<void, DecisionRepositoryError>;
  readonly softDelete: (
    resolverId: string,
    now: string,
  ) => Effect.Effect<boolean, DecisionRepositoryError>;
  readonly insertRequest: (
    input: InsertDecisionRequestInput,
  ) => Effect.Effect<InsertDecisionRequestResult, DecisionRepositoryError>;
  /** First answer wins: only a `pending` or `provisional` request changes. */
  readonly resolveRequest: (
    input: ResolveDecisionRequestInput,
  ) => Effect.Effect<ResolveDecisionRequestResult, DecisionRepositoryError>;
  /** Re-targets a still-pending request (escalation to a human). False when it settled. */
  readonly updatePending: (
    input: UpdatePendingDecisionInput,
  ) => Effect.Effect<boolean, DecisionRepositoryError>;
  /** Pending requests whose deadline is at or before `now`, oldest deadline first. */
  readonly listOverduePending: (
    now: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<DecisionRequestRecord>, DecisionRepositoryError>;
  /** Settled requests that still owe a delivery to their caller, oldest first. */
  readonly listOwedDeliveries: (
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<DecisionRequestRecord>, DecisionRepositoryError>;
  /**
   * D-148 retention: deletes settled, delivered requests created before `cutoff` (ISO),
   * at most `limit` per call, and returns how many went. Pending or still-owed rows stay.
   */
  readonly pruneSettledBefore: (
    cutoff: string,
    limit?: number,
  ) => Effect.Effect<number, DecisionRepositoryError>;
  /** First delivery wins: false when the row is pending or was already delivered. */
  readonly markDelivered: (
    decisionId: string,
    at: string,
  ) => Effect.Effect<boolean, DecisionRepositoryError>;
  readonly getRequest: (
    decisionId: string,
  ) => Effect.Effect<DecisionRequestRecord | null, DecisionRepositoryError>;
  readonly findByIdempotency: (
    projectId: string,
    idempotencyKey: string,
  ) => Effect.Effect<DecisionRequestRecord | null, DecisionRepositoryError>;
  /** Total nano-USD spent by a resolver on requests created at or after `monthStart`. */
  readonly monthCost: (
    resolverId: string,
    monthStart: string,
  ) => Effect.Effect<number, DecisionRepositoryError>;
  /** Spend and request count per resolver for requests created at or after `monthStart`. */
  readonly monthUsage: (
    monthStart: string,
  ) => Effect.Effect<ReadonlyArray<DecisionResolverMonthUsageRecord>, DecisionRepositoryError>;
  /** Requests created at or after `since` for a project, optionally one caller thread. */
  readonly countRequests: (input: {
    readonly projectId: string;
    readonly since: string;
    readonly callerThreadId?: string;
  }) => Effect.Effect<number, DecisionRepositoryError>;
  /** Newest first, keyed by (createdAt, decisionId). */
  readonly listRequests: (
    projectId: string,
    cursor: DecisionRequestCursor | null,
    limit?: number,
  ) => Effect.Effect<DecisionRequestPage, DecisionRepositoryError>;
}

export class DecisionRepository extends ServiceMap.Service<
  DecisionRepository,
  DecisionRepositoryShape
>()("synara/decisions/Services/DecisionRepository") {}
