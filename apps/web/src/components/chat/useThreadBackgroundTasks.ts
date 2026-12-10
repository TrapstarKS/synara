// FILE: useThreadBackgroundTasks.ts
// Purpose: Background tasks for the Environment summary and right-dock list,
//          plus Stop dispatch shared by the list and chats without Environment.
// Layer: Chat hooks
// Exports: useThreadBackgroundTasks, useStopBackgroundTask

import type { ThreadId } from "@synara/contracts";
import { useCallback, useMemo } from "react";

import { useTranslation } from "~/i18n";
import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { readEnvironmentDispatchCommand } from "~/lib/peers/environmentApi";
import { newCommandId } from "~/lib/utils";
import { createThreadSelector } from "../../storeSelectors";
import { deriveThreadBackgroundTasks, type WorkLogBackgroundTask } from "../../workLog";
import { toastManager } from "../ui/toast";
import { useChatScopedStore } from "./chatEnvironmentScope";

const EMPTY_BACKGROUND_TASKS: ReadonlyArray<WorkLogBackgroundTask> = [];

export function useThreadBackgroundTasks(
  threadId: ThreadId | null,
): ReadonlyArray<WorkLogBackgroundTask> {
  // A peer thread's activities live in that peer's store partition.
  const thread = useChatScopedStore(useMemo(() => createThreadSelector(threadId), [threadId]));
  const activities = thread?.activities;
  return useMemo(
    () => (activities ? deriveThreadBackgroundTasks(activities) : EMPTY_BACKGROUND_TASKS),
    [activities],
  );
}

// A rejected stop leaves the task running, so the failure is reported instead of swallowed.
// In a chat on a paired computer the stop is relayed to the owner, who owns the task.
export function useStopBackgroundTask(threadId: ThreadId | null): (taskId: string) => void {
  const { t } = useTranslation();
  const environmentApi = useEnvironmentApi();
  return useCallback(
    (taskId: string) => {
      const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
      if (!dispatchCommand || !threadId) return;
      void dispatchCommand({
        type: "thread.task.stop",
        commandId: newCommandId(),
        threadId,
        taskId,
        createdAt: new Date().toISOString(),
      }).catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: t("chat:couldNotStopTheBackgroundTask"),
          description: error instanceof Error ? error.message : t("chat:tryAgainInAMoment"),
        });
      });
    },
    [environmentApi, threadId, t],
  );
}
