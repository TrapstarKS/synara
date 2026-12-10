// FILE: ThreadDetailHydrationState.tsx
// Purpose: Render the transcript placeholder while thread history syncs (or after it fails, or
//          while the peer computer that owns it is offline).
// Layer: Chat presentation
// Depends on: shared Spinner and Button primitives, DelayedLoaderFade.

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";

import { DelayedLoaderFade } from "./DelayedLoaderFade";
import { useTranslation } from "~/i18n";

export const ThreadDetailHydrationState = function ThreadDetailHydrationState({
  state,
  onRetry,
}: {
  state: "loading" | "failed" | "offline";
  onRetry: () => void;
}) {
  const { t } = useTranslation();

  if (state === "loading") {
    return (
      // Delayed like the chat mount loader: a snapshot that lands within a few frames
      // (a warm reconnect, a short thread) swaps in without flashing the spinner first.
      <DelayedLoaderFade>
        <div className="flex flex-col items-center gap-3 select-none">
          <Spinner
            aria-label={t("chat:loadingConversation")}
            className="size-5 text-[var(--color-text-foreground-tertiary)]"
          />
          <span className="text-ui leading-snug text-[var(--color-text-foreground-tertiary)]">
            {t("chat:loadingConversation")}
          </span>
        </div>
      </DelayedLoaderFade>
    );
  }
  if (state === "offline") {
    // Nothing to retry: the peer manager subscribes again once the computer is back online.
    return (
      <div className="flex flex-col items-center gap-3 select-none">
        <span className="text-ui leading-snug text-muted-foreground">
          {t("chat:peerComputerOfflineTranscript")}
        </span>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-3 select-none">
      <span className="text-ui leading-snug text-muted-foreground">
        {t("chat:thisConversationDidnTLoad")}
      </span>
      <Button onClick={onRetry} size="sm" variant="outline">
        {t("chat:profile_tryAgain")}
      </Button>
    </div>
  );
};
