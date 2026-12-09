/**
 * RepeatedFailureNotes - pending hidden loop notes for providers without a
 * native hook (FAST-13).
 *
 * Runtime ingestion latches a note when a thread's repeated-failure guard fires
 * (FAST-12); the provider command reactor attaches it to that thread's next
 * provider turn start and consumes it once the provider accepts the turn.
 * Level 2 (FAST-16): once a note was delivered, the next suspicion on that
 * thread stops the turn instead of latching another note. A turn that ends
 * without a new suspicion settles the delivered note.
 * In memory only: nothing is persisted or sent as telemetry.
 *
 * @module RepeatedFailureNotes
 */
import type { ThreadId } from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect } from "effect";

export interface RepeatedFailureNotesShape {
  /** Records that the thread owes a note for this failure signature. */
  readonly latch: (threadId: ThreadId, signature: string) => Effect.Effect<void>;
  /** Signature of the note the thread still owes, or null. */
  readonly pending: (threadId: ThreadId) => Effect.Effect<string | null>;
  /**
   * Marks the note delivered. A newer signature latched meanwhile stays
   * pending. Returns whether a note was consumed.
   */
  readonly consume: (threadId: ThreadId, signature: string) => Effect.Effect<boolean>;
  /**
   * Records a new suspicion. Returns "stop" when the thread already received a
   * note and failed again (the note was ignored), clearing that record;
   * otherwise latches the note and returns "note".
   */
  readonly recordSuspicion: (
    threadId: ThreadId,
    signature: string,
  ) => Effect.Effect<"note" | "stop">;
  /** A turn ended without a new suspicion: the delivered note did its job. */
  readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
}

export class RepeatedFailureNotes extends ServiceMap.Service<
  RepeatedFailureNotes,
  RepeatedFailureNotesShape
>()("synara/orchestration/Services/RepeatedFailureNotes/RepeatedFailureNotes") {}
