// FILE: composerPeerSend.ts
// Purpose: Sends a new-chat composer's text and attachments to a paired computer: one
//          `thread.create` and one `thread.turn.start` through that computer's relay, each sent
//          once per press. Images and files are uploaded to that computer first (`server.uploadAttachment`).
// Layer: Chat composer send logic (no React)
// Depends on: peer thread creation (DEV-56), the remote follow-up command (DEV-50) and the
//             composer-turn settlement (DEV-51), so an uncertain send is settled, never resent.

import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ThreadId,
} from "@synara/contracts";
import { PEER_PROJECTLESS_CHAT_PROJECT_ID } from "@synara/shared/peerSessionPolicy";
import { buildPromptThreadTitleFallback } from "@synara/shared/chatThreads";
import {
  composerTurnMayHaveBeenSent,
  dispatchOwnedComposerTurn,
  settlePendingComposerTurn,
  type ComposerTurnApi,
} from "../../lib/composerTurnSettlement";
import { isRequestOutcomeUnknown } from "../../lib/requestOutcome";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftDomain";
import {
  stagePeerComposerAttachments,
  type PeerAttachmentUploader,
} from "../../lib/peers/peerAttachmentUpload";
import {
  markComposerPeerThreadCreated,
  recordComposerPeerCreateCommand,
  resetComposerPeerSelection,
  type ComposerPeerSelection,
  type PeerThreadCreateCommand,
} from "../../lib/peers/composerPeerTarget";
import { buildPeerThreadCreateCommand } from "../../lib/peers/peerThreadCreate";
import { newCommandId, newMessageId } from "../../lib/utils";
import { buildRemoteFollowUpTurnStart } from "../ChatView.logic";

export type ComposerPeerSendResult =
  /** The message reached that computer; open `threadId` there. */
  | { readonly kind: "sent"; readonly threadId: ThreadId }
  /** Nothing was confirmed; keep the text. A later press replays or settles, never duplicates. */
  | { readonly kind: "uncertain" }
  | { readonly kind: "failed"; readonly stage: "create" | "message"; readonly error: unknown };

const hasAttachmentsToSend = (input: Pick<ComposerPeerSendInput, "images" | "files">) =>
  (input.images?.length ?? 0) > 0 || (input.files?.length ?? 0) > 0;

export interface ComposerPeerSendInput {
  readonly api: ComposerTurnApi;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  /** The access mode the new chat starts in; approval-required when absent. */
  readonly runtimeMode?: RuntimeMode;
  /** Orchestra worker for the new thread; null or absent leaves Orchestra off. */
  readonly orchestraWorker?: ModelSelection | null;
  readonly text: string;
  /** Uploaded to that computer's thread through `uploadAttachment` before the first message. */
  readonly images?: ReadonlyArray<ComposerImageAttachment>;
  readonly files?: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadAttachment?: PeerAttachmentUploader | null;
  /** The `thread.create` an earlier press recorded, and whether that computer accepted it. */
  readonly createCommand: PeerThreadCreateCommand | null;
  readonly threadCreated: boolean;
  /** Persist before sending, so a press after an unknown outcome replays the same command id. */
  readonly recordCreateCommand: (command: PeerThreadCreateCommand | null) => void;
  readonly markThreadCreated: () => void;
  readonly now?: () => string;
}

/**
 * Creates the thread on the peer (once) and starts its first turn. The peer keeps its own
 * paths and starts a chat without a project in its chats location; the turn carries text and the attachments
 * uploaded to that thread, like a peer follow-up.
 */
