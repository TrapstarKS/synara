// FILE: useSubagentRunControls.ts
// Purpose: Per-run subagent controls (run in background, stop) shared by the composer
//          strip and the right-dock Subagents pane, so both dispatch through one seam.
// Layer: Chat hooks
// Exports: useSubagentRunControls

import type { ThreadId } from "@synara/contracts";
import { useCallback } from "react";

import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { readEnvironmentDispatchCommand } from "~/lib/peers/environmentApi";
import { newCommandId } from "~/lib/utils";
import { useStore } from "../../store";
import { selectEnvironmentState } from "../../storeState";
import { getThreadFromState } from "../../threadDerivation";

import { toastManager } from "../ui/toast";

import { localSubagentThreadId } from "../ChatView.selectors";
import { resolveChatPeerEnvironmentId } from "../ChatView.logic";
import type { ComposerSubagentStripItem } from "./ComposerSubagentStrip.logic";

type SubagentRunTarget = Pick<ComposerSubagentStripItem, "providerThreadId">;

// In a chat on a paired computer the commands go through the peer relay to the owner, whose
// provider runtime performs them, and the owning thread is read from that computer's partition.
export function useSubagentRunControls(stripSourceThreadId: ThreadId | null) {
  const environmentApi = useEnvironmentApi();
  const backgroundSubagent = useCallback(
    async (item: SubagentRunTarget) => {
      const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
      // The Task tool_use lives on the strip source thread (the parent while a
      // subagent thread is open), so route the command there.
      if (!dispatchCommand || !stripSourceThreadId) return;
      try {
        await dispatchCommand({
          type: "thread.task.background",
          commandId: newCommandId(),
          threadId: stripSourceThreadId,
          toolUseId: item.providerThreadId,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "Could not update the subagent",
          description:
            error instanceof Error ? error.message : "The subagent request failed. Try again.",
        });
      }
    },
    [environmentApi, stripSourceThreadId],
  );

  // Devin tasks can outlive the parent turn and use the existing task-stop command.
  // Other providers resolve the child through their targeted interrupt seam.
  // Target the canonical child id derived from the strip source thread —
  // item.threadId can still be the raw tool_use_id while client-side thread
  // resolution lags, which the server would reject as an unknown thread.
  const stopSubagent = useCallback(
    async (item: SubagentRunTarget) => {
      const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
      if (!dispatchCommand || !stripSourceThreadId) return;
      try {
        const snapshot = selectEnvironmentState(
          useStore.getState(),
          resolveChatPeerEnvironmentId(environmentApi),
        );
        let owner = getThreadFromState(snapshot, stripSourceThreadId);
        const visited = new Set<ThreadId>();
        while (owner && !owner.session && owner.parentThreadId && !visited.has(owner.id)) {
          visited.add(owner.id);
          owner = getThreadFromState(snapshot, owner.parentThreadId);
        }
        const provider = owner?.session?.provider;
        if (provider === "devin") {
          await dispatchCommand({
            type: "thread.task.stop",
            commandId: newCommandId(),
            threadId: owner?.id ?? stripSourceThreadId,
            taskId: item.providerThreadId,
            createdAt: new Date().toISOString(),
          });
          return;
        }
        await dispatchCommand({
          type: "thread.turn.interrupt",
          requestedBy: "user",
          commandId: newCommandId(),
          threadId: localSubagentThreadId(stripSourceThreadId, item.providerThreadId),
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "Could not update the subagent",
          description:
            error instanceof Error ? error.message : "The subagent request failed. Try again.",
        });
      }
    },
    [environmentApi, stripSourceThreadId],
  );

  return { backgroundSubagent, stopSubagent };
}
