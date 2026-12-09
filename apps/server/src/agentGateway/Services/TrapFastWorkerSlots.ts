import { ServiceMap } from "effect";
import type { Effect } from "effect";

/**
 * D5 (FAST-41): workers that may run at once for one thread while TrapFast is
 * on. ORQ-34: native subagents and Orchestra workers share this one cap.
 */
export const TRAPFAST_MAX_CONCURRENT_WORKERS = 2;

/**
 * ORQ-34: the two halves of the shared TrapFast worker cap. The Claude adapter
 * reports the native subagent slots a root session holds (FAST-41); the
 * gateway counts the Orchestra workers still running (ORQ-26). Each side asks
 * the other before admitting a new worker.
 */
export interface TrapFastWorkerSlotsShape {
  /** Publishes a live counter of the native subagent slots a session holds. */
  readonly registerNativeSlots: (threadId: string, owner: object, count: () => number) => void;
  /** Removes the counter, unless a newer session of the thread replaced it. */
  readonly releaseNativeSlots: (threadId: string, owner: object) => void;
  /** Native subagent slots the thread's live session holds now; 0 without one. */
  readonly nativeSlots: (threadId: string) => number;
  /** Orchestra workers the thread delegated that are still running. */
  readonly activeDelegatedWorkers: (threadId: string) => Effect.Effect<number, Error>;
}

export class TrapFastWorkerSlots extends ServiceMap.Service<
  TrapFastWorkerSlots,
  TrapFastWorkerSlotsShape
>()("synara/agentGateway/Services/TrapFastWorkerSlots") {}
