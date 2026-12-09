// FILE: hostedBotsBoard.logic.ts
// Purpose: Groups hosted workspace tasks into the Bots board sections and picks each status's
//          label and tone.
// Layer: web UI logic (pure, no React)
// Exports: HostedBotsSectionKey, HOSTED_BOTS_SECTION_BY_STATUS, buildHostedBotsBoardSections,
//          hostedBotsTaskStatusPresentation, HostedBotsTaskActionId, hostedBotsTaskRowActions

import type { ContextMenuItem, HostedBotsTask, HostedBotsTaskStatus } from "@synara/contracts";

import { contextMenuGroup } from "~/lib/contextMenuGroup";
import { buildSections, type Section } from "~/lib/sections";
import type { TaskMetaTone } from "../tasks/tasks.logic";

export type HostedBotsSectionKey = "needs" | "running" | "waiting" | "done";

export const HOSTED_BOTS_SECTION_BY_STATUS: Record<HostedBotsTaskStatus, HostedBotsSectionKey> = {
  waiting_approval: "needs",
  waiting_input: "needs",
  still_running: "running",
  no_run: "waiting",
  unknown: "waiting",
  done: "done",
  failed: "done",
  canceled: "done",
};

const SECTION_ORDER: readonly HostedBotsSectionKey[] = ["needs", "running", "waiting", "done"];

const SECTION_LABEL_KEYS: Record<HostedBotsSectionKey, string> = {
  needs: "bots:hostedBoardNeedsYou",
  running: "bots:hostedBoardRunning",
  waiting: "bots:hostedBoardWaiting",
  done: "bots:hostedBoardDone",
};

const STATUS_PRESENTATION: Record<
  HostedBotsTaskStatus,
  { labelKey: string; tone: TaskMetaTone; live: boolean }
> = {
  waiting_approval: {
    labelKey: "bots:hostedTaskStatus_waiting_approval",
    tone: "attention",
    live: false,
  },
  waiting_input: {
    labelKey: "bots:hostedTaskStatus_waiting_input",
    tone: "attention",
    live: false,
  },
  still_running: { labelKey: "bots:hostedTaskStatus_still_running", tone: "strong", live: true },
  no_run: { labelKey: "bots:hostedTaskStatus_no_run", tone: "muted", live: false },
  unknown: { labelKey: "bots:hostedTaskStatus_unknown", tone: "muted", live: false },
  done: { labelKey: "bots:hostedTaskStatus_done", tone: "muted", live: false },
  failed: { labelKey: "bots:hostedTaskStatus_failed", tone: "failure", live: false },
  canceled: { labelKey: "bots:hostedTaskStatus_canceled", tone: "muted", live: false },
};

export function hostedBotsTaskStatusPresentation(
  status: HostedBotsTaskStatus,
  translate: (key: string) => string,
): { label: string; tone: TaskMetaTone; live: boolean } {
  const { labelKey, tone, live } = STATUS_PRESENTATION[status];
  return { label: translate(labelKey), tone, live };
}

/** Most recently touched first; tasks without timestamps go last, in input order. */
function compareTasks(left: HostedBotsTask, right: HostedBotsTask): number {
  const leftAt = left.updatedAt ?? left.createdAt;
  const rightAt = right.updatedAt ?? right.createdAt;
  if (leftAt === rightAt) return 0;
  if (leftAt === null) return 1;
  if (rightAt === null) return -1;
  return rightAt.localeCompare(leftAt);
}

export function buildHostedBotsBoardSections(
  tasks: readonly HostedBotsTask[],
  translate: (key: string) => string,
): Section<HostedBotsSectionKey, HostedBotsTask>[] {
  return buildSections({
    rows: tasks,
    sectionOf: (task) => HOSTED_BOTS_SECTION_BY_STATUS[task.status],
    order: SECTION_ORDER,
    labelOf: (key) => translate(SECTION_LABEL_KEYS[key]),
    compare: compareTasks,
  }).sections;
}

export type HostedBotsTaskActionId = "open" | "copy" | "copy-link" | "copy-id";

/**
 * The actions a board row offers. Opening and copying the link need the workspace link; the
 * task id is always copyable. Copy variants share one "Copy" row (a lone variant stays a plain
 * row), so a task without a link has exactly one action.
 */
export function hostedBotsTaskRowActions(
  task: HostedBotsTask,
  translate: (key: string) => string,
): ContextMenuItem<HostedBotsTaskActionId>[] {
  const copyLabel = translate("bots:hostedRowCopy");
  return [
    ...(task.url ? [{ id: "open" as const, label: translate("bots:hostedTaskOpenExternal") }] : []),
    ...contextMenuGroup<HostedBotsTaskActionId>({ id: "copy", label: copyLabel }, [
      ...(task.url
        ? [
            {
              id: "copy-link" as const,
              label: translate("bots:hostedRowCopyLink"),
              standaloneLabel: translate("bots:hostedRowCopyLinkStandalone"),
            },
          ]
        : []),
      {
        id: "copy-id",
        label: translate("bots:hostedRowCopyTaskId"),
        standaloneLabel: translate("bots:hostedRowCopyTaskIdStandalone"),
      },
    ]),
  ];
}
