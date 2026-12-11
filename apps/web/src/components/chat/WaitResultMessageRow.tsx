// FILE: WaitResultMessageRow.tsx
// Purpose: One muted transcript row for a Synara wait delivery ("Synara child thread
//          update" / thread wait results) instead of a full user bubble: how many delegated
//          threads finished and their titles, expandable to each thread's state and the
//          exact text the agent received.
// Layer: Chat UI (rendered by MessagesTimeline)
// Exports: WaitResultMessageRow

import { ThreadId } from "@synara/contracts";
import { useId, useMemo, useState } from "react";

import { useTranslation } from "~/i18n";
import { BotIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { MUTED_LABEL_TEXT_CLASS_NAME } from "~/surfaceStyles";

import { DisclosureChevron } from "../ui/DisclosureChevron";
import { DisclosureRegion } from "../ui/DisclosureRegion";
import { DelegatedThreadStatusMark, useDelegatedThreadCountsLabel } from "./DelegatedThreads";
import { parseWaitResultThreads, waitResultThreadStatus } from "./waitResultMessage.logic";

export function WaitResultMessageRow({
  messageId,
  text,
  onOpenThread,
}: {
  readonly messageId: string;
  readonly text: string;
  readonly onOpenThread?: ((threadId: ThreadId) => void) | undefined;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const threads = useMemo(() => parseWaitResultThreads(text), [text]);
  const statuses = threads.map((thread) => waitResultThreadStatus(thread.state));
  const countsLabel = useDelegatedThreadCountsLabel(statuses);
  const finished = threads.filter((thread) => thread.state !== null).length;
  const label =
    threads.length === 0
      ? t("chat:waitResult_update")
      : finished === threads.length
        ? t("chat:waitResult_finished", { count: finished })
        : t("chat:waitResult_partial", { finished, count: threads.length });
  const titles = threads.map((thread) => thread.title ?? thread.threadId).join(", ");

  return (
    <div className="flex w-full min-w-0 flex-col" data-wait-result-message-id={messageId}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "flex w-full min-w-0 items-center gap-1.5 text-left text-ui-sm hover:text-foreground",
          MUTED_LABEL_TEXT_CLASS_NAME,
        )}
      >
        <DisclosureChevron open={open} />
        <BotIcon aria-hidden className="size-3 shrink-0" />
        <span className="shrink-0">{label}</span>
        {countsLabel ? <span className="shrink-0">· {countsLabel}</span> : null}
        {titles ? <span className="min-w-0 truncate">· {titles}</span> : null}
      </button>
      <DisclosureRegion open={open}>
        <div id={panelId} className="flex flex-col gap-2 pt-2 pl-5">
          {threads.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {threads.map((thread, index) => (
                <li key={thread.threadId} className="flex min-w-0 items-center gap-2 text-ui-sm">
                  <DelegatedThreadStatusMark status={statuses[index] ?? null} size="sm" />
                  {onOpenThread ? (
                    <button
                      type="button"
                      className="min-w-0 truncate text-left underline decoration-foreground/30 underline-offset-2 hover:decoration-foreground/70"
                      onClick={() => onOpenThread(ThreadId.makeUnsafe(thread.threadId))}
                    >
                      {thread.title ?? thread.threadId}
                    </button>
                  ) : (
                    <span className="min-w-0 truncate">{thread.title ?? thread.threadId}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-col gap-1">
            <span className={cn("text-ui-xs", MUTED_LABEL_TEXT_CLASS_NAME)}>
              {t("chat:waitResult_sentToAgent")}
            </span>
            <p
              className={cn(
                "max-h-80 overflow-y-auto whitespace-pre-wrap break-words text-ui-xs",
                MUTED_LABEL_TEXT_CLASS_NAME,
              )}
            >
              {text}
            </p>
          </div>
        </div>
      </DisclosureRegion>
    </div>
  );
}
