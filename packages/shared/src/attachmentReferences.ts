// FILE: attachmentReferences.ts
// Purpose: Stable per-message attachment references ("image1", "file2") shared by
//          the composer, the transcript and every provider prompt.
// Layer: Shared runtime utility

/**
 * Labels derive only from the persisted attachment order of one message, so the
 * same message yields the same labels after restart, resume, handoff, compaction
 * or regeneration. Assistant selections are not addressable and get no label.
 */
export function attachmentReferenceLabels(
  attachments: ReadonlyArray<{ readonly id: string; readonly type: string }> | undefined,
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  let images = 0;
  let files = 0;
  for (const attachment of attachments ?? []) {
    if (attachment.type === "image") labels.set(attachment.id, `image${++images}`);
    else if (attachment.type === "file") labels.set(attachment.id, `file${++files}`);
  }
  return labels;
}

/** Inline token the user types or inserts to point at an attachment: `[image1]`. */
export function formatAttachmentReferenceToken(label: string): string {
  return `[${label}]`;
}
