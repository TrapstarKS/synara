import { Effect, Layer } from "effect";

import { AgentGatewayOperationRepository } from "../Services/AgentGatewayOperationRepository.ts";
import {
  TrapFastWorkerSlots,
  type TrapFastWorkerSlotsShape,
} from "../Services/TrapFastWorkerSlots.ts";
import { AgentGatewayOperationRepositoryLive } from "./AgentGatewayOperationRepository.ts";

export const makeTrapFastWorkerSlots = Effect.gen(function* () {
  const operationRepository = yield* AgentGatewayOperationRepository;
  const counters = new Map<string, { readonly owner: object; readonly count: () => number }>();
  return {
    registerNativeSlots: (threadId, owner, count) => {
      counters.set(threadId, { owner, count });
    },
    releaseNativeSlots: (threadId, owner) => {
      if (counters.get(threadId)?.owner === owner) counters.delete(threadId);
    },
    nativeSlots: (threadId) => counters.get(threadId)?.count() ?? 0,
    activeDelegatedWorkers: (threadId) => operationRepository.countActiveOrchestraWorkers(threadId),
  } satisfies TrapFastWorkerSlotsShape;
});

/**
 * One instance for the whole server: the provider graph (Claude adapter) and
 * the gateway graph both provide this same layer value, so Effect memoizes a
 * single registry and each side sees the other's counts.
 */
export const TrapFastWorkerSlotsLive = Layer.effect(
  TrapFastWorkerSlots,
  makeTrapFastWorkerSlots,
).pipe(Layer.provide(AgentGatewayOperationRepositoryLive));
