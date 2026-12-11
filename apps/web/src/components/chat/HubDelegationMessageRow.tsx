// FILE: HubDelegationMessageRow.tsx
// Purpose: One muted transcript row for the Hub delegation a worker thread receives
//          ("Synara Hub delegation. …") instead of a full user bubble: "Hub delegation" and
//          the brief's first line, expandable to the coordinator brief and the exact text the
//          agent received.
// Layer: Chat UI (rendered by MessagesTimeline; the row shell is CompactAgentMessageRow)
// Exports: HubDelegationMessageRow

import { useMemo } from "react";

import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";
import { MUTED_LABEL_TEXT_CLASS_NAME } from "~/surfaceStyles";

import { CompactAgentMessageRow } from "./CompactAgentMessageRow";
import { hubDelegationTitle } from "./hubDelegationMessage.logic";

export function HubDelegationMessageRow({
  messageId,
  brief,
  text,
}: {
  readonly messageId: string;
  /** The coordinator brief inside `text` (hubDelegationBrief). */
  readonly brief: string;
  readonly text: string;
}) {
  const { t } = useTranslation();
  const title = useMemo(() => hubDelegationTitle(brief), [brief]);

  return (
    <CompactAgentMessageRow
      dataAttributes={{ "data-hub-delegation-message-id": messageId }}
      text={text}
      summary={
        <>
          <span className="shrink-0">{t("chat:hubDelegation_label")}</span>
          {title ? <span className="min-w-0 truncate">· {title}</span> : null}
        </>
      }
      details={
        <div className="flex flex-col gap-1">
          <span className={cn("text-ui-xs", MUTED_LABEL_TEXT_CLASS_NAME)}>
            {t("chat:hubDelegation_brief")}
          </span>
          <p className="whitespace-pre-wrap break-words text-ui-sm">{brief}</p>
        </div>
      }
    />
  );
}
