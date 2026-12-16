/**
 * ProviderRuntimeIngestionService - Provider runtime ingestion service interface.
 *
 * Owns background workers that consume provider runtime streams and emit
 * orchestration commands/events.
 *
 * @module ProviderRuntimeIngestionService
 */
import type { ThreadId, TurnId } from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect, Scope } from "effect";

/** A thread whose current turn kept failing the same action the same way. */
export interface RepeatedFailureSuspicion {
  readonly turnId: TurnId;
  readonly signature: string;
  readonly count: number;
}

/**
 * ProviderRuntimeIngestionShape - Service API for runtime ingestion lifecycle.
 */
export interface ProviderRuntimeIngestionShape {
  readonly start: Effect.Effect<void, never, Scope.Scope>;

  readonly reconcileSettledOpenTurns: Effect.Effect<void>;

  readonly drain: Effect.Effect<void>;

  /**
   * Internal query: the current turn's repeated-failure suspicion for a thread,
   * fed by failed tool items from providers without a native hook (not Claude).
   * Null when nothing fired; cleared when the turn ends. In memory only.
   */
  readonly repeatedFailureSuspicion: (
    threadId: ThreadId,
  ) => Effect.Effect<RepeatedFailureSuspicion | null>;
}

export class ProviderRuntimeIngestionService extends ServiceMap.Service<
  ProviderRuntimeIngestionService,
  ProviderRuntimeIngestionShape
>()("synara/orchestration/Services/ProviderRuntimeIngestion/ProviderRuntimeIngestionService") {}
