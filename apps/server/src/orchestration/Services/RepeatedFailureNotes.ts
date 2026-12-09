/**
 * RepeatedFailureNotes - pending hidden loop notes for providers without a
 * native hook (FAST-13).
 *
 * Runtime ingestion latches a note when a thread's repeated-failure guard fires
 * (FAST-12); the provider command reactor attaches it to that thread's next
 * provider turn start and consumes it once the provider accepts the turn.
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
}

export class RepeatedFailureNotes extends ServiceMap.Service<
  RepeatedFailureNotes,
  RepeatedFailureNotesShape
>()("synara/orchestration/Services/RepeatedFailureNotes/RepeatedFailureNotes") {}
