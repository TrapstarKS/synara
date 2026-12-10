// FILE: EnvironmentPeerListSections.tsx
// Purpose: Environment panel sections for a thread that lives on another paired computer
//          ("peer"). That chat has no right dock, so the lists the dock would open (Subagents,
//          Background tasks, Images) render inline, collapsible, with the same list components
//          and the peer's own data. Stop and send-to-background are relayed to the computer that
//          owns the thread, like the same controls of a local chat.
// Layer: Environment panel UI

import type { EnvironmentId, ThreadId } from "@synara/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import { useNowMs } from "~/hooks/useNowMs";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";

import { BackgroundTasksList } from "../BackgroundTasksDockPane";
import { ThreadImagesPanel } from "../ImagesPanel";
import { SubagentsList } from "../SubagentsDockPane";
import { useStopBackgroundTask, useThreadBackgroundTasks } from "../useThreadBackgroundTasks";
import { useSubagentRunControls } from "../useSubagentRunControls";
import { useThreadSubagentRoster } from "../useSubagentStripSource";
import { countBackgroundTasks } from "../backgroundTaskRow.logic";
import { EnvironmentCollapsibleSection, EnvironmentSectionDivider } from "./EnvironmentRow";
import {
  describeEnvironmentSubagentRoster,
  type EnvironmentSubagentRoster,
} from "./EnvironmentSubagentsSection.logic";

// The panel scrolls as one column, so an embedded list never owns a scroll area.
const EMBEDDED_LIST_CLASS_NAME = "flex w-full min-w-0 flex-col gap-0.5";
const BACKGROUND_TASKS_TIME_REFRESH_MS = 60_000;

/** Opens a thread of the peer computer in this window's chat route for it. */
export function useOpenPeerThread(
  environmentId: EnvironmentId | null,
): (threadId: ThreadId) => void {
  const navigate = useNavigate();
  return useCallback(
    (threadId: ThreadId) => {
      if (!environmentId) return;
      void navigate({
        to: "/computers/$environmentId/$threadId",
        params: { environmentId, threadId },
      });
    },
    [environmentId, navigate],
  );
}

/** "Subagents · 2 running, Done · 1" with the full list (status, model, effort, tool, tokens). */
export function EnvironmentPeerSubagentsSection({
  threadId,
  onOpenThread,
}: {
  readonly threadId: ThreadId;
  /** Opens a subagent's thread in the peer's chat route (the panel also closes itself). */
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const { t } = useTranslation();
  const { roster, source } = useThreadSubagentRoster(threadId);
  const { backgroundSubagent, stopSubagent } = useSubagentRunControls(source.stripSourceThreadId);
  const hasLive = roster.active.length > 0;
  const hasSettledClock = roster.previous.some((item) => item.settledAt !== null);
  const nowMs = useNowMs(hasLive || hasSettledClock, hasLive ? 1_000 : 60_000);
  const total = roster.active.length + roster.previous.length;
  if (total === 0) return null;

  return (
    <>
      <EnvironmentSectionDivider />
      <div data-testid="environment-peer-subagents-section">
        <EnvironmentCollapsibleSection label={subagentsLabel(roster, t("chat:subagents"), t)}>
          <SubagentsList
            roster={roster}
            parent={source.subagentParentRow}
            nowMs={nowMs}
            onOpen={onOpenThread}
            onBackground={(item) => void backgroundSubagent(item)}
            onStop={(item) => void stopSubagent(item)}
            className={cn(EMBEDDED_LIST_CLASS_NAME, "pb-1")}
          />
        </EnvironmentCollapsibleSection>
      </div>
    </>
  );
}

function subagentsLabel(
  roster: EnvironmentSubagentRoster,
  title: string,
  translate: ReturnType<typeof useTranslation>["t"],
): string {
  const { label, doneLabel } = describeEnvironmentSubagentRoster(roster, translate);
  return [title, [label, doneLabel].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
}

/** The peer thread's background tasks, listed inline; Stop is relayed to the owner. */
export function EnvironmentPeerBackgroundTasksSection({
  threadId,
}: {
  readonly threadId: ThreadId;
}) {
  const { t } = useTranslation();
  const tasks = useThreadBackgroundTasks(threadId);
  const stopBackgroundTask = useStopBackgroundTask(threadId);
  const nowMs = useNowMs(tasks.length > 0, BACKGROUND_TASKS_TIME_REFRESH_MS);
  if (tasks.length === 0) return null;
  const counts = countBackgroundTasks(tasks);
  const summary =
    counts.running > 0
      ? t("chat:backgroundTasksRunning", { count: counts.running })
      : t("chat:done2", { value0: counts.settled });

  return (
    <>
      <EnvironmentSectionDivider />
      <div data-testid="environment-peer-background-tasks-section">
        <EnvironmentCollapsibleSection
          label={`${t("chat:backgroundTasks")} · ${summary}`}
          defaultOpen={counts.running > 0}
        >
          <BackgroundTasksList
            tasks={tasks}
            nowMs={nowMs}
            onStop={stopBackgroundTask}
            className={cn(EMBEDDED_LIST_CLASS_NAME, "pb-1")}
          />
        </EnvironmentCollapsibleSection>
      </div>
    </>
  );
}

/** The peer thread's images, read through this computer's server, collapsed by default. */
export function EnvironmentPeerImagesSection({ threadId }: { readonly threadId: ThreadId }) {
  return (
    <>
      <EnvironmentSectionDivider />
      <div data-testid="environment-peer-images-section">
        <EnvironmentCollapsibleSection label="Images" defaultOpen={false}>
          <div className="max-h-96 overflow-y-auto">
            <ThreadImagesPanel threadId={threadId} cwd={null} />
          </div>
        </EnvironmentCollapsibleSection>
      </div>
    </>
  );
}
