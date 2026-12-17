import type { MessageId } from "@synara/contracts";
import { hasPendingAsyncUserInput } from "@synara/shared/asyncUserInput";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useTranslation } from "~/i18n";
import { settleAttempt } from "~/lib/settle";
import { CircleQuestionIcon, ChevronDownIcon } from "~/lib/icons";
import type { EnvironmentApi } from "~/lib/peers/environmentApi";
import { useEnvironmentSecretRequests } from "~/secretRequestStore";
import { useStore } from "zustand";
import type { ChatMessage } from "../../types";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { AsyncUserInputCard } from "./AsyncUserInputCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { asyncQuestionDraftKey, useAsyncUserInputDraftStore } from "./asyncUserInputDraftStore";

export function ComposerAsyncUserInputPanel({
  threadId,
  peer,
  computerName,
  messages,
  onRespond,
  onDismiss,
}: {
  threadId: string;
  peer?: EnvironmentApi | undefined;
  computerName?: string | undefined;
  messages: readonly ChatMessage[];
  onDismiss?: (messageIds: readonly MessageId[]) => Promise<void>;
  onRespond: (messageId: MessageId, answers: readonly string[]) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [dismissError, setDismissError] = useState<string | null>(null);
  const requestStore = useEnvironmentSecretRequests(peer);
  const secretRequests = useStore(
    requestStore,
    useShallow((state) =>
      Object.values(state.pendingById).filter((request) => request.threadId === threadId),
    ),
  );
  const pending = messages.filter(hasPendingAsyncUserInput);
  const busy = useAsyncUserInputDraftStore((state) =>
    pending.some((message) => {
      const key = asyncQuestionDraftKey(threadId, message.id);
      return (
        state.inFlight.has(key) ||
        state.dismissing.has(key) ||
        state.drafts[key]?.submittedResponseSequence ===
          (message.asyncUserInput!.responseSequence ?? 0)
      );
    }),
  );
  const secretCards = secretRequests.map((request) => (
    <SecretRequestCard
      key={JSON.stringify([peer?.environmentId, computerName, request])}
      request={request}
      peer={peer}
      computerName={computerName}
      remove={requestStore.getState().remove}
    />
  ));
  if (pending.length === 0) return secretCards.length > 0 ? <>{secretCards}</> : null;
  const questionCount = pending.reduce(
    (count, message) => count + message.asyncUserInput!.questions.length,
    0,
  );
  const pendingLabel = t("chat:asyncUserInput_pending", { count: questionCount });
  const dismiss = (ids: readonly MessageId[]) => {
    if (!onDismiss) return;
    const store = useAsyncUserInputDraftStore.getState();
    const keys = ids.map((id) => asyncQuestionDraftKey(threadId, id));
    if (!store.claimDismissal(keys)) return;
    setDismissError(null);
    void settleAttempt(
      () => onDismiss(ids),
      (cause) =>
        setDismissError(
          cause instanceof Error ? cause.message : t("chat:asyncUserInput_ignoreFailed"),
        ),
      () => store.releaseDismissal(keys),
    );
  };
  return (
    <>
      {secretCards}
      <Collapsible className="mb-2 rounded-xl border border-amber-500/30 bg-amber-500/5">
        <div className="flex items-center">
          <CollapsibleTrigger
            aria-label={pendingLabel}
            className="group flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-ui"
          >
            <CircleQuestionIcon
              className="size-4 shrink-0 text-amber-600 dark:text-amber-300"
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 wrap-anywhere" role="status" aria-live="polite">
              {pendingLabel}
            </span>
            <ChevronDownIcon
              className="size-3.5 shrink-0 group-aria-expanded:rotate-180"
              aria-hidden="true"
            />
          </CollapsibleTrigger>
          {onDismiss && (
            <Button
              variant="ghost"
              size="xs"
              className="mr-2"
              disabled={busy}
              onClick={() => dismiss(pending.map((message) => message.id))}
            >
              {t("chat:asyncUserInput_ignoreAll")}
            </Button>
          )}
        </div>
        {dismissError && (
          <p role="alert" className="px-3 pb-2 text-ui-sm wrap-anywhere text-destructive">
            {dismissError}
          </p>
        )}
        <CollapsiblePanel keepMounted>
          <div className="max-h-[40vh] overflow-y-auto overscroll-contain px-3 pb-2">
            {pending.map((message) => (
              <AsyncUserInputCard
                key={message.id}
                draftKey={asyncQuestionDraftKey(threadId, message.id)}
                messageId={message.id}
                input={message.asyncUserInput!}
                onRespond={onRespond}
                onDismiss={onDismiss ? () => dismiss([message.id]) : undefined}
                defaultOpen={pending.length === 1}
              />
            ))}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </>
  );
}
