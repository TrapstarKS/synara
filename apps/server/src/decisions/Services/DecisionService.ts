import type {
  DecisionResolverConfig,
  DecisionResolverGrant,
  DecisionResolverRole,
} from "@synara/contracts";
import { Schema, ServiceMap } from "effect";
import type { Effect } from "effect";

import type { SecretStoreError } from "../../auth/Services/ServerSecretStore.ts";
import type { DecisionRepositoryError, DecisionResolverRecord } from "./DecisionRepository.ts";

export class DecisionServiceError extends Schema.TaggedErrorClass<DecisionServiceError>()(
  "DecisionServiceError",
  {
    code: Schema.Literals(["not_found", "invalid_input"]),
    // Never carries a secret.
    message: Schema.String,
  },
) {}

export type DecisionServiceFailure =
  | DecisionServiceError
  | DecisionRepositoryError
  | SecretStoreError;

export interface RegisterDecisionResolverInput {
  readonly name: string;
  readonly config: DecisionResolverConfig;
  // Defaults (D-143): every agent role, no bots.
  readonly grant: Pick<DecisionResolverGrant, "projectIds"> & Partial<DecisionResolverGrant>;
  readonly enabled?: boolean;
  readonly monthlyCapUsd?: number;
}

export interface UpdateDecisionResolverInput {
  readonly name?: string;
  // The kind cannot change; register a new resolver instead.
  readonly config?: DecisionResolverConfig;
  readonly grant?: DecisionResolverGrant;
  readonly enabled?: boolean;
  readonly monthlyCapUsd?: number | null;
}

export interface RegisterDecisionResolverResult {
  readonly resolver: DecisionResolverRecord;
  /** Generated custom-http HMAC secret. Returned once, only to the owner's RPC. */
  readonly generatedSecret?: string;
}

/** Who is asking. A bot sees a resolver only when its grant allows bound bots. */
export type DecisionCaller =
  | { readonly kind: "agent"; readonly projectId: string; readonly role: DecisionResolverRole }
  | { readonly kind: "bot"; readonly projectId: string };

export type DecisionCheckOutcome = "ready" | "invalid" | "unreachable";

/**
 * Minimal adapter call that tells whether the stored key works. "invalid" marks
 * the resolver invalid (never active); "unreachable" leaves its state alone.
 */
export type DecisionResolverProbe = (
  resolver: DecisionResolverRecord,
  secret: string | null,
) => Effect.Effect<DecisionCheckOutcome>;

/** Owner-only registry (D-142). No agent tool may call the mutating methods. */
export interface DecisionServiceShape {
  readonly list: () => Effect.Effect<ReadonlyArray<DecisionResolverRecord>, DecisionServiceFailure>;
  readonly register: (
    input: RegisterDecisionResolverInput,
    secret?: string,
  ) => Effect.Effect<RegisterDecisionResolverResult, DecisionServiceFailure>;
  /** A new secret replaces the stored one; a new secret or config resets the state to unchecked. */
  readonly update: (
    resolverId: string,
    input: UpdateDecisionResolverInput,
    secret?: string,
  ) => Effect.Effect<DecisionResolverRecord, DecisionServiceFailure>;
  /** Soft-deletes the resolver and erases its secret. */
  readonly remove: (resolverId: string) => Effect.Effect<void, DecisionServiceFailure>;
  readonly check: (
    resolverId: string,
  ) => Effect.Effect<DecisionCheckOutcome, DecisionServiceFailure>;
  /** Effective grant, read from the database on every call. */
  readonly resolversFor: (
    caller: DecisionCaller,
  ) => Effect.Effect<ReadonlyArray<DecisionResolverRecord>, DecisionServiceFailure>;
  /** For adapters only (DEC-13). Never return it from an RPC or tool. */
  readonly readSecret: (resolverId: string) => Effect.Effect<string | null, SecretStoreError>;
}

export class DecisionService extends ServiceMap.Service<DecisionService, DecisionServiceShape>()(
  "synara/decisions/Services/DecisionService",
) {}
