// FILE: AttachmentReferenceTag.tsx
// Purpose: Small `[image1]` / `[file1]` reference tag shown on composer and transcript
//   attachments. In the composer it inserts the token at the cursor; in the transcript
//   it copies the token so the user can point at the attachment in a later message.
// Layer: Chat attachment presentation

import { formatAttachmentReferenceToken } from "@synara/shared/attachmentReferences";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";

export function AttachmentReferenceTag({
  label,
  onInsert,
  className,
}: {
  label: string;
  /** Composer: insert the token into the prompt. Omitted: copy it to the clipboard. */
  onInsert?: ((token: string) => void) | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const token = formatAttachmentReferenceToken(label);
  const actionLabel = onInsert
    ? t("chat:attachmentReference_insert", { value0: token })
    : t("chat:attachmentReference_copy", { value0: token });
  return (
    <button
      type="button"
      className={cn(
        "inline-flex shrink-0 items-center rounded-md px-1 font-mono text-ui-xs leading-tight text-muted-foreground transition-colors hover:bg-[var(--color-background-elevated-secondary)] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      aria-label={actionLabel}
      title={actionLabel}
      onClick={(event) => {
        event.stopPropagation();
        if (onInsert) onInsert(token);
        else copyToClipboard(token);
      }}
    >
      {isCopied ? t("chat:attachmentReference_copied") : token}
    </button>
  );
}
