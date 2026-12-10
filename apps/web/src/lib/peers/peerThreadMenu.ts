// FILE: peerThreadMenu.ts
// Purpose: The right-click menu of a thread that lives on a paired computer. Same labels, icons,
//          snooze presets and group rows as this computer's own thread menu; each action runs on
//          the owning computer (see peerThreadActions.ts). Rows that only make sense on this
//          computer are left out, and `PEER_THREAD_MENU_OMITTED` names them.
// Layer: Peer sidebar logic (pure)

import type { ContextMenuItem } from "@synara/contracts";

import { contextMenuGroup } from "../contextMenuGroup";
import { THREAD_CONTEXT_MENU_ICONS } from "../contextMenuIcons";
import { pinActionLabel } from "../pin";
import { SNOOZE_PRESETS } from "../threadSnooze";

/**
 * Entries of the local thread menu a peer's thread does not get, and why.
 * - Open path in terminal, Copy path: the path is on the other computer.
 * - Handoff (provider and remote), Fork: they start a thread through this computer's providers
 *   and paths.
 * - Hub (continue as / move to a Hub): the relay does not carry `projectAgent` writes.
 */
export const PEER_THREAD_MENU_OMITTED = [
  "open-path-in-terminal",
  "copy-path",
  "handoff",
  "remote-handoff",
  "fork",
  "hub",
] as const;

export type PeerThreadMenuAction =
  | "rename"
  | "toggle-pin"
  | "toggle-auto-archive"
  | "clear-notification"
  | "mark-unread"
  | "snooze"
  | "snooze-cancel"
  | "snooze-custom"
  | (typeof SNOOZE_PRESETS)[number]["id"]
  | "copy-thread-id"
  | "archive"
  | "delete";

export interface PeerThreadMenuInput {
  readonly thread: {
    readonly parentThreadId?: string | null | undefined;
    readonly snoozedUntil?: string | null | undefined;
  };
  readonly isPinned: boolean;
  readonly isAutoArchiveDisabled: boolean;
  /** The thread's status is a notification the user can clear. */
  readonly canClearNotification: boolean;
  /** Same rule as local threads: not a subagent, Hub member or sidechat. */
  readonly canSnooze: boolean;
  readonly t: (key: string) => string;
}

export function buildPeerThreadContextMenuItems(
  input: PeerThreadMenuInput,
): ContextMenuItem<PeerThreadMenuAction>[] {
  const { t, thread } = input;
  const isSnoozed = thread.snoozedUntil != null;
  const isSubagent = Boolean(thread.parentThreadId);
  return [
    {
      id: "rename",
      label: t("workspace:contextMenu_renameThread"),
      icon: THREAD_CONTEXT_MENU_ICONS.rename,
    },
    {
      id: "toggle-pin",
      label: pinActionLabel("thread", input.isPinned),
      icon: THREAD_CONTEXT_MENU_ICONS.pin,
    },
    // Subagents archive with their parent, so only top-level chats carry the override.
    ...(isSubagent
      ? []
      : [
          {
            id: "toggle-auto-archive" as const,
            label: input.isAutoArchiveDisabled
              ? t("workspace:contextMenu_allowAutoArchive")
              : t("workspace:contextMenu_neverAutoArchive"),
            icon: THREAD_CONTEXT_MENU_ICONS.archive,
          },
        ]),
    ...(input.canClearNotification
      ? [
          {
            id: "clear-notification" as const,
            label: t("workspace:contextMenu_clearNotification"),
            icon: THREAD_CONTEXT_MENU_ICONS.clearNotification,
          },
        ]
      : []),
    {
      id: "mark-unread",
      label: t("workspace:markUnread"),
      icon: THREAD_CONTEXT_MENU_ICONS.markUnread,
    },
    ...(input.canSnooze
      ? [
          ...(isSnoozed
            ? [
                {
                  id: "snooze-cancel" as const,
                  label: t("workspace:returnNow"),
                  icon: THREAD_CONTEXT_MENU_ICONS.snooze,
                  separatorBefore: true,
                },
              ]
            : []),
          ...contextMenuGroup<PeerThreadMenuAction>(
            {
              id: "snooze",
              label: isSnoozed ? t("workspace:reschedule") : t("workspace:snooze"),
              icon: THREAD_CONTEXT_MENU_ICONS.snooze,
              separatorBefore: !isSnoozed,
            },
            [
              ...SNOOZE_PRESETS.map((preset) => ({
                id: preset.id,
                label: t(preset.labelKey),
                icon: THREAD_CONTEXT_MENU_ICONS.snooze,
              })),
              {
                id: "snooze-custom" as const,
                label: t("workspace:pickDateTime"),
                icon: THREAD_CONTEXT_MENU_ICONS.snooze,
              },
            ],
          ),
        ]
      : []),
    {
      id: "copy-thread-id",
      label: t("workspace:copyThreadID"),
      icon: THREAD_CONTEXT_MENU_ICONS.copy,
      separatorBefore: true,
    },
    // Subagent threads are archived and restored through their parent.
    ...(isSubagent
      ? []
      : [
          {
            id: "archive" as const,
            label: t("workspace:detail_archive"),
            icon: THREAD_CONTEXT_MENU_ICONS.archive,
            separatorBefore: true,
          },
        ]),
    {
      id: "delete",
      label: t("computer:detail_delete"),
      icon: THREAD_CONTEXT_MENU_ICONS.delete,
      destructive: true,
      ...(isSubagent ? { separatorBefore: true } : {}),
    },
  ];
}
