import { Effect } from "effect";

/**
 * Process-local set of `(thread, turn)` pairs the restart cut that may still be
 * continued by this boot (#154). Restart reconciliation holds a candidate before
 * it interrupts the turn, and the boot continuation releases it once it decided.
 * While held, a wait pinned to the turn keeps waiting instead of delivering
 * `interrupted` ahead of the continuation (HUB-8A). Holds never outlive the
 * process: a later boot re-plans from durable state.
 */
const held = new Set<string>();

const holdKey = (threadId: string, turnId: string) => JSON.stringify([threadId, turnId]);

type HeldTurn = { readonly threadId: string; readonly turnId: string };

export const holdRestartContinuations = (turns: ReadonlyArray<HeldTurn>) =>
  Effect.sync(() => {
    for (const turn of turns) held.add(holdKey(turn.threadId, turn.turnId));
  });

export const releaseRestartContinuations = (turns: ReadonlyArray<HeldTurn>) =>
  Effect.sync(() => {
    for (const turn of turns) held.delete(holdKey(turn.threadId, turn.turnId));
  });

export const isRestartContinuationHeld = (threadId: string, turnId: string) =>
  held.has(holdKey(threadId, turnId));
