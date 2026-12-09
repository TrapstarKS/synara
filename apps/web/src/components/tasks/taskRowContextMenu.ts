// FILE: taskRowContextMenu.ts
// Purpose: The native right-click menu of a task row — which actions it offers for a plain,
//          delegated, or finished to-do, and where it can move between missions. The row
//          wires each action id to its handler.
// Layer: Tasks UI logic
// Exports: buildTaskRowContextMenu, missionIdOfMenuAction, TaskRowMenuAction

import type { ContextMenuItem, TodoMission, TodoMissionId } from "@synara/contracts";
import { t } from "~/i18n";

import { contextMenuGroup } from "~/lib/contextMenuGroup";
import { THREAD_CONTEXT_MENU_ICONS } from "~/lib/contextMenuIcons";
import { missionMoveTargets } from "./tasks.logic";

const MOVE_TO_MISSION_PREFIX = "move-to-mission:";

export type TaskRowMenuAction =
  | "rename"
  | "open-chat"
  | "unlink-chat"
  | "delegate"
  | "toggle-done"
  | "delete"
  | "move-to-mission"
  | `${typeof MOVE_TO_MISSION_PREFIX}${string}`
  | "remove-from-mission";

/** The mission a "move to" action picked, or null for any other action. */
export function missionIdOfMenuAction(action: TaskRowMenuAction): TodoMissionId | null {
  return action.startsWith(MOVE_TO_MISSION_PREFIX)
    ? (action.slice(MOVE_TO_MISSION_PREFIX.length) as TodoMissionId)
    : null;
}

export function buildTaskRowContextMenu(
  input: {
    /** Linked to a chat that still exists. */
    isDelegated: boolean;
    isDone: boolean;
    /** False while a delegation is still starting, before its link has settled. */
    canUnlink: boolean;
    /** Has a chat link at all, even to a chat that was deleted. */
    hasLink: boolean;
    /** The missions it can move between; none on a server without missions. */
    missions?: readonly TodoMission[] | undefined;
    missionId?: TodoMissionId | null | undefined;
  },
  translate: typeof t = t,
): ContextMenuItem<TaskRowMenuAction>[] {
  const { isDelegated, isDone, hasLink, canUnlink } = input;
  const { destinations, canRemove } = missionMoveTargets(
    input.missions ?? [],
    input.missionId ?? null,
  );
  return [
    { id: "rename", label: translate("workspace:rename"), icon: THREAD_CONTEXT_MENU_ICONS.rename },
    ...(isDelegated
      ? [
          { id: "open-chat" as const, label: translate("common:openChat"), separatorBefore: true },
          ...(canUnlink
            ? [{ id: "unlink-chat" as const, label: translate("common:task_unlinkChat") }]
            : []),
        ]
      : [
          ...(isDone
            ? []
            : [
                {
                  id: "delegate" as const,
                  label: translate("common:task_delegate"),
                  separatorBefore: true,
                },
              ]),
          // A link to a chat that was deleted can still be cleared.
          ...(hasLink && canUnlink
            ? [
                {
                  id: "unlink-chat" as const,
                  label: translate("common:task_unlinkChat"),
                  separatorBefore: isDone,
                },
              ]
            : []),
        ]),
    // One row for every mission move; a lone destination stays a plain row.
    ...contextMenuGroup<TaskRowMenuAction>(
      {
        id: "move-to-mission",
        label: translate("common:task_moveToMission"),
        separatorBefore: true,
      },
      [
        ...destinations.map((mission) => ({
          id: `${MOVE_TO_MISSION_PREFIX}${mission.id}` as const,
          label: mission.title,
          standaloneLabel: translate("common:task_moveToMissionNamed", { value0: mission.title }),
        })),
        ...(canRemove
          ? [
              {
                id: "remove-from-mission" as const,
                label: translate("common:task_removeFromMission"),
                separatorBefore: destinations.length > 0,
              },
            ]
          : []),
      ],
    ),
    {
      id: "toggle-done",
      label: isDone ? translate("common:markAsNotDone") : translate("common:markAsDone"),
      separatorBefore: true,
    },
    {
      id: "delete",
      label: translate("computer:detail_delete"),
      icon: THREAD_CONTEXT_MENU_ICONS.delete,
      destructive: true,
      separatorBefore: true,
    },
  ];
}
