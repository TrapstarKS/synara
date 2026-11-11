import { createContext, useContext } from "react";

import { ImageIcon } from "~/lib/icons";
import {
  COMPOSER_INLINE_CHIP_INLINE_ICON_CLASS_NAME,
  composerInlineChipClassName,
} from "./composerInlineChip";
import { InlineChipContent } from "./InlineChip";

export interface ComposerImageReference {
  readonly id: string;
  readonly label: string;
  readonly name: string;
}

export const ComposerImageReferencesContext = createContext<{
  references: readonly ComposerImageReference[];
  onOpen: ((imageId: string) => void) | undefined;
}>({ references: [], onOpen: undefined });

export function ComposerImageReferenceChip({
  label,
  imageId,
}: {
  label: string;
  imageId: string | undefined;
}) {
  const { references, onOpen } = useContext(ComposerImageReferencesContext);
  const image = references.find((reference) => reference.id === imageId);
  const canOpen = Boolean(image && onOpen);

  return (
    <button
      type="button"
      className={composerInlineChipClassName({
        className: `text-primary ${canOpen ? "cursor-pointer text-left hover:underline" : "opacity-50"}`,
      })}
      contentEditable={false}
      suppressContentEditableWarning
      spellCheck={false}
      disabled={!canOpen}
      title={image?.name ?? label}
      data-image-reference={label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (image) onOpen?.(image.id);
      }}
    >
      <InlineChipContent
        icon={<ImageIcon className={COMPOSER_INLINE_CHIP_INLINE_ICON_CLASS_NAME} />}
        label={label}
      />
    </button>
  );
}
