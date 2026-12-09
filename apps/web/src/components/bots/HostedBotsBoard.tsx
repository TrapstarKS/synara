// FILE: HostedBotsBoard.tsx
// Purpose: The Bots board: hosted workspace tasks grouped into Needs you / Running / Waiting /
//          Done, each row with its status and its actions: open the task in agentes.chat
//          outside Synara (when the workspace gave a link) and copy its link or ID. One action
//          is a plain button; more go in a menu. Approving and answering happen only there.
// Layer: Bots UI component
// Exports: HostedBotsBoard, HostedBotsTaskRow

import type { HostedBotsTask } from "@synara/contracts";

import { StatusChip } from "~/components/ui/status-chip";
import { useCopyWithToasts } from "~/hooks/useCopyToClipboard";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";
import { ensureNativeApi } from "~/nativeApi";
import { ELEVATED_HOVER_SURFACE_CLASS_NAME } from "../../surfaceStyles";
import { TASK_META_TONE_CLASS } from "../tasks/TaskCardPrimitives";
import {
  buildHostedBotsBoardSections,
  type HostedBotsTaskActionId,
  hostedBotsTaskRowActions,
  hostedBotsTaskStatusPresentation,
} from "./hostedBotsBoard.logic";
import { HostedBotsRowActions } from "./HostedBotsRowActions";

export function HostedBotsBoard({
  tasks,
  className,
}: {
  tasks: readonly HostedBotsTask[];
  className?: string;
}) {
  const { t } = useTranslation();
  const title = t("bots:hostedTasks");
  const sections = buildHostedBotsBoardSections(tasks, t);

  return (
    <section
      data-slot="hosted-bots-board"
      aria-label={title}
      className={cn("rounded-2xl border border-border/70 bg-background/45 p-4", className)}
    >
      <h2 className="text-ui font-medium">{title}</h2>
      {sections.length === 0 ? (
        <p className="mt-2 text-ui-sm text-muted-foreground">{t("bots:hostedOverviewEmpty")}</p>
      ) : (
        <div className="mt-3 flex flex-col gap-4">
          {sections.map((section) => (
            <section
              key={section.key}
              data-section={section.key}
              aria-label={section.label}
              className="flex flex-col gap-1"
            >
              <h3 className="px-3 text-ui-sm font-medium text-muted-foreground">
                {section.label}
                <span className="ms-1.5 tabular-nums">{section.rows.length}</span>
              </h3>
              <div role="list" className="flex flex-col">
                {section.rows.map((task) => (
                  <HostedBotsTaskRow key={task.id} task={task} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}

/** One task row; the agent detail hides the agent name, which the whole pane already names. */
export function HostedBotsTaskRow({
  task,
  showAgent = true,
}: {
  task: HostedBotsTask;
  showAgent?: boolean;
}) {
  const { t } = useTranslation();
  const status = hostedBotsTaskStatusPresentation(task.status, t);
  const copy = useCopyWithToasts();
  const actions = hostedBotsTaskRowActions(task, t);

  const onSelect = (id: HostedBotsTaskActionId) => {
    const url = task.url;
    switch (id) {
      case "open":
        if (url) void ensureNativeApi().shell.openExternal(url);
        return;
      case "copy-link":
        if (url) {
          copy(url, {
            successTitle: t("bots:hostedRowLinkCopied"),
            successDescription: url,
            errorTitle: t("bots:hostedRowCopyFailed"),
          });
        }
        return;
      case "copy-id":
        copy(task.id, {
          successTitle: t("bots:hostedRowTaskIdCopied"),
          successDescription: task.id,
          errorTitle: t("bots:hostedRowCopyFailed"),
        });
        return;
      case "copy":
        return;
    }
  };

  // Workspace text is untrusted: rendered as plain text nodes only, never as HTML.
  return (
    <div
      role="listitem"
      className={cn(
        "flex min-h-10.5 items-center gap-3 rounded-xl px-3 transition-colors",
        ELEVATED_HOVER_SURFACE_CLASS_NAME,
      )}
    >
      <div className="flex min-w-0 flex-1 items-baseline gap-2.5 py-2.5">
        <span className="min-w-0 truncate text-ui">{task.title}</span>
        {showAgent && task.agentName ? (
          <span className="max-w-40 shrink-0 truncate text-ui-sm text-muted-foreground">
            {task.agentName}
          </span>
        ) : null}
      </div>
      <StatusChip
        pulse={status.live}
        className={cn("max-w-48 shrink-0", TASK_META_TONE_CLASS[status.tone])}
      >
        <span className="truncate">{status.label}</span>
      </StatusChip>
      <HostedBotsRowActions
        items={actions}
        menuLabel={t("bots:hostedRowActionsNamed", { value0: task.title })}
        singleActionLabel={(item) =>
          item.id === "copy-id"
            ? t("bots:hostedRowCopyTaskIdNamed", { value0: task.title })
            : item.label
        }
        onSelect={onSelect}
      />
    </div>
  );
}
