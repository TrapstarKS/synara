// FILE: peerAttachmentUpload.ts
// Purpose: Stages a composer's images and files on a paired computer for one message, through
//          its relay socket (`server.uploadAttachment`), since the relay carries no HTTP upload.
// Layer: Web composer send logic (no React)
// Depends on: the peer's `EnvironmentApi.request`, the composer attachment drafts and the same
//             staged-attachments contract a local send uses (`StagedComposerAttachments`).
//
// The bytes go base64 in one frame each, bounded by SERVER_UPLOAD_ATTACHMENT_MAX_BYTES, and are
// owned by this window's peer session on that computer: only its `thread.turn.start` can claim
// them, and an unclaimed one expires there. A rejected send cancels them; an unconfirmed one keeps
// them, because that computer may already have claimed them.

import {
  MessageId,
  SERVER_UPLOAD_ATTACHMENT_MAX_BYTES,
  WS_METHODS,
  type ServerUploadAttachmentInput,
  type ServerUploadAttachmentResult,
  type ThreadId,
  type UploadChatAttachment,
} from "@synara/contracts";

import type {
  ComposerAssistantSelectionAttachment,
  ComposerFileAttachment,
  ComposerImageAttachment,
} from "../../composerDraftDomain";
import type { StagedComposerAttachments } from "../composerSend";
import { prepareModelScreenImage } from "../composerImagePreparation";
import { appSnapUploadName, normalizeComposerImageSource } from "../composerImageSource";
import { isRequestOutcomeUnknown } from "../requestOutcome";
import { runRendererOperation } from "../rendererReloadSafety";
import type { EnvironmentApi } from "./environmentApi";

/** Sends one `server.uploadAttachment` request to the peer's computer. */
export type PeerAttachmentUploader = (
  input: ServerUploadAttachmentInput,
) => Promise<ServerUploadAttachmentResult>;

export function readPeerAttachmentUploader(
  api: Pick<EnvironmentApi, "request" | "kind">,
): PeerAttachmentUploader | null {
  if (api.kind !== "peer") return null;
  return (input) =>
    api.request<ServerUploadAttachmentResult>(WS_METHODS.serverUploadAttachment, input);
}

const FILE_READ_CHUNK = 0x8000;

async function readBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += FILE_READ_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + FILE_READ_CHUNK));
  }
  return btoa(binary);
}

export const PEER_ATTACHMENT_LIMIT_LABEL = `${Math.round(
  SERVER_UPLOAD_ATTACHMENT_MAX_BYTES / (1024 * 1024),
)}MB`;

export function stagePeerComposerAttachments(
  input: Parameters<typeof stagePeerComposerAttachmentsNow>[0],
): Promise<StagedComposerAttachments> {
  return runRendererOperation(() => stagePeerComposerAttachmentsNow(input));
}

async function stagePeerComposerAttachmentsNow(input: {
  readonly upload: PeerAttachmentUploader;
  /** The thread on the peer's computer the message belongs to. */
  readonly threadId: ThreadId;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly assistantSelections?: ReadonlyArray<ComposerAssistantSelectionAttachment>;
}): Promise<StagedComposerAttachments> {
  const attachments: UploadChatAttachment[] = (input.assistantSelections ?? []).map(
    (selection) => ({
      type: "assistant-selection" as const,
      assistantMessageId: MessageId.makeUnsafe(selection.assistantMessageId),
      text: selection.text,
    }),
  );
  const stagedIds: string[] = [];

  const cancelStaged = async () => {
    // Best effort: an uncancelled one expires on the peer's computer on its own.
    await Promise.all(
      stagedIds
        .splice(0)
        .map((attachmentId) =>
          input.upload({ action: "cancel", attachmentId }).catch(() => undefined),
        ),
    );
  };

  try {
    // One at a time, so several large files never put several 13 MB frames in flight.
    for (const attachment of [...input.images, ...input.files]) {
      const appSnapSource =
        attachment.type === "image" ? normalizeComposerImageSource(attachment.source) : null;
      const uploadFile = appSnapSource
        ? await prepareModelScreenImage(attachment.file)
        : attachment.file;
      if (uploadFile.size > SERVER_UPLOAD_ATTACHMENT_MAX_BYTES) {
        throw new Error(
          `'${attachment.name}' exceeds the ${PEER_ATTACHMENT_LIMIT_LABEL} limit for another computer.`,
        );
      }
      const result = await input.upload({
        action: "upload",
        threadId: input.threadId,
        type: attachment.type,
        name: appSnapSource ? appSnapUploadName(appSnapSource, uploadFile.name) : attachment.name,
        mimeType: appSnapSource ? uploadFile.type : attachment.mimeType,
        dataBase64: await readBase64(uploadFile),
      });
      if (result.action !== "upload") {
        throw new Error("The other computer returned an invalid attachment response.");
      }
      stagedIds.push(result.attachment.id);
      attachments.push(result.attachment);
    }
  } catch (error) {
    await cancelStaged();
    throw error;
  }

  let disposition: "pending" | "committed" | "cleaned" | "unsettled" = "pending";
  const cleanup = async () => {
    if (disposition !== "pending") return;
    disposition = "cleaned";
    await cancelStaged();
  };
  const commit = () => {
    if (disposition === "pending") disposition = "committed";
  };
  const runWithDispatch = async <A>(
    dispatch: (dispatchAttachments: UploadChatAttachment[]) => Promise<A>,
  ): Promise<A> => {
    try {
      const result = await dispatch(attachments);
      commit();
      return result;
    } catch (error) {
      if (isRequestOutcomeUnknown(error, { requireSent: true })) disposition = "unsettled";
      else await cleanup();
      throw error;
    }
  };
  return { attachments, commit, cleanup, runWithDispatch };
}