export async function sendComposerTurnToPeer(
  input: ComposerPeerSendInput,
): Promise<ComposerPeerSendResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const text = input.text.trim();
  if (text.length === 0 && !hasAttachmentsToSend(input)) {
    return { kind: "failed", stage: "message", error: new Error("The message is empty.") };
  }
  if (hasAttachmentsToSend(input) && !input.uploadAttachment) {
    return {
      kind: "failed",
      stage: "message",
      error: new Error("Attachments cannot be sent to this computer."),
    };
  }
  let threadId: ThreadId;
  if (input.threadCreated && input.createCommand) {
    threadId = input.createCommand.threadId;
    // An earlier press may have delivered the message without learning it: settle first.
    const previous = await settlePendingComposerTurn(
      input.api,
      threadId,
      undefined,
      input.environmentId,
    );
    if (previous.status === "unknown") return { kind: "uncertain" };
    if (previous.status === "accepted") return { kind: "sent", threadId };
  } else {
    // Replaying the identical command (same command id) is idempotent on that computer.
    const createCommand =
      input.createCommand ??
      buildPeerThreadCreateCommand({
        projectId: input.projectId,
        modelSelection: input.modelSelection,
        ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
        title: buildPromptThreadTitleFallback(text),
        createdAt: now(),
      });
    input.recordCreateCommand(createCommand);
    try {
      await input.api.orchestration.dispatchCommand(createCommand);
    } catch (error) {
      if (isRequestOutcomeUnknown(error, { requireSent: true })) return { kind: "uncertain" };
      input.recordCreateCommand(null);
      return { kind: "failed", stage: "create", error };
    }
    input.markThreadCreated();
    threadId = createCommand.threadId;
  }

  if (input.orchestraWorker) {
    // The worker is a thread setting (as for a local draft promoted to a thread), applied
    // before the first message so its first turn already runs as an orchestrator.
    try {
      await input.api.orchestration.dispatchCommand({
        type: "thread.meta.update",
        commandId: newCommandId(),
        threadId,
        orchestraWorker: input.orchestraWorker,
      });
    } catch (error) {
      if (isRequestOutcomeUnknown(error, { requireSent: true })) return { kind: "uncertain" };
      return { kind: "failed", stage: "create", error };
    }
  }

  let staged: Awaited<ReturnType<typeof stagePeerComposerAttachments>> | null = null;
  if (input.uploadAttachment && hasAttachmentsToSend(input)) {
    try {
      staged = await stagePeerComposerAttachments({
        upload: input.uploadAttachment,
        threadId,
        images: input.images ?? [],
        files: input.files ?? [],
      });
    } catch (error) {
      if (isRequestOutcomeUnknown(error, { requireSent: true })) return { kind: "uncertain" };
      return { kind: "failed", stage: "message", error };
    }
  }
  const command = buildRemoteFollowUpTurnStart({
    threadId,
    text,
    runtimeMode: input.runtimeMode ?? "approval-required",
    interactionMode: "default",
    dispatchMode: "queue",
    commandId: newCommandId(),
    messageId: newMessageId(),
    createdAt: now(),
    ...(staged ? { attachments: staged.attachments } : {}),
  });
  if (!command) {
    await staged?.cleanup();
    return { kind: "failed", stage: "message", error: new Error("The message is empty.") };
  }
  try {
    const dispatch = () =>
      dispatchOwnedComposerTurn(input.api, command, undefined, input.environmentId);
    await (staged ? staged.runWithDispatch(dispatch) : dispatch());
    return { kind: "sent", threadId };
  } catch (error) {
    if (composerTurnMayHaveBeenSent(error)) return { kind: "uncertain" };
    return { kind: "failed", stage: "message", error };
  }
}

const peerPressesInFlight = new Set<ThreadId>();

/** What a press needs from the composer's peer target (see `useComposerPeerTarget`). */
export interface ComposerPeerPressTarget {
  readonly selection: ComposerPeerSelection;
  readonly online: boolean;
  readonly name: string;
  readonly project: { readonly id: ProjectId } | null;
  /** A chat without a project on that computer (no project chosen is then not an error). */
  readonly projectless?: boolean;
  readonly baseSelection: ModelSelection | null;
  readonly modelSelection: ModelSelection | null;
  readonly orchestraWorker?: ModelSelection | null;
}

