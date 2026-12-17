import { collectErrorMessages } from "@synara/shared/errorMessages";
import { MessageId, type ThreadId } from "@synara/contracts";
import {
  ASYNC_USER_INPUT_ALREADY_ANSWERED,
  ASYNC_USER_INPUT_NOT_PENDING,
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
  const peerEnvironmentId = resolveChatPeerEnvironmentId(environmentApi);
  const refresh = useCallback(async () => {
    if (peerEnvironmentId) {
      retryPeerThreadDetailSync(peerEnvironmentId, threadId);
      return;
    }
    clearThreadDetailResumeCursor(threadId);
    await environmentApi
      .readNativeApi()
      ?.orchestration.subscribeThread(buildThreadSubscribeInput(threadId));
  }, [environmentApi, peerEnvironmentId, threadId]);

  const dismiss = useCallback(
    async (messageIds: readonly MessageId[]) => {
      const dispatch = readEnvironmentDispatchCommand(environmentApi);
      if (!dispatch) throw new Error("The computer is disconnected.");
      try {
        await dispatch({
          type: "thread.async-user-input.dismiss",
          commandId: newCommandId(),
          threadId,
          messageIds,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        if (
          !collectErrorMessages(error).some((message) =>
            message.includes(ASYNC_USER_INPUT_NOT_PENDING),
          )
        )
          throw error;
        await refresh();
      }
    },
    [environmentApi, refresh, threadId],
  );

  const respond = useCallback(
    async (messageId: MessageId, answers: readonly string[]) => {
      const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
      const thread = getThreadFromState(
        selectChatEnvironmentState(useStore.getState(), peerEnvironmentId),
        threadId,
      );
      const input = thread?.messages.find((message) => message.id === messageId)?.asyncUserInput;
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
    [environmentApi, peerEnvironmentId, refresh, threadId],
  );
  return { respond, dismiss };
}
