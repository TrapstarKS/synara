// FILE: CompactAgentMessageRow.tsx
// Purpose: The muted, expandable transcript row that stands in for a long user turn Synara
//          wrote for the agent (a wait delivery, a Hub delegation): a one-line summary that
//          opens to optional details and the exact text the agent received.
// Layer: Chat UI (shared by WaitResultMessageRow and HubDelegationMessageRow)
// Exports: CompactAgentMessageRow

import { type ReactNode, useId, useState } from "react";

import { useTranslation } from "~/i18n";
import { BotIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { MUTED_LABEL_TEXT_CLASS_NAME } from "~/surfaceStyles";

import { DisclosureChevron } from "../ui/DisclosureChevron";
import { DisclosureRegion } from "../ui/DisclosureRegion";

export function CompactAgentMessageRow({
  summary,
  details,
  text,
  dataAttributes,
}: {
  /** The collapsed line after the chevron and bot mark; long parts should truncate. */
  readonly summary: ReactNode;
  /** Shown above the full text once the row is open. */
  readonly details?: ReactNode;
  /** The exact text the agent received. */
  readonly text: string;
  readonly dataAttributes?: Readonly<Record<`data-${string}`, string>>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const panelId = useId();

  return (
    <div className="flex w-full min-w-0 flex-col" {...dataAttributes}>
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
        {summary}
      </button>
      <DisclosureRegion open={open}>
        <div id={panelId} className="flex flex-col gap-2 pt-2 pl-5">
          {details}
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
