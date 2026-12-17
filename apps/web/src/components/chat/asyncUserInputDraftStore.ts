import { create } from "zustand";
import type { PendingUserInputDraftAnswer } from "../../pendingUserInput";

export type AsyncQuestionDraft = {
  answers: Record<string, PendingUserInputDraftAnswer>;
  questionIndex: number;
  submittedAnswers?: readonly string[];
  submittedResponseSequence?: number;
};

export function asyncQuestionDraftKey(threadId: string, messageId: string): string {
  return JSON.stringify([threadId, messageId]);
}

// The transcript and composer are two views of one answer. Keep edits through
// collapsing panels and navigating chats, and claim submission across both views.
export const useAsyncUserInputDraftStore = create<{
  drafts: Record<string, AsyncQuestionDraft>;
  inFlight: ReadonlySet<string>;
  dismissing: ReadonlySet<string>;
  claimDismissal: (keys: readonly string[]) => boolean;
  releaseDismissal: (keys: readonly string[]) => void;
  setDraft: (key: string, draft: AsyncQuestionDraft) => void;
  clearDraft: (key: string) => void;
  claim: (key: string) => boolean;
  release: (key: string) => void;
}>((set, get) => ({
  drafts: {},
  inFlight: new Set(),
  dismissing: new Set(),
  claimDismissal: (keys) => {
    const { inFlight, dismissing } = get();
    if (keys.some((key) => inFlight.has(key) || dismissing.has(key))) return false;
    set({ dismissing: new Set([...dismissing, ...keys]) });
    return true;
  },
  releaseDismissal: (keys) => {
    const dismissing = new Set(get().dismissing);
    for (const key of keys) dismissing.delete(key);
    set({ dismissing });
  },
  setDraft: (key, draft) => set((state) => ({ drafts: { ...state.drafts, [key]: draft } })),
  clearDraft: (key) => {
    if (!(key in get().drafts)) return;
    set((state) => {
      const drafts = { ...state.drafts };
      delete drafts[key];
      return { drafts };
    });
  },
  claim: (key) => {
    if (get().inFlight.has(key) || get().dismissing.has(key)) return false;
    set((state) => ({ inFlight: new Set([...state.inFlight, key]) }));
    return true;
  },
  release: (key) =>
    set((state) => {
      const inFlight = new Set(state.inFlight);
      inFlight.delete(key);
      return { inFlight };
    }),
}));
