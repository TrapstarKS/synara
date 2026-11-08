// FILE: attachmentProjection.ts
// Purpose: Builds provider prompt text for attachments that a provider must read from disk.
// Layer: Provider adapter utility
// Depends on: attachmentStore path resolution and shared byte formatting.

import type { ChatAttachment, ChatFileAttachment, ChatImageAttachment } from "@synara/contracts";
import {
  attachmentReferenceLabels,
  formatAttachmentReferenceToken,
} from "@synara/shared/attachmentReferences";
import { formatBytes } from "@synara/shared/formatBytes";

import { resolveProviderAttachmentPath } from "./providerAttachmentPaths.ts";

function isProjectedFileAttachment(
  attachment: ChatAttachment,
  include: "all-files" | "non-pdf-files",
  includeImage: ((attachment: ChatImageAttachment) => boolean) | undefined,
): boolean {
  if (attachment.type === "image") {
    return includeImage?.(attachment) ?? false;
  }
  if (attachment.type !== "file") {
    return false;
  }
  if (include === "all-files") {
    return true;
  }
  return attachment.mimeType.toLowerCase() !== "application/pdf";
}

function quotePromptValue(value: string): string {
  return JSON.stringify(value);
}

// Produces a stable path-reference block for regular files and selected non-native image types.
// Every entry carries the message's stable reference token ([image1], [file1]) so a
// prompt that says "compare [image1] with [file2]" resolves the same way for every provider.
export function buildFileAttachmentsPromptBlock(input: {
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly attachmentsDir: string;
  readonly include: "all-files" | "non-pdf-files";
  readonly includeImage?: (attachment: ChatImageAttachment) => boolean;
  /** The caller delivers non-projected images natively; list their references too. */
  readonly nativeImages?: boolean;
}): string | null {
  const labels = attachmentReferenceLabels(input.attachments);
  const token = (attachment: ChatAttachment) => {
    const label = labels.get(attachment.id);
    return label ? `${formatAttachmentReferenceToken(label)} ` : "";
  };
  const lines: string[] = [];
  const nativeImageLines: string[] = [];
  for (const attachment of input.attachments ?? []) {
    // A boolean check, not a type predicate: it is false for skipped images too, and a
    // predicate would narrow those away from the native-image branch below.
    if (attachment.type !== "image" && attachment.type !== "file") continue;
    if (!isProjectedFileAttachment(attachment, input.include, input.includeImage)) {
      if (input.nativeImages && attachment.type === "image") {
        nativeImageLines.push(`- ${token(attachment)}${quotePromptValue(attachment.name)}`);
      }
      continue;
    }
    const attachmentPath = resolveProviderAttachmentPath({
      attachmentsDir: input.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      console.warn(`[attachments] Skipping unresolved file attachment path for ${attachment.id}.`);
      continue;
    }
    lines.push(
      `- ${token(attachment)}${quotePromptValue(attachment.name)} - ${attachment.mimeType} - ${formatBytes(attachment.sizeBytes)} - ${attachmentPath}`,
    );
  }

  const blocks: string[] = [];
  if (nativeImageLines.length > 0) {
    blocks.push(
      [
        "<attached_images>",
        "The user attached these image(s) to this message, in order; they may refer to them by label.",
        ...nativeImageLines,
        "</attached_images>",
      ].join("\n"),
    );
  }
  if (lines.length > 0) {
    blocks.push(
      [
        "<attached_files>",
        "The user attached the following file(s), saved on disk. Read/extract them with your tools as needed; do not assume their contents.",
        ...lines,
        "</attached_files>",
      ].join("\n"),
    );
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

export function appendFileAttachmentsPromptBlock(input: {
  readonly text: string | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment> | undefined;
  readonly attachmentsDir: string;
  readonly include: "all-files" | "non-pdf-files";
  readonly includeImage?: (attachment: ChatImageAttachment) => boolean;
  readonly nativeImages?: boolean;
}): string | undefined {
  const fileBlock = buildFileAttachmentsPromptBlock({
    attachments: input.attachments,
    attachmentsDir: input.attachmentsDir,
    include: input.include,
    ...(input.includeImage ? { includeImage: input.includeImage } : {}),
    ...(input.nativeImages ? { nativeImages: true } : {}),
  });
  return fileBlock ? `${input.text ?? ""}${input.text ? "\n\n" : ""}${fileBlock}` : input.text;
}
