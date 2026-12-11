// FILE: WaitResultMessageRow.tsx
// Purpose: One muted transcript row for a Synara wait delivery ("Synara child thread
//          update" / thread wait results) instead of a full user bubble: how many delegated
//          threads finished (live, once this computer has the thread) and their titles,
//          expandable to each thread's state and the exact text the agent received.
// Layer: Chat UI (rendered by MessagesTimeline; the row shell is CompactAgentMessageRow)
// Exports: WaitResultMessageRow

import { ThreadId } from "@synara/contracts";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import { useTranslation } from "~/i18n";
import { isDelegatedThreadActive, resolveDelegatedThreadStatus } from "~/lib/delegatedThreads";
import { useStore } from "~/store";

import { CompactAgentMessageRow } from "./CompactAgentMessageRow";
import { DelegatedThreadStatusMark, useDelegatedThreadCountsLabel } from "./DelegatedThreads";
import { currentWaitResultThreadStatus, parseWaitResultThreads } from "./waitResultMessage.logic";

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
  const threads = useMemo(() => parseWaitResultThreads(text), [text]);
  // The delivery is a snapshot; the marks and counts follow each thread's live state.
  const liveStatuses = useStore(
    useShallow((state) =>
      threads.map((thread) =>
        resolveDelegatedThreadStatus(state.sidebarThreadSummaryById[thread.threadId]),
      ),
    ),
  );
  const statuses = threads.map((thread, index) =>
    currentWaitResultThreadStatus(thread.state, liveStatuses[index] ?? null),
  );
  const countsLabel = useDelegatedThreadCountsLabel(statuses);
  const finished = statuses.filter((status) => !isDelegatedThreadActive(status)).length;
  const label =
    threads.length === 0
      ? t("chat:waitResult_update")
      : finished === threads.length
        ? t("chat:waitResult_finished", { count: finished })
        : t("chat:waitResult_partial", { finished, count: threads.length });
  const titles = threads.map((thread) => thread.title ?? thread.threadId).join(", ");

  return (
    <CompactAgentMessageRow
      dataAttributes={{ "data-wait-result-message-id": messageId }}
      text={text}
      summary={
        <>
          <span className="shrink-0">{label}</span>
          {countsLabel ? <span className="shrink-0">· {countsLabel}</span> : null}
          {titles ? <span className="min-w-0 truncate">· {titles}</span> : null}
        </>
      }
      details={
        threads.length > 0 ? (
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
        ) : null
      }
    />
  );
}
