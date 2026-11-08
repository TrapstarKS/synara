// FILE: useComposerDropzone.ts
// Purpose: Share composer paste/drop handling for image attachments and file references.
// Layer: Web composer hook
// Exports: useComposerDropzone

import { useEffect, useRef, type ClipboardEvent, type DragEvent } from "react";

import { CHAT_FILE_REFERENCE_DRAG_TYPE } from "~/lib/chatReferences";
import {
  CODE_FILES_DRAG_TYPE,
  hasDroppedPathReferenceTypes,
  isDroppedComposerDirectory,
  readDroppedPathReferences,
  resolveDroppedUriListPaths,
  splitDroppedComposerFiles,
} from "~/lib/composerDropPaths";

export interface ComposerDropzoneFileSplit {
  readonly imageFiles: File[];
  readonly genericFiles: File[];
}

export function collectComposerClipboardFiles(
  clipboardData: Pick<DataTransfer, "files" | "items">,
): File[] {
  const files = Array.from(clipboardData.files);
  const seen = new Set(files.map(fileIdentity));
  for (const item of Array.from(clipboardData.items)) {
    if (item.kind !== "file") continue;
    try {
      const file = item.getAsFile();
      if (!file || seen.has(fileIdentity(file))) continue;
      files.push(file);
      seen.add(fileIdentity(file));
    } catch {
      continue;
    }
  }
  return files;
}

function fileIdentity(file: File): string {
  return `${file.name}\0${file.size}\0${file.type}\0${file.lastModified}`;
}

export function splitComposerDropzoneFiles(files: Iterable<File>): ComposerDropzoneFileSplit {
  const imageFiles: File[] = [];
  const genericFiles: File[] = [];
  for (const file of files) {
    if (file.type.startsWith("image/")) {
      imageFiles.push(file);
    } else {
      genericFiles.push(file);
    }
  }
  return { imageFiles, genericFiles };
}

export type ComposerDropzoneGenericFileMode = "accept" | "reject" | "fallthrough";

export function shouldHandleComposerDropzoneFiles(
  files: ComposerDropzoneFileSplit,
  genericFiles: ComposerDropzoneGenericFileMode,
): boolean {
  if (files.imageFiles.length > 0) {
    return true;
  }
  if (files.genericFiles.length > 0) {
    return genericFiles !== "fallthrough";
  }
  return false;
}

export function shouldBlockDisabledComposerDropzoneTransfer(
  disabled: boolean,
  types: readonly string[],
): boolean {
  return (
    disabled &&
    (types.includes(CHAT_FILE_REFERENCE_DRAG_TYPE) ||
      types.includes("Files") ||
      (types.includes(CODE_FILES_DRAG_TYPE) && hasDroppedPathReferenceTypes(types)))
  );
}

export function shouldResetComposerDropzoneAfterUnhandledFileDrop(
  files: ComposerDropzoneFileSplit,
  genericFiles: ComposerDropzoneGenericFileMode,
): boolean {
  return !shouldHandleComposerDropzoneFiles(files, genericFiles);
}

export function shouldPreventDefaultForUnhandledFileDrop(
  files: ComposerDropzoneFileSplit,
  genericFiles: ComposerDropzoneGenericFileMode,
): boolean {
  return (
    shouldResetComposerDropzoneAfterUnhandledFileDrop(files, genericFiles) &&
    genericFiles !== "fallthrough"
  );
}

function hasContainsMethod(value: unknown): value is { contains: (target: unknown) => boolean } {
  return (
    typeof value === "object" &&
    value !== null &&
    "contains" in value &&
    typeof (value as { contains?: unknown }).contains === "function"
  );
}

// Drag events bubble through every child under the bound dropzone. Treat only
// transitions across the dropzone boundary as state changes.
export function isComposerDropzoneInternalDragTransition(
  currentTarget: unknown,
  relatedTarget: unknown,
): boolean {
  if (!relatedTarget || !hasContainsMethod(currentTarget)) {
    return false;
  }
  try {
    return currentTarget.contains(relatedTarget);
  } catch {
    return false;
  }
}

// A `file://` URI drag without `Files` (see resolveDroppedUriListPaths). Web
// link drags also carry `text/html`, so they keep their default behavior.
export function isComposerFileUriListDrag(types: readonly string[]): boolean {
  return (
    types.includes("text/uri-list") && !types.includes("Files") && !types.includes("text/html")
  );
}

