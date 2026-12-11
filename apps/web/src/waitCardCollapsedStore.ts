// FILE: waitCardCollapsedStore.ts
// Purpose: Remembers which "Waiting for thread results" / "Continuing with thread results"
//          cards the user collapsed, per caller thread and wait, so leaving the thread or
//          reloading the app does not expand them again. Entries of settled or removed waits
//          are pruned whenever the thread's live waits are known.
// Layer: Web state
import type { ThreadId } from "@synara/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { executionStorage } from "./lib/hosts/executionStorage";

const WAIT_CARD_COLLAPSED_STORAGE_KEY = "synara:wait-card-collapsed:v1";
/** Threads that were never revisited keep their entries; bound them so storage cannot grow. */
const MAX_THREADS_WITH_COLLAPSED_WAITS = 100;
const MAX_COLLAPSED_WAITS_PER_THREAD = 50;

interface WaitCardCollapsedState {
  /** Caller thread id -> ids of its waits whose card is collapsed. */
  collapsedWaitIdsByThreadId: Record<string, string[]>;
  setWaitCardCollapsed: (threadId: ThreadId, waitId: string, collapsed: boolean) => void;
  /** Keeps only the entries of waits that still exist for this thread. */
  pruneWaitCards: (threadId: ThreadId, liveWaitIds: ReadonlyArray<string>) => void;
}

const normalize = (value: unknown): Record<string, string[]> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>).flatMap(([threadId, ids]) => {
    if (!Array.isArray(ids)) return [];
    const waitIds = [
      ...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0)),
    ].slice(-MAX_COLLAPSED_WAITS_PER_THREAD);
    return threadId.length > 0 && waitIds.length > 0 ? [[threadId, waitIds] as const] : [];
  });
  return Object.fromEntries(entries.slice(-MAX_THREADS_WITH_COLLAPSED_WAITS));
};

export const useWaitCardCollapsedStore = create<WaitCardCollapsedState>()(
  persist(
    (set) => ({
      collapsedWaitIdsByThreadId: {},
      setWaitCardCollapsed: (threadId, waitId, collapsed) => {
        if (threadId.length === 0 || waitId.length === 0) return;
        set((state) => {
          const current = state.collapsedWaitIdsByThreadId[threadId] ?? [];
          if (current.includes(waitId) === collapsed) return state;
          const next = collapsed
            ? [...current, waitId].slice(-MAX_COLLAPSED_WAITS_PER_THREAD)
            : current.filter((id) => id !== waitId);
          // Re-insert so the most recently touched thread is the last to be evicted.
          const { [threadId]: _previous, ...rest } = state.collapsedWaitIdsByThreadId;
          return {
            collapsedWaitIdsByThreadId: normalize(
              next.length > 0 ? { ...rest, [threadId]: next } : rest,
            ),
          };
        });
      },
      pruneWaitCards: (threadId, liveWaitIds) => {
        set((state) => {
          const current = state.collapsedWaitIdsByThreadId[threadId];
          if (!current) return state;
          const live = new Set(liveWaitIds);
          const next = current.filter((id) => live.has(id));
          if (next.length === current.length) return state;
          const { [threadId]: _previous, ...rest } = state.collapsedWaitIdsByThreadId;
          return {
            collapsedWaitIdsByThreadId: next.length > 0 ? { ...rest, [threadId]: next } : rest,
          };
        });
      },
    }),
    {
      name: WAIT_CARD_COLLAPSED_STORAGE_KEY,
      storage: createJSONStorage(() => executionStorage),
      partialize: (state) => ({
        collapsedWaitIdsByThreadId: normalize(state.collapsedWaitIdsByThreadId),
      }),
      merge: (persistedState, currentState) => ({
        ...currentState,
        collapsedWaitIdsByThreadId: normalize(
          (persistedState as Partial<WaitCardCollapsedState> | undefined)
            ?.collapsedWaitIdsByThreadId,
        ),
      }),
    },
  ),
);

export const selectWaitCardCollapsed =
  (threadId: ThreadId, waitId: string) => (state: WaitCardCollapsedState) =>
    state.collapsedWaitIdsByThreadId[threadId]?.includes(waitId) ?? false;