export type ComposerPeerPressResult =
  /** Open that thread on its computer; the draft is back on this computer. */
  | { readonly kind: "sent"; readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
  /** Shown on the draft; its text stays. */
  | { readonly kind: "error"; readonly message: string }
  /** Nothing to send. */
  | { readonly kind: "ignored" };

/**
 * One Send press of a new chat aimed at a paired computer: checks what the press needs,
 * sends through `sendComposerTurnToPeer` and keeps the draft's pending thread between
 * presses. On success the draft's choice resets to this computer.
 */
export async function pressSendToPeer(input: {
  readonly target: ComposerPeerPressTarget;
  readonly text: string;
  /** True when the draft has attachments the caller cannot supply (see `images`/`files`). */
  readonly hasAttachments?: boolean;
  readonly images?: ReadonlyArray<ComposerImageAttachment>;
  readonly files?: ReadonlyArray<ComposerFileAttachment>;
  readonly uploadAttachment?: PeerAttachmentUploader | null;
  readonly api: ComposerTurnApi | null;
  /** The composer's access mode for the new chat. */
  readonly runtimeMode?: RuntimeMode;
  readonly t: (message: string, values?: Record<string, unknown>) => string;
}): Promise<ComposerPeerPressResult> {
  const { target, t } = input;
  const draftThreadId = target.selection.draftThreadId;
  if (!target.online) {
    return { kind: "error", message: t("workspace:peerComposer_offline", { name: target.name }) };
  }
  const projectId =
    target.project?.id ?? (target.projectless ? PEER_PROJECTLESS_CHAT_PROJECT_ID : null);
  if (!projectId) {
    return {
      kind: "error",
      message: t("workspace:peerComposer_chooseProjectFirst", { name: target.name }),
    };
  }
  if (!target.modelSelection) {
    return {
      kind: "error",
      message: target.baseSelection
        ? t("workspace:peerThread_loadError")
        : t("workspace:peerThread_noModel"),
    };
  }
  const hasAttachments = hasAttachmentsToSend(input);
  if (
    (input.hasAttachments === true && !hasAttachments) ||
    (hasAttachments && !input.uploadAttachment)
  ) {
    return { kind: "error", message: t("chat:remoteFollowUpAttachmentsUnsupported") };
  }
  if ((input.text.trim().length === 0 && !hasAttachments) || !input.api) {
    return { kind: "ignored" };
  }
  // A second press while this draft's send is in flight would race the first one.
  if (peerPressesInFlight.has(draftThreadId)) return { kind: "ignored" };
  peerPressesInFlight.add(draftThreadId);
  const environmentId = target.selection.environmentId;
  const result = await sendComposerTurnToPeer({
    api: input.api,
    environmentId,
    projectId,
    modelSelection: target.modelSelection,
    ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
    orchestraWorker: target.orchestraWorker ?? null,
    text: input.text,
    ...(input.images ? { images: input.images } : {}),
    ...(input.files ? { files: input.files } : {}),
    ...(input.uploadAttachment ? { uploadAttachment: input.uploadAttachment } : {}),
    createCommand: target.selection.createCommand,
    threadCreated: target.selection.threadCreated,
    recordCreateCommand: (command) => recordComposerPeerCreateCommand(draftThreadId, command),
    markThreadCreated: () => markComposerPeerThreadCreated(draftThreadId),
  })
    .catch((error: unknown) => ({ kind: "failed" as const, stage: "message" as const, error }))
    .finally(() => peerPressesInFlight.delete(draftThreadId));
  if (result.kind === "uncertain") {
    return { kind: "error", message: t("chat:remoteFollowUpUncertain") };
  }
  if (result.kind === "failed") {
    return {
      kind: "error",
      message:
        result.stage === "create"
          ? t("workspace:peerThread_createError")
          : t("chat:remoteFollowUpSendFailed"),
    };
  }
  // The chat now lives on that computer; this draft starts on this computer again.
  resetComposerPeerSelection(draftThreadId);
  return { kind: "sent", environmentId, threadId: result.threadId };
}
