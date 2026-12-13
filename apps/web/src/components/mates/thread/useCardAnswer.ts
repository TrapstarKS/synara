// FILE: useCardAnswer.ts
// Purpose: Answers a SynMate choice card through mates.cardAction: one answer at a time, the
//          chosen option (and what it did, a merge's outcome) kept until the card's resolution
//          arrives, a toast when it fails. Shared by the choice card and the hand-off line's
//          Start / Not now (a hand-off without a Start card passes null and never answers).
// Layer: SynMate thread UI hook
// Exports: useCardAnswer

import {
  WS_METHODS,
  type MateCard,
  type MatesCardActionInput,
  type MatesCardActionResult,
  type ThreadId,
} from "@synara/contracts";
import { useState } from "react";

import { useTranslation } from "~/i18n";
import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import type { EnvironmentApi } from "~/lib/peers/environmentApi";

import type { MatesCardAnswer } from "~/workLog";

import { toastMatesError } from "../matesErrors";

/**
 * Sends a card answer to the thread's own computer: this window's server for a local thread, the
 * peer relay for a remote one (its server allows the card kinds a paired computer may answer).
 */
export function readEnvironmentMateCardAction(
  environmentApi: EnvironmentApi,
): ((input: MatesCardActionInput) => Promise<MatesCardActionResult | undefined>) | null {
  if (environmentApi.kind === "peer") {
    return (input) =>
      environmentApi.request<MatesCardActionResult>(WS_METHODS.matesCardAction, input);
  }
  const api = environmentApi.readNativeApi();
  return api ? (input) => api.mates.cardAction(input) : null;
}

export function useCardAnswer(card: MateCard | null, threadId: ThreadId | null) {
  const { t } = useTranslation();
  const environmentApi = useEnvironmentApi();
  const [pending, setPending] = useState<string | null>(null);
  const [answered, setAnswered] = useState<MatesCardAnswer | null>(null);
  const answer = (optionId: string, label: string) => {
    const cardAction = readEnvironmentMateCardAction(environmentApi);
    if (!cardAction || !card || !threadId || pending !== null) return;
    setPending(optionId);
    void cardAction({ threadId, cardId: card.id, optionId })
      .then((result) =>
        setAnswered({ optionId, label, ...(result?.outcome ? { outcome: result.outcome } : {}) }),
      )
      .catch((error: unknown) => toastMatesError(t("mates:answerFailed"), error))
      .finally(() => setPending(null));
  };
  return { pending, answered, answer };
}
