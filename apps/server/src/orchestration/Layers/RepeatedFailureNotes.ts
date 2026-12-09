import type { ThreadId } from "@synara/contracts";
import { Effect, Layer } from "effect";

import {
  RepeatedFailureNotes,
  type RepeatedFailureNotesShape,
} from "../Services/RepeatedFailureNotes.ts";

export const makeRepeatedFailureNotes = (): RepeatedFailureNotesShape => {
  const pendingByThread = new Map<ThreadId, string>();
  // Threads whose note reached the provider and has not been settled yet.
  const deliveredThreads = new Set<ThreadId>();
  return {
    latch: (threadId, signature) =>
      Effect.sync(() => void pendingByThread.set(threadId, signature)),
    pending: (threadId) => Effect.sync(() => pendingByThread.get(threadId) ?? null),
    consume: (threadId, signature) =>
      Effect.sync(() => {
        if (pendingByThread.get(threadId) !== signature) return false;
        pendingByThread.delete(threadId);
        deliveredThreads.add(threadId);
        return true;
      }),
    recordSuspicion: (threadId, signature) =>
      Effect.sync(() => {
        if (deliveredThreads.delete(threadId)) return "stop" as const;
        pendingByThread.set(threadId, signature);
        return "note" as const;
      }),
    settle: (threadId) => Effect.sync(() => void deliveredThreads.delete(threadId)),
  };
};

/**
 * One store per server. Ingestion and the provider command reactor both
 * `Layer.provide` this same value, so a single layer build shares it.
 */
export const RepeatedFailureNotesLive = Layer.sync(RepeatedFailureNotes, makeRepeatedFailureNotes);
