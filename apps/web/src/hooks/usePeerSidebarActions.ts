// FILE: usePeerSidebarActions.ts
// Purpose: The sidebar's thread actions for rows that belong to a paired computer: the same
//          menu as a local thread (minus what only works on this computer), run on the owning
//          computer through the relay. The sidebar sends a peer row's action here and keeps
//          local rows on its own paths.
// Layer: Web hook

import type { ThreadId } from "@synara/contracts";
import { useCallback, useMemo } from "react";

import { useTranslation } from "~/i18n";
import { canSnoozeSidebarThread, type ThreadStatusPill } from "../components/Sidebar.logic";
import { toastManager } from "../components/ui/toast";
import { buildPeerThreadContextMenuItems } from "../lib/peers/peerThreadMenu";
import {
  archivePeerThread,
  confirmPeerAction,
  deletePeerThread,
  markPeerThreadSeen,
  markPeerThreadUnread,
  unarchivePeerThread,
  updatePeerThreadMeta,
  type PeerThreadTarget,
} from "../lib/peers/peerThreadActions";
import type { PeerActivityRows } from "../lib/peers/peerSidebar";
import {
  formatSnoozeDeadline,
  resolveSnoozeDeadline,
  SNOOZE_PRESETS,
  type SnoozeDuration,
} from "../lib/threadSnooze";
import { showUndoToast } from "../lib/threadUndoToast";
import { randomUUID } from "../lib/utils";
import { readNativeApi } from "../nativeApi";
import type { SidebarThreadSummary } from "../types";

function errorDescription(error: unknown): string | undefined {
  return error instanceof Error ? error.message : undefined;
}

export interface PeerSidebarActions {
  /** Whether a (scoped) thread id belongs to a paired computer. */
  readonly isPeerThread: (threadId: ThreadId) => boolean;
  readonly threadSummary: (threadId: ThreadId) => SidebarThreadSummary | null;
  readonly openContextMenu: (
    threadId: ThreadId,
    position: { x: number; y: number },
  ) => Promise<void>;
  readonly renameThread: (threadId: ThreadId, title: string) => Promise<void>;
  readonly toggleThreadPinned: (threadId: ThreadId) => void;
  readonly setThreadSettled: (threadId: ThreadId, settled: boolean) => void;
  readonly returnSnoozedThread: (threadId: ThreadId) => void;
  readonly archiveThread: (threadId: ThreadId) => Promise<void>;
  readonly markThreadRead: (threadId: ThreadId, readAt?: string) => void;
  readonly snoozeThread: (threadId: ThreadId, duration: SnoozeDuration) => void;
}

