import { MessageId, ThreadId, type ModelSelection, type ProviderKind } from "@synara/contracts";
import {
  failedTailTurnHintFor,
  resolveTailUserMessageEditTarget,
} from "@synara/shared/conversationEdit";
import { providerSupportsNativeTurnSteering } from "@synara/shared/providerMetadata";
import { deriveAssociatedWorktreeMetadata } from "@synara/shared/threadWorkspace";
import { useNavigate } from "@tanstack/react-router";
import {
  COMPOSER_TURN_UNCERTAIN,
  composerTurnMayHaveBeenSent,
  dispatchOwnedComposerTurn,
  ownsUnsettledComposerTurn,
  rememberRestoredComposerTurn,
  settlePendingComposerTurn,
} from "~/lib/composerTurnSettlement";

import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback } from "react";
import { newCommandId, newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import {
  readEnvironmentComposerTurnApi,
  readEnvironmentDispatchCommand,
  type EnvironmentApi,
} from "~/lib/peers/environmentApi";
import {
  readPeerAttachmentUploader,
  stagePeerComposerAttachments,
} from "~/lib/peers/peerAttachmentUpload";
import type { ComposerFileAttachment, ComposerImageAttachment } from "~/composerDraftDomain";
import { modelSelectionStorageKey } from "~/composerDraftModels";
import { handoffPeerAccount } from "~/hooks/useThreadHandoff";
import { ProviderHandoffBackgroundTasksError } from "~/lib/threadHandoff";
import { useComposerDraftStore } from "../../composerDraftStore";
import { formatOutgoingComposerPrompt } from "../../lib/composerSend";
import { reconcileDeletedThreadFromClient } from "../../lib/deletedThreadClientReconciliation";
import {
  armQueuedComposerSteerGate,
  prepareQueuedComposerResumeAfterSend,
} from "../../lib/queuedComposerDrain";
import { appendOriginalComposerPromptBlocks } from "../../lib/terminalContext";
import { clearPendingTurnDispatch, markPendingTurnDispatch } from "../../pendingTurnDispatch";
import { isRendererReloadPending, runRendererOperation } from "../../lib/rendererReloadSafety";
import {
  buildPlanImplementationPrompt,
  buildPlanImplementationThreadTitle,
} from "../../proposedPlan";
import type { LatestProposedPlanState } from "../../session-logic";
import { buildSourceProposedPlanReference, runningSessionActiveTurnId } from "../../session-logic";
import { useStore } from "../../store";
import { getThreadFromState } from "../../threadDerivation";
import { truncateTitle } from "../../truncateTitle";
import type { Project } from "../../types";
import { type Thread } from "../../types";
import {
  createdAtAfterProviderHandoff,
  editAndResendDispatchFields,
  queuedChatTurnDispatchFields,
  planImplementationDispatchSettings,
  resolveQueuedTurnDispatchSettings,
  threadHasProviderLockingActivity,
  threadSettingsDispatchFields,
  turnNeedsProviderHandoff,
  turnStartDispatchFields,
  buildRemoteEditAndResendCommand,
  buildRemoteFollowUpTurnStart,
  resolveChatPeerEnvironmentId,
  selectChatEnvironmentState,
  type QueuedSteerGate,
  type TurnDispatchSettings,
} from "../ChatView.logic";
import type { ChatTurnSubmissionInput } from "./chatSendTypes";
import { buildWorkflowResumePrompt } from "./WorkflowRunCard.logic";
import { useChatComposerDraft } from "./useChatComposerDraft";
import { useChatLocalDispatch } from "./useChatLocalDispatch";
import { useChatProviderModels } from "./useChatProviderModels";
import { useChatProviderStatus } from "./useChatProviderStatus";
import { useChatRuntimeModes } from "./useChatRuntimeModes";
import { useChatTimelineMessages } from "./useChatTimelineMessages";
import { useChatTranscriptScroll } from "./useChatTranscriptScroll";
import { useChatWorkLog } from "./useChatWorkLog";
import { toastManager } from "../ui/toast";

import type { LateComposerSendHandlers, PlanFollowUpSubmission } from "./chatSendTypes";
interface ChatTurnFollowUpsInput {
  /** The open thread's environment: a peer chat sends to that computer, never to this one. */
  environmentApi: EnvironmentApi;
  threadId: ThreadId;
  activeThread: Thread | undefined;
  isServerThread: boolean;
  isConnecting: boolean;
  sendInFlightRef: RefObject<boolean>;
  setThreadError: (targetThreadId: ThreadId | null, error: string | null) => void;
  setTailAnchor: Dispatch<SetStateAction<{ threadId: ThreadId; messageId: MessageId } | null>>;
  anchorSentMessagesToTop: boolean;
  activeProposedPlan: LatestProposedPlanState | null;
  setQueuedSteerGate: Dispatch<SetStateAction<QueuedSteerGate | null>>;
  planSidebarDismissedForTurnRef: RefObject<string | null>;
  setPlanSidebarOpen: Dispatch<SetStateAction<boolean>>;
  isRevertingCheckpoint: boolean;
  setIsRevertingCheckpoint: Dispatch<SetStateAction<boolean>>;
  isSendBusy: ReturnType<typeof useChatLocalDispatch>["isSendBusy"];
  beginLocalDispatch: ReturnType<typeof useChatLocalDispatch>["beginLocalDispatch"];
  armLocalDispatchAckFallback: ReturnType<
    typeof useChatLocalDispatch
  >["armLocalDispatchAckFallback"];
  resetLocalDispatch: ReturnType<typeof useChatLocalDispatch>["resetLocalDispatch"];
  selectedProvider: ProviderKind;
  selectedModel: string;
  selectedPromptEffort: ReturnType<typeof useChatProviderModels>["selectedPromptEffort"];
  turnDispatchSettings: TurnDispatchSettings;
  computerControlChangeSequence: RefObject<number>;
  setComposerDraftComputerControlMode: ReturnType<
    typeof useChatComposerDraft
  >["setComposerDraftComputerControlMode"];
  setOptimisticUserMessages: ReturnType<
    typeof useChatTimelineMessages
  >["setOptimisticUserMessages"];
  armTranscriptAutoFollow: ReturnType<typeof useChatTranscriptScroll>["armTranscriptAutoFollow"];
  tailAnchorScrollInFlightRef: ReturnType<
    typeof useChatTranscriptScroll
  >["tailAnchorScrollInFlightRef"];
  persistThreadSettingsForNextTurn: ReturnType<
    typeof useChatRuntimeModes
  >["persistThreadSettingsForNextTurn"];
  canSendWithProviderHandoff: ChatTurnSubmissionInput["canSendWithProviderHandoff"];
  prepareProviderHandoffForSend: ChatTurnSubmissionInput["prepareProviderHandoffForSend"];
  setComposerDraftInteractionMode: ReturnType<
    typeof useChatComposerDraft
  >["setComposerDraftInteractionMode"];
  rememberCustomBinaryPathForDispatch: ReturnType<
    typeof useChatProviderStatus
  >["rememberCustomBinaryPathForDispatch"];
  workflowRunState: ReturnType<typeof useChatWorkLog>["workflowRunState"];
  lateComposerSendHandlersRef: RefObject<LateComposerSendHandlers | null>;
  activeThreadId: ThreadId | null;
  markWorkflowRunDismissed: (threadId: ThreadId, workflowTaskId: string) => void;
  activeProject: Project | undefined;
  activeThreadAssociatedWorktree: ReturnType<typeof deriveAssociatedWorktreeMetadata>;
  syncServerShellSnapshot: ReturnType<typeof useStore.getState>["syncServerShellSnapshot"];
  planSidebarOpenOnNextThreadRef: RefObject<boolean>;
  navigate: ReturnType<typeof useNavigate>;
}

// Guard the account that was visible on Send even if another window switches
// while files upload. For a pending handoff the host must have saved the target.
function expectedPeerSelection(stored: ModelSelection, picked: ModelSelection): ModelSelection {
  return stored.provider === picked.provider &&
    modelSelectionStorageKey(stored) === modelSelectionStorageKey(picked)
    ? stored
    : picked;
}

/** Uploads a peer follow-up's attachments; a failure becomes the message to show. */
async function stagePeerAttachmentsForSend(
  input: Parameters<typeof stagePeerComposerAttachments>[0] & { readonly failureMessage: string },
): Promise<
  | { readonly staged: Awaited<ReturnType<typeof stagePeerComposerAttachments>> }
  | { readonly error: string }
> {
  const { failureMessage, ...stageInput } = input;
  try {
    return { staged: await stagePeerComposerAttachments(stageInput) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { error: message || failureMessage };
  }
}

export function useChatTurnFollowUps({
  environmentApi,
  threadId,
  activeThread,
  isServerThread,
  isConnecting,
  sendInFlightRef,
  setThreadError,
  setTailAnchor,
  anchorSentMessagesToTop,
  activeProposedPlan,
  setQueuedSteerGate,
  planSidebarDismissedForTurnRef,
  setPlanSidebarOpen,
  isRevertingCheckpoint,
  setIsRevertingCheckpoint,
  isSendBusy,
  beginLocalDispatch,
  armLocalDispatchAckFallback,
  resetLocalDispatch,
  selectedProvider,
  selectedModel,
  selectedPromptEffort,
  turnDispatchSettings,
  computerControlChangeSequence,
  setComposerDraftComputerControlMode,
  setOptimisticUserMessages,
  armTranscriptAutoFollow,
  tailAnchorScrollInFlightRef,
  persistThreadSettingsForNextTurn,
  canSendWithProviderHandoff,
  prepareProviderHandoffForSend,
  setComposerDraftInteractionMode,
  rememberCustomBinaryPathForDispatch,
  workflowRunState,
  lateComposerSendHandlersRef,
  activeThreadId,
  markWorkflowRunDismissed,
  activeProject,
  activeThreadAssociatedWorktree,
  syncServerShellSnapshot,
  planSidebarOpenOnNextThreadRef,
  navigate,
}: ChatTurnFollowUpsInput) {
  async function submitPlanFollowUp({
    text,
    interactionMode: nextInteractionMode,
    dispatchMode,
    queuedTurn,
    resumeQueueAfterSend: preparedQueueResume,
  }: PlanFollowUpSubmission): Promise<boolean> {
    const api = environmentApi.readNativeApi();
    if (
      !api ||
      !activeThread ||
      !isServerThread ||
      isSendBusy ||
      isConnecting ||
      sendInFlightRef.current
    ) {
      return false;
    }

    sendInFlightRef.current = true;
    const previous = await settlePendingComposerTurn(api, activeThread.id, queuedTurn?.id).finally(
      () => {
        sendInFlightRef.current = false;
      },
    );
    if (previous.status === "unknown") {
      setThreadError(activeThread.id, COMPOSER_TURN_UNCERTAIN);
      return false;
    }
    if (previous.status === "accepted") {
      setThreadError(activeThread.id, null);
      return queuedTurn !== undefined && previous.queuedTurnId === queuedTurn.id;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      return false;
    }

    const planDispatchSettings = {
      ...resolveQueuedTurnDispatchSettings(turnDispatchSettings, queuedTurn),
      interactionMode: nextInteractionMode,
    };
    const modelSelectionForPlanDispatch = planDispatchSettings.modelSelection;
    const needsProviderHandoff = turnNeedsProviderHandoff({
      thread: activeThread,
      modelSelection: modelSelectionForPlanDispatch,
    });
    if (
      needsProviderHandoff &&
      canSendWithProviderHandoff?.(modelSelectionForPlanDispatch) === false
    ) {
      return false;
    }

    const threadIdForSend = activeThread.id;
    const resumeQueueAfterSend =
      preparedQueueResume ??
      (!queuedTurn || dispatchMode === "steer"
        ? prepareQueuedComposerResumeAfterSend(threadIdForSend)
        : undefined);
    const messageIdForSend = newMessageId();
    let messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = formatOutgoingComposerPrompt({
      images: [],
      provider: queuedTurn?.selectedProvider ?? selectedProvider,
      model: queuedTurn?.selectedModel ?? selectedModel,
      effort: queuedTurn?.selectedPromptEffort ?? selectedPromptEffort,
      text: trimmed,
    });

    sendInFlightRef.current = true;
    beginLocalDispatch({ expectedUserMessageId: messageIdForSend });
    setThreadError(threadIdForSend, null);
    setOptimisticUserMessages((existing) => [
      ...existing,
      {
        id: messageIdForSend,
        role: "user",
        text: outgoingMessageText,
        dispatchMode,
        ...(queuedTurn ? { queuedTurnId: queuedTurn.id } : {}),
        createdAt: messageCreatedAt,
        streaming: false,
        source: "native",
      },
    ]);
    armTranscriptAutoFollow(threadIdForSend, true);
    tailAnchorScrollInFlightRef.current = anchorSentMessagesToTop;
    setTailAnchor(
      anchorSentMessagesToTop ? { threadId: threadIdForSend, messageId: messageIdForSend } : null,
    );

    // Nested function so the `try` body holds no value blocks — see the comment on
    // `deleteEmptyTerminalThread` above for why React Compiler requires this shape.
    const computerControlSequenceForSend = computerControlChangeSequence.current;

    const dispatchPlanFollowUpTurn = async () => {
      if (needsProviderHandoff && prepareProviderHandoffForSend) {
        await prepareProviderHandoffForSend(activeThread, modelSelectionForPlanDispatch);
        messageCreatedAt = createdAtAfterProviderHandoff({
          activities: getThreadFromState(useStore.getState(), threadIdForSend)?.activities,
          createdAt: messageCreatedAt,
        });
        setOptimisticUserMessages((messages) =>
          messages.map((message) =>
            message.id === messageIdForSend ? { ...message, createdAt: messageCreatedAt } : message,
          ),
        );
      }
      await persistThreadSettingsForNextTurn({
        // The handoff owns the model switch. Save modes only after it succeeds.
        ...(needsProviderHandoff
          ? {
              runtimeMode: planDispatchSettings.runtimeMode,
              interactionMode: planDispatchSettings.interactionMode,
            }
          : threadSettingsDispatchFields(planDispatchSettings)),
        threadId: threadIdForSend,
        createdAt: messageCreatedAt,
      });

      // Keep the mode toggle and plan-follow-up banner in sync immediately
      // while the same-thread implementation turn is starting.
      setComposerDraftInteractionMode(threadIdForSend, nextInteractionMode);

      const sourceProposedPlan =
        nextInteractionMode === "default"
          ? buildSourceProposedPlanReference({
              threadId: activeThread.id,
              proposedPlan: activeProposedPlan,
            })
          : undefined;
      rememberCustomBinaryPathForDispatch({
        threadId: threadIdForSend,
        provider: planDispatchSettings.modelSelection.provider,
        providerInstanceId:
          planDispatchSettings.modelSelection.instanceId ??
          planDispatchSettings.modelSelection.provider,
        providerOptions: planDispatchSettings.providerOptions,
      });
      await dispatchOwnedComposerTurn(
        api,
        {
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            attachments: [],
          },
          ...turnStartDispatchFields(planDispatchSettings, dispatchMode),
          ...(sourceProposedPlan ? { sourceProposedPlan } : {}),
          createdAt: messageCreatedAt,
        },
        queuedTurn?.id,
      );
      if (!queuedTurn && planDispatchSettings.computerControlMode === "request") {
        const draft = useComposerDraftStore.getState().draftsByThreadId[threadIdForSend];
        if (
          draft?.computerControlMode === "request" &&
          computerControlChangeSequence.current === computerControlSequenceForSend
        )
          setComposerDraftComputerControlMode(threadIdForSend, "off");
      }
      // Steers on providers without native mid-turn steering interrupt the live
      // turn before re-dispatching; hold queued auto-dispatch through that gap
      // so it can't race the steer. The live session provider decides the
      // interrupt path server-side, so the gate keys off it rather than the
      // requested model selection.
      const livePlanProviderForSteerGate =
        activeThread?.session?.provider ?? modelSelectionForPlanDispatch.provider;
      if (
        dispatchMode === "steer" &&
        !providerSupportsNativeTurnSteering(
          livePlanProviderForSteerGate,
          activeThread?.session?.supportsNativeTurnSteering,
        )
      ) {
        const nextSteerGate = {
          sawInterruptGap: false,
          gapStartedAt: null,
          armedActiveTurnId: activeThread?.session?.activeTurnId ?? null,
        };
        setQueuedSteerGate(nextSteerGate);
        armQueuedComposerSteerGate(threadId, nextSteerGate);
      }
      // Optimistically open the plan sidebar when implementing (not refining).
      // "default" mode here means the agent is executing the plan, which produces
      // step-tracking activities that the sidebar will display.
      if (nextInteractionMode === "default") {
        planSidebarDismissedForTurnRef.current = null;
        setPlanSidebarOpen(true);
      }
    };

    try {
      await dispatchPlanFollowUpTurn();
      armLocalDispatchAckFallback(threadIdForSend);
      sendInFlightRef.current = false;
      if (resumeQueueAfterSend) resumeQueueAfterSend();
      return true;
    } catch (err) {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageIdForSend),
      );
      if (!(err instanceof ProviderHandoffBackgroundTasksError)) {
        setThreadError(
          threadIdForSend,
          err instanceof Error ? err.message : "Failed to send plan follow-up.",
        );
      }
      sendInFlightRef.current = false;
      if (!ownsUnsettledComposerTurn(threadIdForSend, messageIdForSend)) {
        clearPendingTurnDispatch(threadIdForSend);
      }
      resetLocalDispatch();
      return false;
    }
  }

  const editUserMessage = useCallback(
    async (messageId: MessageId, text: string): Promise<boolean> => {
      // A peer chat edits on that computer, through its relay socket.
      const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
      if (!dispatchCommand || !activeThread || !isServerThread || isRevertingCheckpoint) {
        return false;
      }
      const editTarget = resolveTailUserMessageEditTarget({
        messages: activeThread.messages,
        messageId,
        activeTurnId: runningSessionActiveTurnId(activeThread.session),
        failedTailTurn: failedTailTurnHintFor(activeThread.latestTurn),
      });
      if (!editTarget.editable) {
        setThreadError(activeThread.id, "Only the latest rollbackable user message can be edited.");
        return false;
      }
      const originalMessage = activeThread.messages[editTarget.messageIndex];
      if (!originalMessage || originalMessage.role !== "user") {
        setThreadError(activeThread.id, "Only the latest rollbackable user message can be edited.");
        return false;
      }
      if (isSendBusy || isConnecting || sendInFlightRef.current) {
        setThreadError(activeThread.id, "Wait for the current send to start before editing.");
        return false;
      }

      setIsRevertingCheckpoint(true);
      setThreadError(activeThread.id, null);
      const messageCreatedAt = new Date().toISOString();
      const computerControlSequenceForEdit = computerControlChangeSequence.current;
      const editedTextWithOriginalContext = appendOriginalComposerPromptBlocks({
        editedPrompt: text,
        originalPrompt: originalMessage.text,
        messageId,
      });
      const outgoingMessageText = formatOutgoingComposerPrompt({
        images: [],
        provider: selectedProvider,
        model: selectedModel,
        effort: selectedPromptEffort,
        text: editedTextWithOriginalContext,
      });
      return await (async () => {
        if (environmentApi.kind === "peer") {
          // Keep the host’s modes and never pass local provider options.
          const command = buildRemoteEditAndResendCommand({
            threadId: activeThread.id,
            messageId,
            text: editedTextWithOriginalContext,
            runtimeMode: activeThread.runtimeMode,
            interactionMode: activeThread.interactionMode,
            commandId: newCommandId(),
            createdAt: messageCreatedAt,
          });
          if (!command) return false;
          const { modelSelection } = turnDispatchSettings;
          const switchAccount = turnNeedsProviderHandoff({ thread: activeThread, modelSelection });
          if (switchAccount) {
            if (canSendWithProviderHandoff?.(modelSelection) === false) return false;
            await handoffPeerAccount(environmentApi, activeThread, modelSelection);
          }
          await dispatchCommand({
            ...command,
            expectedModelSelection: expectedPeerSelection(
              activeThread.modelSelection,
              modelSelection,
            ),
          });
          return true;
        }
        await persistThreadSettingsForNextTurn({
          ...threadSettingsDispatchFields(turnDispatchSettings),
          threadId: activeThread.id,
          createdAt: messageCreatedAt,
        });
        await dispatchCommand({
          type: "thread.message.edit-and-resend",
          commandId: newCommandId(),
          threadId: activeThread.id,
          messageId,
          text: outgoingMessageText,
          ...editAndResendDispatchFields(turnDispatchSettings),
          createdAt: messageCreatedAt,
        });
        if (
          turnDispatchSettings.computerControlMode === "request" &&
          computerControlChangeSequence.current === computerControlSequenceForEdit
        ) {
          setComposerDraftComputerControlMode(activeThread.id, "off");
        }
        return true;
      })()
        .catch((err: unknown) => {
          setThreadError(
            activeThread.id,
            err instanceof Error ? err.message : "Failed to edit message.",
          );
          return false;
        })
        .finally(() => {
          setIsRevertingCheckpoint(false);
        });
    },
    [
      environmentApi,
      sendInFlightRef,
      setIsRevertingCheckpoint,
      canSendWithProviderHandoff,
      activeThread,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      isServerThread,
      persistThreadSettingsForNextTurn,
      selectedModel,
      selectedPromptEffort,
      selectedProvider,
      setThreadError,
      turnDispatchSettings,
      computerControlChangeSequence,
      setComposerDraftComputerControlMode,
    ],
  );
  // Resuming a workflow is a normal composer turn instructing the agent to
  // re-invoke the Workflow tool against the persisted script; completed agent()
  // calls replay from cache, so a paused run picks up where it stopped. Sent as
  // a pre-built chat turn so it takes the exact send path a queued turn does.

  // Resume (composer) and Continue task (failed-turn banner): the server resends
  // a request that never reached the provider, or continues the interrupted or
  // failed latest turn. Neither adds a chat message. A model picked meanwhile
  // is saved first, through the provider handoff when it changes provider.
  const onResumeTurn = useCallback(async (): Promise<boolean> => {
    // A peer chat resumes on that computer, through its relay socket, from its own thread state.
    const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
    const remote = environmentApi.kind === "peer";
    const current = getThreadFromState(
      selectChatEnvironmentState(useStore.getState(), resolveChatPeerEnvironmentId(environmentApi)),
      threadId,
    );
    if (
      !dispatchCommand ||
      !isServerThread ||
      !current ||
      sendInFlightRef.current ||
      current.session?.status === "running" ||
      current.hasPendingApprovals ||
      current.hasPendingUserInput
    )
      return false;
    const modelSelection = turnDispatchSettings.modelSelection;
    const needsProviderHandoff = turnNeedsProviderHandoff({ thread: current, modelSelection });
    if (needsProviderHandoff && canSendWithProviderHandoff?.(modelSelection) === false) {
      return false;
    }
    sendInFlightRef.current = true;
    setThreadError(current.id, null);
    const resumeTurn = async () => {
      if (remote) {
        if (needsProviderHandoff) await handoffPeerAccount(environmentApi, current, modelSelection);
        // No computer-control generation: that computer runs the resend without computer access.
        await dispatchCommand({
          type: "thread.turn.resume",
          expectedModelSelection: expectedPeerSelection(current.modelSelection, modelSelection),
          commandId: newCommandId(),
          threadId: current.id,
          createdAt: new Date().toISOString(),
        });
        return;
      }
      if (needsProviderHandoff && prepareProviderHandoffForSend) {
        await prepareProviderHandoffForSend(current, modelSelection);
      }
      await persistThreadSettingsForNextTurn({
        // The handoff owns the model switch. Save modes only after it succeeds.
        ...(needsProviderHandoff
          ? {
              runtimeMode: turnDispatchSettings.runtimeMode,
              interactionMode: turnDispatchSettings.interactionMode,
            }
          : threadSettingsDispatchFields(turnDispatchSettings)),
        threadId: current.id,
        createdAt: new Date().toISOString(),
      });
      await dispatchCommand({
        type: "thread.turn.resume",
        commandId: newCommandId(),
        threadId: current.id,
        // This click is the consent a resent message needs to keep the computer
        // access it asked for, checked against the current generation like a send.
        computerControlGeneration: turnDispatchSettings.computerControlGeneration ?? 0,
        createdAt: new Date().toISOString(),
      });
    };
    // No `finally`: React Compiler cannot lower it (chatHotPath.compiler.test.ts).
    try {
      await resumeTurn();
      sendInFlightRef.current = false;
      return true;
    } catch (err) {
      sendInFlightRef.current = false;
      if (!(err instanceof ProviderHandoffBackgroundTasksError)) {
        setThreadError(current.id, err instanceof Error ? err.message : "Could not resume task.");
      }
      return false;
    }
  }, [
    environmentApi,
    threadId,
    isServerThread,
    sendInFlightRef,
    turnDispatchSettings,
    canSendWithProviderHandoff,
    prepareProviderHandoffForSend,
    persistThreadSettingsForNextTurn,
    setThreadError,
  ]);

  const onResumeWorkflowRun = useCallback(async () => {
    if (!workflowRunState?.scriptPath || !workflowRunState.runId) return;
    const lateSendHandlers = lateComposerSendHandlersRef.current;
    if (!lateSendHandlers) return;
    const { workflowTaskId } = workflowRunState;
    const prompt = buildWorkflowResumePrompt(workflowRunState.scriptPath, workflowRunState.runId);
    const sent = await lateSendHandlers.send(undefined, "queue", {
      id: randomUUID(),
      kind: "chat",
      createdAt: new Date().toISOString(),
      previewText: prompt,
      prompt,
      images: [],
      files: [],
      assistantSelections: [],
      browserAnnotations: [],
      terminalContexts: [],
      fileComments: [],
      pastedTexts: [],
      pullRequestContexts: [],
      skills: [],
      mentions: [],
      selectedProvider,
      selectedModel,
      selectedPromptEffort,
      ...queuedChatTurnDispatchFields(turnDispatchSettings, undefined),
    });
    if (sent && activeThreadId) {
      markWorkflowRunDismissed(activeThreadId, workflowTaskId);
    }
  }, [
    lateComposerSendHandlersRef,
    activeThreadId,
    markWorkflowRunDismissed,
    selectedModel,
    selectedPromptEffort,
    selectedProvider,
    workflowRunState,
    turnDispatchSettings,
  ]);

  const implementPlanInNewThread = useCallback(async () => {
    const api = environmentApi.readNativeApi();
    if (
      !api ||
      !activeThread ||
      !activeProject ||
      !activeProposedPlan ||
      !isServerThread ||
      isSendBusy ||
      isConnecting ||
      sendInFlightRef.current
    ) {
      return;
    }

    const createdAt = new Date().toISOString();
    const nextThreadId = newThreadId();
    const implementationMessageId = newMessageId();
    let threadCreated = false;
    let turnAccepted = false;
    const planMarkdown = activeProposedPlan.planMarkdown;
    const implementationPrompt = buildPlanImplementationPrompt(planMarkdown);
    const outgoingImplementationPrompt = formatOutgoingComposerPrompt({
      images: [],
      provider: selectedProvider,
      model: selectedModel,
      effort: selectedPromptEffort,
      text: implementationPrompt,
    });
    const nextThreadTitle = truncateTitle(buildPlanImplementationThreadTitle(planMarkdown));
    const computerControlSequenceForImplementation = computerControlChangeSequence.current;
    const implementationDispatchSettings = planImplementationDispatchSettings(turnDispatchSettings);
    const sourceProposedPlan = buildSourceProposedPlanReference({
      threadId: activeThread.id,
      proposedPlan: activeProposedPlan,
    });

    sendInFlightRef.current = true;
    beginLocalDispatch();
    const finish = () => {
      sendInFlightRef.current = false;
      resetLocalDispatch();
    };

    await api.orchestration
      .dispatchCommand({
        type: "thread.create",
        commandId: newCommandId(),
        threadId: nextThreadId,
        projectId: activeProject.id,
        title: nextThreadTitle,
        modelSelection: implementationDispatchSettings.modelSelection,
        runtimeMode: implementationDispatchSettings.runtimeMode,
        interactionMode: implementationDispatchSettings.interactionMode,
        envMode: activeThread.envMode ?? (activeThread.worktreePath ? "worktree" : "local"),
        branch: activeThread.branch,
        worktreePath: activeThread.worktreePath,
        workingDirectory: activeThread.workingDirectory ?? null,
        lastKnownPr: activeThread.lastKnownPr ?? null,
        associatedWorktreePath: activeThreadAssociatedWorktree.associatedWorktreePath,
        associatedWorktreeBranch: activeThreadAssociatedWorktree.associatedWorktreeBranch,
        associatedWorktreeRef: activeThreadAssociatedWorktree.associatedWorktreeRef,
        createdAt,
      })
      .then(() => {
        threadCreated = true;
        rememberCustomBinaryPathForDispatch({
          threadId: nextThreadId,
          provider: implementationDispatchSettings.modelSelection.provider,
          providerInstanceId:
            implementationDispatchSettings.modelSelection.instanceId ??
            implementationDispatchSettings.modelSelection.provider,
          providerOptions: implementationDispatchSettings.providerOptions,
        });
        return dispatchOwnedComposerTurn(api, {
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId: nextThreadId,
          message: {
            messageId: implementationMessageId,
            role: "user",
            text: outgoingImplementationPrompt,
            attachments: [],
          },
          ...turnStartDispatchFields(implementationDispatchSettings, "queue"),
          ...(sourceProposedPlan ? { sourceProposedPlan } : {}),
          createdAt,
        });
      })
      .then(() => {
        turnAccepted = true;
        if (implementationDispatchSettings.computerControlMode === "chat") {
          setComposerDraftComputerControlMode(nextThreadId, "chat", {
            generation: implementationDispatchSettings.computerControlGeneration ?? 0,
          });
        } else if (
          implementationDispatchSettings.computerControlMode === "request" &&
          computerControlChangeSequence.current === computerControlSequenceForImplementation
        ) {
          setComposerDraftComputerControlMode(activeThread.id, "off");
        }
        // The turn RPC resolved for a thread this view never made active, so
        // arm the watchdog marker with that exact thread id before navigation.
        markPendingTurnDispatch(nextThreadId);
        return api.orchestration.getShellSnapshot();
      })
      .then((snapshot) => {
        syncServerShellSnapshot(snapshot);
        // Signal that the plan sidebar should open on the new thread.
        planSidebarOpenOnNextThreadRef.current = true;
        return navigate({
          to: "/$threadId",
          params: { threadId: nextThreadId },
        });
      })
      .catch(async (err) => {
        if (threadCreated && !turnAccepted && !composerTurnMayHaveBeenSent(err)) {
          const deletedOnServer = await api.orchestration
            .dispatchCommand({
              type: "thread.delete",
              commandId: newCommandId(),
              threadId: nextThreadId,
            })
            .then(() => true)
            .catch(() => false);
          if (deletedOnServer) {
            clearPendingTurnDispatch(nextThreadId);
            void reconcileDeletedThreadFromClient({
              threadId: nextThreadId,
              removeDeletedThreadFromClientState:
                useStore.getState().removeDeletedThreadFromClientState,
            });
          }
        }
        toastManager.add({
          type: "error",
          title: "Could not start implementation thread",
          description:
            err instanceof Error ? err.message : "An error occurred while creating the new thread.",
        });
      })
      .then(finish, finish);
  }, [
    environmentApi,
    planSidebarOpenOnNextThreadRef,
    sendInFlightRef,
    activeProject,
    activeProposedPlan,
    activeThread,
    activeThreadAssociatedWorktree,
    beginLocalDispatch,
    isConnecting,
    isSendBusy,
    isServerThread,
    navigate,
    resetLocalDispatch,
    computerControlChangeSequence,
    selectedPromptEffort,
    selectedModel,
    selectedProvider,
    rememberCustomBinaryPathForDispatch,
    setComposerDraftComputerControlMode,
    syncServerShellSnapshot,
    turnDispatchSettings,
  ]);
  const onEditUserMessage = useCallback(
    (...args: Parameters<typeof editUserMessage>) => {
      if (isRendererReloadPending()) return Promise.resolve(false);
      return runRendererOperation(() => editUserMessage(...args));
    },
    [editUserMessage],
  );
  const onImplementPlanInNewThread = useCallback(() => {
    if (isRendererReloadPending()) return Promise.resolve();
    return runRendererOperation(implementPlanInNewThread);
  }, [implementPlanInNewThread]);
  const onSubmitPlanFollowUp = (input: Parameters<typeof submitPlanFollowUp>[0]) => {
    if (isRendererReloadPending()) return Promise.resolve(false);
    return runRendererOperation(() => submitPlanFollowUp(input));
  };
  /**
   * Sends a peer chat's composer text as one `thread.turn.start` to that computer. A failure
   * is shown on the thread and never re-sent: the person decides whether to send again.
   *
   * It reuses the local composer-turn ownership (DEV-51): a send whose outcome the transport
   * could not learn stays `uncertain` and keeps the text. The next Send settles that original
   * command with `settleTurnDispatch` before anything new goes out, so a message the other
   * computer already accepted is never sent twice.
   */
  const sendRemoteFollowUp = useCallback(
    async (input: {
      readonly text: string;
      readonly dispatchMode: "queue" | "steer";
      readonly failureMessage: string;
      readonly uncertainMessage: string;
      /** Only a direct send owns a picker choice. Older queue entries follow the host. */
      readonly modelSelection?: ModelSelection;
      /** Uploaded to that computer through its relay just before the message goes out. */
      readonly images?: ReadonlyArray<ComposerImageAttachment>;
      readonly files?: ReadonlyArray<ComposerFileAttachment>;
      /**
       * A plan follow-up: refine the plan (`plan`) or implement it (`default`, with the plan as
       * the turn's source), as the local composer does. Absent: the thread's current mode.
       */
      readonly planFollowUp?: { readonly interactionMode: "default" | "plan" };
    }): Promise<boolean> => {
      if (environmentApi.kind !== "peer") return false;
      const turnApi = readEnvironmentComposerTurnApi(environmentApi);
      if (!turnApi || !activeThread || !isServerThread || sendInFlightRef.current) return false;
      const environmentId = environmentApi.environmentId;
      const threadIdForSend = activeThread.id;
      sendInFlightRef.current = true;
      // No `finally`: React Compiler cannot lower it (chatHotPath.compiler.test.ts).
      let previous: Awaited<ReturnType<typeof settlePendingComposerTurn>>;
      try {
        previous = await settlePendingComposerTurn(
          turnApi,
          threadIdForSend,
          undefined,
          environmentId,
        );
      } catch (error) {
        sendInFlightRef.current = false;
        throw error;
      }
      sendInFlightRef.current = false;
      if (previous.status === "unknown") {
        setThreadError(threadIdForSend, input.uncertainMessage);
        return false;
      }
      if (previous.status === "accepted") {
        // The earlier send arrived; this press only confirmed it.
        setThreadError(threadIdForSend, null);
        return false;
      }
      const images = input.images ?? [];
      const files = input.files ?? [];
      const uploadAttachment = readPeerAttachmentUploader(environmentApi);
      let staged: Awaited<ReturnType<typeof stagePeerComposerAttachments>> | null = null;
      if (images.length > 0 || files.length > 0) {
        if (!uploadAttachment) return false;
        sendInFlightRef.current = true;
        const outcome = await stagePeerAttachmentsForSend({
          upload: uploadAttachment,
          threadId: threadIdForSend,
          images,
          files,
          failureMessage: input.failureMessage,
        });
        sendInFlightRef.current = false;
        if ("error" in outcome) {
          setThreadError(threadIdForSend, outcome.error);
          return false;
        }
        staged = outcome.staged;
      }
      const sourceProposedPlan =
        input.planFollowUp?.interactionMode === "default"
          ? buildSourceProposedPlanReference({
              threadId: activeThread.id,
              proposedPlan: activeProposedPlan,
            })
          : undefined;
      const command = buildRemoteFollowUpTurnStart({
        threadId: activeThread.id,
        text: input.text,
        runtimeMode: activeThread.runtimeMode,
        interactionMode: input.planFollowUp?.interactionMode ?? activeThread.interactionMode,
        dispatchMode: input.dispatchMode,
        commandId: newCommandId(),
        messageId: newMessageId(),
        createdAt: new Date().toISOString(),
        ...(staged ? { attachments: staged.attachments } : {}),
        ...(sourceProposedPlan ? { sourceProposedPlan } : {}),
      });
      if (!command) {
        await staged?.cleanup();
        return false;
      }
      const target = input.modelSelection;
      const needsHandoff =
        target && turnNeedsProviderHandoff({ thread: activeThread, modelSelection: target });
      let turn = command;
      if (target && !threadHasProviderLockingActivity(activeThread)) {
        // An empty chat has no native session or transcript to move.
        turn = {
          ...command,
          modelSelection: target,
          expectedModelSelection: activeThread.modelSelection,
        };
      } else if (needsHandoff) {
        sendInFlightRef.current = true;
        try {
          await handoffPeerAccount(environmentApi, activeThread, target);
        } catch (error) {
          // The handoff RPC can lose its acknowledgement, but the message
          // hasn't left this computer. Never settle it as a pending turn.
          await staged?.cleanup();
          sendInFlightRef.current = false;
          setThreadError(
            threadIdForSend,
            error instanceof Error ? error.message : input.failureMessage,
          );
          return false;
        }
        const state = selectChatEnvironmentState(useStore.getState(), environmentId);
        turn = {
          ...command,
          expectedModelSelection: target,
          createdAt: createdAtAfterProviderHandoff({
            activities: getThreadFromState(state, threadIdForSend)?.activities,
            createdAt: command.createdAt,
          }),
        };
      } else if (target) {
        turn = {
          ...command,
          expectedModelSelection: expectedPeerSelection(activeThread.modelSelection, target),
        };
      }
      const dispatch = () => dispatchOwnedComposerTurn(turnApi, turn, undefined, environmentId);
      const stagedForDispatch = staged;
      const runPeerDispatch = stagedForDispatch
        ? () => stagedForDispatch.runWithDispatch(dispatch)
        : dispatch;
      sendInFlightRef.current = true;
      try {
        await runPeerDispatch();
        sendInFlightRef.current = false;
        setThreadError(threadIdForSend, null);
        if (input.planFollowUp) {
          // Keep the mode toggle and plan banner in step with the turn just started there.
          setComposerDraftInteractionMode(threadIdForSend, input.planFollowUp.interactionMode);
          if (input.planFollowUp.interactionMode === "default") {
            planSidebarDismissedForTurnRef.current = null;
            setPlanSidebarOpen(true);
          }
        }
        return true;
      } catch (error) {
        sendInFlightRef.current = false;
        if (composerTurnMayHaveBeenSent(error)) {
          // Keep the text. If the peer later confirms the send, an unchanged draft is cleared.
          rememberRestoredComposerTurn(threadIdForSend, command.message.messageId, environmentId);
          setThreadError(threadIdForSend, input.uncertainMessage);
          return false;
        }
        setThreadError(
          threadIdForSend,
          error instanceof Error && error.message ? error.message : input.failureMessage,
        );
        return false;
      }
    },
    [
      activeProposedPlan,
      activeThread,
      environmentApi,
      isServerThread,
      planSidebarDismissedForTurnRef,
      sendInFlightRef,
      setComposerDraftInteractionMode,
      setPlanSidebarOpen,
      setThreadError,
    ],
  );
  const onSendRemoteFollowUp = useCallback(
    (input: Parameters<typeof sendRemoteFollowUp>[0]) => {
      if (isRendererReloadPending()) return Promise.resolve(false);
      return runRendererOperation(() => sendRemoteFollowUp(input));
    },
    [sendRemoteFollowUp],
  );
  return {
    onSendRemoteFollowUp,
    onSubmitPlanFollowUp,
    onResumeTurn,
    onEditUserMessage,
    onResumeWorkflowRun,
    onImplementPlanInNewThread,
  };
}
