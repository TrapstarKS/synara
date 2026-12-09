import { collectErrorMessages } from "@synara/shared/errorMessages";
import { MessageId, type ThreadId } from "@synara/contracts";
import {
  ASYNC_USER_INPUT_ALREADY_ANSWERED,
  formatAsyncUserInputResponse,
} from "@synara/shared/asyncUserInput";
import { useCallback } from "react";
import { newCommandId, randomUUID } from "~/lib/utils";
import {
  LOCAL_ENVIRONMENT_API,
  readEnvironmentDispatchCommand,
  type EnvironmentApi,
} from "~/lib/peers/environmentApi";
import { retryPeerThreadDetailSync } from "~/lib/peers/PeerEnvironmentSubscriptions";
import { useStore } from "../../store";
import { getThreadFromState } from "../../threadDerivation";
import { resolveChatPeerEnvironmentId, selectChatEnvironmentState } from "../ChatView.logic";
import {
  buildThreadSubscribeInput,
  clearThreadDetailResumeCursor,
} from "../../threadDetailResumeCursors";

export function useAsyncUserInputResponse(
  threadId: ThreadId,
  /** The thread's environment: a remote thread's answer goes to that computer. */
  environmentApi: EnvironmentApi = LOCAL_ENVIRONMENT_API,
) {
  return useCallback(
    async (messageId: MessageId, answers: readonly string[]) => {
      const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
      const peerEnvironmentId = resolveChatPeerEnvironmentId(environmentApi);
      const thread = getThreadFromState(
        selectChatEnvironmentState(useStore.getState(), peerEnvironmentId),
        threadId,
      );
      const input = thread?.messages.find((message) => message.id === messageId)?.asyncUserInput;
      // Refreshes the authoritative thread from its own environment.
      const refresh = (): Promise<void> => {
        if (peerEnvironmentId) {
          retryPeerThreadDetailSync(peerEnvironmentId, threadId);
          return Promise.resolve();
        }
        clearThreadDetailResumeCursor(threadId);
        const api = environmentApi.readNativeApi();
        return api
          ? api.orchestration.subscribeThread(buildThreadSubscribeInput(threadId)).then(() => {})
          : Promise.resolve();
      };
      if (!dispatchCommand || !thread || !input)
        throw new Error("This question is no longer available. Refresh the conversation.");
      if (input.response) return;
      try {
        await dispatchCommand({
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId,
          message: {
            messageId: MessageId.makeUnsafe(randomUUID()),
            role: "user",
            text: formatAsyncUserInputResponse(input.questions, answers),
            attachments: [],
          },
          asyncUserInputResponse: { messageId, answers: [...answers] },
          dispatchMode: "steer",
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        if (
          !collectErrorMessages(error).some((message) =>
            message.includes(ASYNC_USER_INPUT_ALREADY_ANSWERED),
          )
        )
          throw error;
        await refresh();
        return;
      }
      // A competing client may have answered first. Refresh the authoritative
      // response; a refresh failure must not turn accepted input into a retry.
      void refresh().catch(() => {});
    },
    [environmentApi, threadId],
  );
}
