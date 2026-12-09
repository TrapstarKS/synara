// FILE: respondToThreadApproval.ts
// Purpose: The one way a surface answers a thread's pending approval — the chat's
//          approval card and the Tasks inspector both send decisions through it, so the
//          durable "always allow" runtime mode and the already-answered race stay handled
//          identically.
// Layer: Chat command helper
// Exports: respondToThreadApproval

import type {
  ApprovalRequestId,
  ProviderApprovalDecision,
  ProviderRequestKind,
  RuntimeMode,
  ThreadId,
} from "@synara/contracts";
import {
  APPROVAL_ALREADY_ANSWERED_INVARIANT_MARKER,
  collectErrorMessages,
  describeErrorMessage,
} from "@synara/shared/errorMessages";

import {
  LOCAL_ENVIRONMENT_API,
  readEnvironmentDispatchCommand,
  type EnvironmentApi,
} from "~/lib/peers/environmentApi";
import { retryPeerThreadDetailSync } from "~/lib/peers/PeerEnvironmentSubscriptions";
import { newCommandId } from "~/lib/utils";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStore } from "../../store";
import {
  buildThreadSubscribeInput,
  clearThreadDetailResumeCursor,
} from "../../threadDetailResumeCursors";
import {
  buildThreadApprovalRespondCommand,
  resolveRuntimeModeAfterEnvironmentApprovalDecision,
} from "../ChatView.logic";

/**
 * Sends the decision to the thread's environment: the local server, or the peer for a remote
 * thread (always with the lifecycle generation, never "Always allow"). Resolves when it was
 * recorded — including when another surface answered first — and rejects (after surfacing
 * the error on the thread) otherwise.
 */
export async function respondToThreadApproval(input: {
  threadId: ThreadId;
  requestId: ApprovalRequestId;
  decision: ProviderApprovalDecision;
  lifecycleGeneration?: string | undefined;
  requestKind?: ProviderRequestKind | undefined;
  /** The thread's current runtime mode, to persist a supervised "always allow". */
  runtimeMode: RuntimeMode;
  /** The thread's environment. Defaults to the local server. */
  environmentApi?: EnvironmentApi | undefined;
  /** Where the error shows. Defaults to the local store's thread error. */
  setThreadError?: ((threadId: ThreadId, error: string | null) => void) | undefined;
}): Promise<void> {
  const environmentApi = input.environmentApi ?? LOCAL_ENVIRONMENT_API;
  const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
  if (!dispatchCommand) return;
  const remote = environmentApi.kind === "peer";
  const { threadId, requestId, decision, lifecycleGeneration } = input;
  const setThreadError = input.setThreadError ?? useStore.getState().setError;
  const command = buildThreadApprovalRespondCommand({
    remote,
    threadId,
    requestId,
    decision,
    lifecycleGeneration,
    commandId: newCommandId(),
    createdAt: new Date().toISOString(),
  });
  if (!command) {
    const message = "This approval can no longer be answered here. Refresh the conversation.";
    setThreadError(threadId, message);
    throw new Error(message);
  }
  // Persist supervised "always allow" client-side so the next turn (after an
  // idle-stop or runtime restart) uses full access. Auto remains the durable
  // thread policy; its server-side override applies only to the live session.
  // A remote thread's runtime mode stays with that computer.
  const durableRuntimeMode = resolveRuntimeModeAfterEnvironmentApprovalDecision({
    remote,
    currentRuntimeMode: input.runtimeMode,
    decision,
    requestKind: input.requestKind,
  });
  if (durableRuntimeMode) {
    useComposerDraftStore.getState().setRuntimeMode(threadId, durableRuntimeMode);
  }
  await dispatchCommand(command).catch(async (err: unknown) => {
    if (
      collectErrorMessages(err).some((message) =>
        message.includes(APPROVAL_ALREADY_ANSWERED_INVARIANT_MARKER),
      )
    ) {
      // The authoritative response won the race. Force a full detail
      // snapshot so a stale local card cannot immediately submit again.
      if (environmentApi.kind === "peer" && environmentApi.environmentId) {
        retryPeerThreadDetailSync(environmentApi.environmentId, threadId);
        return;
      }
      clearThreadDetailResumeCursor(threadId);
      await Promise.resolve()
        .then(() =>
          environmentApi
            .readNativeApi()
            ?.orchestration.subscribeThread(buildThreadSubscribeInput(threadId)),
        )
        .catch(() => {
          setThreadError(
            threadId,
            "Approval was already recorded, but the conversation could not be refreshed.",
          );
        });
      return;
    }
    setThreadError(threadId, describeErrorMessage(err, "Failed to submit approval decision."));
    throw err;
  });
}
