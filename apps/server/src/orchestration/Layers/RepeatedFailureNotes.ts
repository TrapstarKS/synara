import type { ThreadId } from "@synara/contracts";
import { Effect, Layer } from "effect";

import {
  RepeatedFailureNotes,
  type RepeatedFailureNotesShape,
} from "../Services/RepeatedFailureNotes.ts";

export const makeRepeatedFailureNotes = (): RepeatedFailureNotesShape => {
  const pendingByThread = new Map<ThreadId, string>();
  return {
    latch: (threadId, signature) =>
      Effect.sync(() => void pendingByThread.set(threadId, signature)),
    pending: (threadId) => Effect.sync(() => pendingByThread.get(threadId) ?? null),
    consume: (threadId, signature) =>
      Effect.sync(() => {
        if (pendingByThread.get(threadId) !== signature) return false;
        pendingByThread.delete(threadId);
        return true;
      }),
  };
};

/**
 * One store per server. Ingestion and the provider command reactor both
 * `Layer.provide` this same value, so a single layer build shares it.
 */
export const RepeatedFailureNotesLive = Layer.sync(RepeatedFailureNotes, makeRepeatedFailureNotes);