function isComposerHandledDragForMode(
  dataTransfer: DataTransfer,
  genericFiles: ComposerDropzoneGenericFileMode,
  acceptsUriList: boolean,
): boolean {
  if (dataTransfer.types.includes(CHAT_FILE_REFERENCE_DRAG_TYPE)) {
    return true;
  }
  if (acceptsUriList && isComposerFileUriListDrag(dataTransfer.types)) {
    return true;
  }
  if (
    dataTransfer.types.includes(CODE_FILES_DRAG_TYPE) &&
    hasDroppedPathReferenceTypes(dataTransfer.types)
  ) {
    return true;
  }
  if (!dataTransfer.types.includes("Files")) {
    return false;
  }
  if (genericFiles !== "fallthrough") {
    return true;
  }
  const items = Array.from(dataTransfer.items);
  if (items.length === 0) {
    return true;
  }
  return items.some(
    (item) =>
      item.kind === "file" && (item.type.startsWith("image/") || isDroppedComposerDirectory(item)),
  );
}

export function useComposerDropzone(input: {
  readonly disabled?: boolean;
  readonly addImages: (files: readonly File[]) => void;
  readonly fileSupport:
    | {
        readonly genericFiles: "accept";
        readonly addFiles: (files: readonly File[]) => void;
      }
    | {
        readonly genericFiles: "reject";
        readonly onUnsupportedFiles: (files: readonly File[]) => void;
      }
    | {
        readonly genericFiles: "fallthrough";
      };
  readonly appendReferenceText?: ((text: string) => void) | undefined;
  /** Local paths from desktop OS/editor drops that should become @mentions. */
  readonly appendPathMentions?: ((paths: readonly string[]) => void) | undefined;
  /** Reports a desktop drop that cannot be resolved to a local path. */
  readonly onDropError?: ((message: string) => void) | undefined;
  readonly focusComposer?: (() => void) | undefined;
  readonly dragDepthRef?: { current: number } | undefined;
  readonly setIsDragOverComposer: (dragging: boolean) => void;
}) {
  const {
    addImages,
    fileSupport,
    appendReferenceText,
    appendPathMentions,
    onDropError,
    disabled = false,
    focusComposer,
    setIsDragOverComposer,
  } = input;
  const internalDragDepthRef = useRef(0);
  const dragDepthRef = input.dragDepthRef ?? internalDragDepthRef;
  const acceptsUriList = !disabled && appendPathMentions !== undefined;

  const handleSplitFiles = (files: ComposerDropzoneFileSplit): boolean => {
    if (disabled) return false;
    if (!shouldHandleComposerDropzoneFiles(files, fileSupport.genericFiles)) {
      return false;
    }
    if (files.imageFiles.length > 0) {
      addImages(files.imageFiles);
    }
    if (files.genericFiles.length > 0) {
      if (fileSupport.genericFiles === "accept") {
        fileSupport.addFiles(files.genericFiles);
      } else if (fileSupport.genericFiles === "reject") {
        fileSupport.onUnsupportedFiles(files.genericFiles);
      }
    }
    return true;
  };

  const resetComposerDragState = () => {
    writeDragDepth(dragDepthRef, 0);
    setIsDragOverComposer(false);
  };

  const onComposerPaste = (event: ClipboardEvent<HTMLElement>) => {
    const files = collectComposerClipboardFiles(event.clipboardData);
    if (disabled) {
      if (files.length > 0) event.preventDefault();
      return;
    }
    const handled = handleSplitFiles(splitComposerDropzoneFiles(files));
    if (handled) event.preventDefault();
  };

  const onComposerDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (shouldBlockDisabledComposerDropzoneTransfer(disabled, event.dataTransfer.types)) {
      event.preventDefault();
      resetComposerDragState();
      return;
    }
    if (!isComposerHandledDragForMode(event.dataTransfer, fileSupport.genericFiles, acceptsUriList))
      return;
    event.preventDefault();
    if (isComposerDropzoneInternalDragTransition(event.currentTarget, event.relatedTarget)) {
      return;
    }
    writeDragDepth(dragDepthRef, 1);
    setIsDragOverComposer(true);
  };

  const onComposerDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (shouldBlockDisabledComposerDropzoneTransfer(disabled, event.dataTransfer.types)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
      resetComposerDragState();
      return;
    }
    if (
      !isComposerHandledDragForMode(event.dataTransfer, fileSupport.genericFiles, acceptsUriList)
    ) {
      // URI payloads are protected until drop. Permit delivery without claiming
      // the hover: ordinary web links share this type with local file URLs.
      if (hasDroppedPathReferenceTypes(event.dataTransfer.types)) event.preventDefault();
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsDragOverComposer(true);
  };

  const onComposerDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (shouldBlockDisabledComposerDropzoneTransfer(disabled, event.dataTransfer.types)) {
      event.preventDefault();
      resetComposerDragState();
      return;
    }
    if (!isComposerHandledDragForMode(event.dataTransfer, fileSupport.genericFiles, acceptsUriList))
      return;
    event.preventDefault();
    if (isComposerDropzoneInternalDragTransition(event.currentTarget, event.relatedTarget)) {
      return;
    }
    resetComposerDragState();
  };

  const onComposerDrop = (event: DragEvent<HTMLDivElement>) => {
    const referencedPaths = readDroppedPathReferences(event.dataTransfer);
    if (
      shouldBlockDisabledComposerDropzoneTransfer(disabled, event.dataTransfer.types) ||
      (disabled && referencedPaths.length > 0)
    ) {
      event.preventDefault();
      resetComposerDragState();
      return;
    }
    const referenceText = event.dataTransfer.getData(CHAT_FILE_REFERENCE_DRAG_TYPE);
    if (referenceText) {
      event.preventDefault();
      resetComposerDragState();
      appendReferenceText?.(referenceText);
      return;
    }
    if (!event.dataTransfer.types.includes("Files")) {
      // Folder-only editor drops have paths without native File objects.
      if (referencedPaths.length > 0 && appendPathMentions) {
        resetComposerDragState();
        event.preventDefault();
        appendPathMentions(referencedPaths);
        focusComposer?.();
        return;
      }
      if (!acceptsUriList || !isComposerFileUriListDrag(event.dataTransfer.types)) return;
      resetComposerDragState();
      const uriPaths = resolveDroppedUriListPaths(event.dataTransfer.getData("text/uri-list"));
      if (uriPaths.length === 0) return;
      event.preventDefault();
      appendPathMentions?.(uriPaths);
      focusComposer?.();
      return;
    }
    // Desktop OS drops: resolve absolute paths so folders become @mentions
    // instead of unreadable attachment blobs (#351).
    const dropped = splitDroppedComposerFiles({
      files: event.dataTransfer.files,
      items: event.dataTransfer.items,
      referencedPaths,
    });
    const splitFiles = {
      imageFiles: dropped.imageFiles,
      genericFiles: dropped.genericFiles,
    };
    const hasPathMentions = dropped.pathMentions.length > 0;
    if (dropped.unresolvedDirectories > 0) {
      onDropError?.(
        "Could not read the folder path from this drop. Use the folder picker or type the path instead.",
      );
    }
    if (
      !hasPathMentions &&
      dropped.unresolvedDirectories === 0 &&
      shouldResetComposerDropzoneAfterUnhandledFileDrop(splitFiles, fileSupport.genericFiles)
    ) {
      if (shouldPreventDefaultForUnhandledFileDrop(splitFiles, fileSupport.genericFiles)) {
        event.preventDefault();
      }
      resetComposerDragState();
      return;
    }
    event.preventDefault();
    resetComposerDragState();
    if (hasPathMentions) {
      appendPathMentions?.(dropped.pathMentions);
    }
    handleSplitFiles(splitFiles);
    focusComposer?.();
  };

  useEffect(() => {
    if (!disabled) return;
    writeDragDepth(dragDepthRef, 0);
    setIsDragOverComposer(false);
  }, [disabled, dragDepthRef, setIsDragOverComposer]);

  return {
    onComposerPaste,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    resetComposerDragState,
  };
}

// The drag-depth cell is a caller-shared mutable counter (a ref in spirit,
// but typed as a plain object across component boundaries). Writing it via a
// module helper states that contract explicitly and keeps the mutation out of
// the compiled hook body, which React Compiler would otherwise reject as an
// argument mutation.
function writeDragDepth(depth: { current: number }, value: number): void {
  depth.current = value;
}
