import { COMPOSER_IMAGE_REFERENCE_TOKEN_SOURCE } from "../composer-editor-mentions";
import type {
  ComposerImageAttachment,
  PersistedComposerImageAttachment,
} from "../composerDraftStore";

const IMAGE_REFERENCE = new RegExp(COMPOSER_IMAGE_REFERENCE_TOKEN_SOURCE, "g");

export function composerImageReferenceLabel(
  image: Pick<ComposerImageAttachment, "referenceLabel">,
  index: number,
): string {
  return /^image[1-9]\d*$/.test(image.referenceLabel ?? "") &&
    Number.isSafeInteger(Number(image.referenceLabel?.slice(5)))
    ? image.referenceLabel!
    : `image${index + 1}`;
}

export function removeComposerImageReferences(text: string, labels: ReadonlySet<string>): string {
  return text.replace(IMAGE_REFERENCE, (token: string) =>
    labels.has(token.slice(1, -1)) ? "" : token,
  );
}

export function removedComposerImageReferenceIds(
  previous: string,
  next: string,
  images: readonly Pick<ComposerImageAttachment, "id" | "referenceLabel">[],
): string[] {
  const references = (text: string) =>
    new Set(Array.from(text.matchAll(IMAGE_REFERENCE), (match) => match[0].slice(1, -1)));
  const before = references(previous);
  const after = references(next);
  return images.flatMap((image, index) => {
    const label = composerImageReferenceLabel(image, index);
    return before.has(label) && !after.has(label) ? [image.id] : [];
  });
}

export function insertComposerImageReferences(
  text: string,
  labels: readonly string[],
  offset = text.length,
): { text: string; cursor: number } {
  if (labels.length === 0) return { text, cursor: offset };
  const cursor = Math.max(0, Math.min(text.length, offset));
  const before = text.slice(0, cursor);
  const after = text.slice(cursor);
  const tokens = labels.map((label) => `[${label}]`).join(" ");
  const insertion = `${before && !/\s$/.test(before) ? " " : ""}${tokens}${/^\s/.test(after) ? "" : " "}`;
  return { text: before + insertion + after, cursor: cursor + insertion.length };
}

export function canonicalizeComposerImageReferences(
  text: string,
  images: readonly ComposerImageAttachment[],
): string {
  const labels = new Map(
    images.map((image, index) => [composerImageReferenceLabel(image, index), `image${index + 1}`]),
  );
  return text.replace(IMAGE_REFERENCE, (token: string) => {
    const label = labels.get(token.slice(1, -1));
    return label ? `[${label}]` : token;
  });
}

export function stabilizeComposerImageReferences(
  images: ComposerImageAttachment[],
  persistedAttachments: PersistedComposerImageAttachment[],
): {
  images: ComposerImageAttachment[];
  persistedAttachments: PersistedComposerImageAttachment[];
  counter: number;
} {
  const labels = new Map(
    persistedAttachments.map((image, index) => [
      image.id,
      composerImageReferenceLabel(image, index),
    ]),
  );
  for (const [index, image] of images.entries()) {
    labels.set(
      image.id,
      image.referenceLabel
        ? composerImageReferenceLabel(image, index)
        : (labels.get(image.id) ?? composerImageReferenceLabel(image, index)),
    );
  }
  const missingImageLabels = images.some((image) => image.referenceLabel !== labels.get(image.id));
  const missingPersistedLabels = persistedAttachments.some(
    (image) => image.referenceLabel !== labels.get(image.id),
  );
  return {
    images: missingImageLabels
      ? images.map((image) => ({ ...image, referenceLabel: labels.get(image.id)! }))
      : images,
    persistedAttachments: missingPersistedLabels
      ? persistedAttachments.map((image) => ({ ...image, referenceLabel: labels.get(image.id)! }))
      : persistedAttachments,
    counter: Math.max(0, ...Array.from(labels.values(), (label) => Number(label.slice(5)))),
  };
}