export function usePeerSidebarActions(input: {
  readonly peerActivity: PeerActivityRows;
  readonly resolveThreadStatus: (thread: SidebarThreadSummary) => ThreadStatusPill | null;
  readonly dismissThreadStatus: (threadId: ThreadId, statusKey: string | null | undefined) => void;
  readonly clearDismissedThreadStatus: (threadId: ThreadId) => void;
  readonly copyThreadId: (threadId: string) => void;
  readonly confirmThreadArchive: boolean;
  readonly confirmThreadDelete: boolean;
  readonly openRenameDialog: (threadId: ThreadId) => void;
  readonly openSnoozeDialog: (threadId: ThreadId) => void;
  /** Called after a peer thread was archived or deleted, so the caller can leave its chat. */
  readonly onThreadClosed: (target: PeerThreadTarget) => void;
}): PeerSidebarActions {
  const { t } = useTranslation();
  const {
    peerActivity,
    resolveThreadStatus,
    dismissThreadStatus,
    clearDismissedThreadStatus,
    copyThreadId,
    confirmThreadArchive,
    confirmThreadDelete,
    openRenameDialog,
    openSnoozeDialog,
    onThreadClosed,
  } = input;

  const lookup = useCallback(
    (threadId: ThreadId) => {
      const peer = peerActivity.peerById.get(threadId);
      const thread = peerActivity.threadById.get(threadId);
      if (!peer || !thread) return null;
      const target: PeerThreadTarget = {
        environmentId: peer.environmentId,
        threadId: peer.threadId,
      };
      return { target, thread };
    },
    [peerActivity],
  );
  const isPeerThread = useCallback(
    (threadId: ThreadId) => peerActivity.peerById.has(threadId),
    [peerActivity],
  );
  const threadSummary = useCallback(
    (threadId: ThreadId) => peerActivity.threadById.get(threadId) ?? null,
    [peerActivity],
  );

  const setSnoozedUntil = useCallback(
    async (target: PeerThreadTarget, snoozedUntil: string | null): Promise<boolean> => {
      try {
        await updatePeerThreadMeta(target, { snoozedUntil });
        return true;
      } catch (error) {
        toastManager.add({
          type: "error",
          title: t(
            snoozedUntil === null ? "common:unableToReturnThread" : "common:unableToSnoozeThread",
          ),
          description: errorDescription(error),
        });
        return false;
      }
    },
    [t],
  );

  const snoozeThread = useCallback(
    (threadId: ThreadId, duration: SnoozeDuration) => {
      const entry = lookup(threadId);
      if (!entry) return;
      const deadline = resolveSnoozeDeadline(duration, Date.now()).toISOString();
      const previous = entry.thread.snoozedUntil ?? null;
      void setSnoozedUntil(entry.target, deadline).then((confirmed) => {
        if (!confirmed) return;
        showUndoToast(`snooze-undo:${threadId}:${randomUUID()}`, {
          message: t("workspace:snoozedUntil", { value0: formatSnoozeDeadline(deadline) }),
          onUndo: () => setSnoozedUntil(entry.target, previous),
        });
      });
    },
    [lookup, setSnoozedUntil, t],
  );

  const returnSnoozedThread = useCallback(
    (threadId: ThreadId) => {
      const entry = lookup(threadId);
      if (entry) void setSnoozedUntil(entry.target, null);
    },
    [lookup, setSnoozedUntil],
  );

  const toggleThreadPinned = useCallback(
    (threadId: ThreadId) => {
      const entry = lookup(threadId);
      if (!entry) return;
      const wasPinned = entry.thread.isPinned === true;
      void updatePeerThreadMeta(entry.target, { isPinned: !wasPinned }).catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: wasPinned
            ? t("common:toast_unableToUnpinThread")
            : t("common:toast_unableToPinThread"),
          description: errorDescription(error),
        });
      });
    },
    [lookup, t],
  );

  const setThreadSettled = useCallback(
    (threadId: ThreadId, settled: boolean) => {
      const entry = lookup(threadId);
      if (!entry) return;
      const update = async (next: boolean): Promise<boolean> => {
        try {
          await updatePeerThreadMeta(entry.target, { isSettled: next });
          return true;
        } catch (error) {
          toastManager.add({
            type: "error",
            title: next ? t("workspace:unableToMarkThreadAsDone") : t("workspace:unableToUndoDone"),
            description: errorDescription(error),
          });
          return false;
        }
      };
      void update(settled).then((confirmed) => {
        if (!confirmed || !settled) return;
        showUndoToast(`done-undo:${threadId}:${randomUUID()}`, {
          message: t("workspace:markedAsDone"),
          onUndo: () => update(false),
        });
      });
    },
    [lookup, t],
  );

  const markThreadRead = useCallback(
    (threadId: ThreadId, readAt?: string) => {
      const entry = lookup(threadId);
      if (entry) markPeerThreadSeen(entry.target, readAt);
    },
    [lookup],
  );

  const archiveThread = useCallback(
    async (threadId: ThreadId) => {
      const entry = lookup(threadId);
      if (!entry) return;
      try {
        await archivePeerThread(entry.target);
      } catch (error) {
        toastManager.add({
          type: "error",
          title: t("workspace:toast_couldNotArchiveThread"),
          description: errorDescription(error) ?? t("workspace:toast_unableToArchiveThread"),
        });
        return;
      }
      onThreadClosed(entry.target);
      showUndoToast(`archive-undo:${threadId}:${randomUUID()}`, {
        message: t("workspace:toast_threadArchived"),
        onUndo: async () => {
          try {
            await unarchivePeerThread(entry.target);
            return true;
          } catch (error) {
            toastManager.add({
              type: "error",
              title: t("settings:archived_couldNotRestore"),
              description: errorDescription(error),
            });
            return false;
          }
        },
      });
    },
    [lookup, onThreadClosed, t],
  );

  const confirmAndArchiveThread = useCallback(
    async (threadId: ThreadId) => {
      const entry = lookup(threadId);
      if (!entry) return;
      if (confirmThreadArchive) {
        const confirmed = await confirmPeerAction(
          [
            t("workspace:archiveThread", { value0: entry.thread.title }),
            t("workspace:confirmation_bulkArchiveDescription"),
          ].join("\n"),
        );
        if (!confirmed) return;
      }
      await archiveThread(threadId);
    },
    [archiveThread, confirmThreadArchive, lookup, t],
  );

  const confirmAndDeleteThread = useCallback(
    async (threadId: ThreadId) => {
      const entry = lookup(threadId);
      if (!entry) return;
      if (confirmThreadDelete) {
        const confirmed = await confirmPeerAction(
          [
            t("workspace:deleteThread", { value0: entry.thread.title }),
            t("common:thisPermanentlyClearsConversationHistoryForThisThread"),
          ].join("\n"),
        );
        if (!confirmed) return;
      }
      try {
        await deletePeerThread(entry.target);
      } catch (error) {
        toastManager.add({
          type: "error",
          title: t("workspace:toast_failedToDeleteThreads"),
          description: errorDescription(error),
        });
        return;
      }
      onThreadClosed(entry.target);
    },
    [confirmThreadDelete, lookup, onThreadClosed, t],
  );

  const openContextMenu = useCallback(
    async (threadId: ThreadId, position: { x: number; y: number }) => {
      const api = readNativeApi();
      const entry = lookup(threadId);
      if (!api || !entry) return;
      const { target, thread } = entry;
      const status = resolveThreadStatus(thread);
      const hubThreadIds = peerActivity.hubThreadIds;
      const items = buildPeerThreadContextMenuItems({
        thread,
        isPinned: thread.isPinned === true,
        isAutoArchiveDisabled: (thread.autoArchiveDisabledAt ?? null) !== null,
        canClearNotification: status?.dismissible === true,
        // A Hub's threads, workers and subagents are not snoozed, as on this computer.
        canSnooze: canSnoozeSidebarThread({
          thread,
          groupProjectIds: new Set(),
          summariesByProjectId: new Map(),
          coordinatorThreadIds: hubThreadIds,
          membersLoaded: true,
        }),
        t,
      });
      const clicked = await api.contextMenu.show(items, position);
      switch (clicked) {
        case null:
          return;
        case "rename":
          openRenameDialog(threadId);
          return;
        case "toggle-pin":
          toggleThreadPinned(threadId);
          return;
        case "toggle-auto-archive":
          await updatePeerThreadMeta(target, {
            isAutoArchiveDisabled: (thread.autoArchiveDisabledAt ?? null) === null,
          }).catch((error: unknown) => {
            toastManager.add({
              type: "error",
              title: t("workspace:toast_couldNotChangeAutoArchive"),
              description: errorDescription(error),
            });
          });
          return;
        case "clear-notification":
          if (status?.label === "Completed") {
            markPeerThreadSeen(target, thread.latestTurn?.completedAt ?? undefined);
          } else if (status?.label === "Reminder") {
            markPeerThreadSeen(target, thread.snoozeReminderAt ?? undefined);
          } else if (status?.dismissalKey) {
            // Cleared here and on the computer that owns the thread, so both agree.
            dismissThreadStatus(threadId, status.dismissalKey);
            markPeerThreadSeen(target, undefined, { dismissedStatusKey: status.dismissalKey });
          }
          return;
        case "mark-unread":
          clearDismissedThreadStatus(threadId);
          markPeerThreadUnread(target);
          return;
        case "snooze-cancel":
          await setSnoozedUntil(target, null);
          return;
        case "snooze-custom":
          openSnoozeDialog(threadId);
          return;
        case "copy-thread-id":
          copyThreadId(target.threadId);
          return;
        case "archive":
          await confirmAndArchiveThread(threadId);
          return;
        case "delete":
          await confirmAndDeleteThread(threadId);
          return;
        default: {
          const preset = SNOOZE_PRESETS.find((candidate) => candidate.id === clicked);
          if (preset) snoozeThread(threadId, preset.duration);
        }
      }
    },
    [
      clearDismissedThreadStatus,
      confirmAndArchiveThread,
      confirmAndDeleteThread,
      copyThreadId,
      dismissThreadStatus,
      lookup,
      openRenameDialog,
      openSnoozeDialog,
      peerActivity.hubThreadIds,
      resolveThreadStatus,
      setSnoozedUntil,
      snoozeThread,
      t,
      toggleThreadPinned,
    ],
  );

  const renameThread = useCallback(
    async (threadId: ThreadId, title: string) => {
      const entry = lookup(threadId);
      if (!entry) return;
      const trimmed = title.trim();
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: t("chat:toast_threadTitleCannotBeEmpty") });
        return;
      }
      if (trimmed === entry.thread.title) return;
      try {
        await updatePeerThreadMeta(entry.target, { title: trimmed });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: t("chat:toast_failedToRenameThread"),
          description: errorDescription(error) ?? t("common:proposedPlan_unknownError"),
        });
      }
    },
    [lookup, t],
  );

  return useMemo(
    () => ({
      isPeerThread,
      threadSummary,
      openContextMenu,
      renameThread,
      toggleThreadPinned,
      setThreadSettled,
      returnSnoozedThread,
      archiveThread,
      markThreadRead,
      snoozeThread,
    }),
    [
      archiveThread,
      isPeerThread,
      markThreadRead,
      openContextMenu,
      renameThread,
      returnSnoozedThread,
      setThreadSettled,
      snoozeThread,
      threadSummary,
      toggleThreadPinned,
    ],
  );
}
