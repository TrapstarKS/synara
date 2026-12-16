import type {
  ServerProviderStatus,
  ServerProviderUpdateInput,
  ServerProviderUpdateResult,
  ServerProviderUpdateError,
} from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect, Stream } from "effect";

export interface ProviderHealthShape {
  readonly getStatuses: Effect.Effect<ReadonlyArray<ServerProviderStatus>>;

  readonly refresh: Effect.Effect<ReadonlyArray<ServerProviderStatus>>;

  readonly updateProvider: (
    input: ServerProviderUpdateInput,
    /** Server-only guard for the background worker, never part of the RPC input. */
    automatic?: { readonly revision: number; readonly isBusy: Effect.Effect<boolean> },
  ) => Effect.Effect<ServerProviderUpdateResult, ServerProviderUpdateError>;

  readonly streamChanges: Stream.Stream<ReadonlyArray<ServerProviderStatus>>;
}

export class ProviderHealth extends ServiceMap.Service<ProviderHealth, ProviderHealthShape>()(
  "synara/provider/Services/ProviderHealth",
) {}
