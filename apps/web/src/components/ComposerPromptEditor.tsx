import { LexicalComposer, type InitialConfigType } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { useLexicalEditable } from "@lexical/react/useLexicalEditable";
import {
  $createRangeSelection,
  $getSelection,
  $setSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_LEFT_COMMAND,
  KEY_ARROW_RIGHT_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_DOWN_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_TAB_COMMAND,
  COMMAND_PRIORITY_HIGH,
  SKIP_DOM_SELECTION_TAG,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  PASTE_COMMAND,
  TextNode,
  $getRoot,
  $nodesOfType,
  type ElementNode,
  type LexicalNode,
  type EditorState,
} from "lexical";
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEventHandler,
  type Ref,
} from "react";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  isCollapsedCursorAdjacentToInlineToken,
  resolveComposerCursor,
  type ComposerCommandKey,
} from "~/composer-logic";
import {
  matchComposerLinkToken,
  matchComposerImageReferenceToken,
  matchComposerSlashCommandChipToken,
  splitPromptIntoComposerSegments,
} from "~/composer-editor-mentions";
import { parseBareComposerLink } from "~/lib/linkChips";
import { type TerminalContextDraft } from "~/lib/terminalContext";
import { shouldCollapsePastedText } from "~/lib/composerPastedText";
import type { ProviderMentionReference } from "@synara/contracts";
import { useStore } from "~/store";
import { createComposerThreadMentionSourcesSelector } from "~/storeSelectors";
import { resolveThreadDisplayProvider } from "~/lib/threadDisplayProvider";
import { cn } from "~/lib/utils";
import { ComposerPredictionGhost } from "./ComposerPredictionGhost";
import {
  COMPOSER_EDITOR_CONTENT_RESET_CLASS_NAME,
  COMPOSER_EDITOR_MIN_HEIGHT_CLASS_NAME,
  COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME,
  COMPOSER_EDITOR_TYPOGRAPHY_CLASS_NAME,
} from "./chat/composerPickerStyles";
import {
  ComposerMentionNode,
  ComposerTerminalContextNode,
  ComposerImageReferenceNode,
  $createComposerMentionNode,
  $createComposerSkillNode,
  $createComposerSlashCommandNode,
  $createComposerAgentMentionNode,
  $createComposerTerminalContextNode,
  $createComposerLinkNode,
  $createComposerImageReferenceNode,
  isComposerInlineTokenNode,
  COMPOSER_NODE_CLASSES,
  type ComposerInlineTokenNode,
} from "./composer-nodes";
import {
  ComposerImageReferencesContext,
  type ComposerImageReference,
} from "./ComposerImageReferenceChip";

const COMPOSER_EDITOR_HMR_KEY = `composer-editor-${Math.random().toString(36).slice(2)}`;
const EMPTY_IMAGE_REFERENCES: readonly ComposerImageReference[] = [];

const COMPOSER_TEXT_SCROLL_CLASS_NAME = "max-h-[200px] overflow-y-auto";

const ComposerRemoveTerminalContextContext = createContext<(contextId: string) => void>(() => {});

// Node classes imported from ./composer-nodes

function terminalContextSignature(contexts: ReadonlyArray<TerminalContextDraft>): string {
  return contexts
    .map((context) =>
      [
        context.id,
        context.threadId,
        context.terminalId,
        context.terminalLabel,
        context.lineStart,
        context.lineEnd,
        context.createdAt,
        context.text,
      ].join("\u001f"),
    )
    .join("\u001e");
}

// Shared fallback so an absent prop keeps one identity across renders (effect deps).
const EMPTY_MENTION_REFERENCES: ReadonlyArray<ProviderMentionReference> = [];

function mentionReferencesSignature(mentions: ReadonlyArray<ProviderMentionReference>): string {
  return mentions.map((mention) => `${mention.name}\u0000${mention.path}`).join("\u0001");
}

function imageReferencesSignature(images: readonly ComposerImageReference[]): string {
  return images.map((image) => `${image.id}\u0000${image.label}`).join("\u0001");
}

function clampExpandedCursor(value: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return value.length;
  return Math.max(0, Math.min(value.length, Math.floor(cursor)));
}

function getComposerInlineTokenTextLength(_node: ComposerInlineTokenNode): 1 {
  return 1;
}

function getComposerInlineTokenExpandedTextLength(node: ComposerInlineTokenNode): number {
  return node.getTextContentSize();
}

function getAbsoluteOffsetForInlineTokenPoint(
  node: ComposerInlineTokenNode,
  absoluteOffset: number,
  pointOffset: number,
): number {
  return absoluteOffset + (pointOffset > 0 ? getComposerInlineTokenTextLength(node) : 0);
}

function getExpandedAbsoluteOffsetForInlineTokenPoint(
  node: ComposerInlineTokenNode,
  absoluteOffset: number,
  pointOffset: number,
): number {
  return absoluteOffset + (pointOffset > 0 ? getComposerInlineTokenExpandedTextLength(node) : 0);
}

function findSelectionPointForInlineToken(
  node: ComposerInlineTokenNode,
  remainingRef: { value: number },
): { key: string; offset: number; type: "element" } | null {
  const parent = node.getParent();
  if (!parent || !$isElementNode(parent)) return null;
  const index = node.getIndexWithinParent();
  if (remainingRef.value === 0) {
    return {
      key: parent.getKey(),
      offset: index,
      type: "element",
    };
  }
  if (remainingRef.value === getComposerInlineTokenTextLength(node)) {
    return {
      key: parent.getKey(),
      offset: index + 1,
      type: "element",
    };
  }
  remainingRef.value -= getComposerInlineTokenTextLength(node);
  return null;
}

function getComposerNodeTextLength(node: LexicalNode): number {
  if (isComposerInlineTokenNode(node)) {
    return getComposerInlineTokenTextLength(node);
  }
  if ($isTextNode(node)) {
    return node.getTextContentSize();
  }
  if ($isLineBreakNode(node)) {
    return 1;
  }
  if ($isElementNode(node)) {
    return node.getChildren().reduce((total, child) => total + getComposerNodeTextLength(child), 0);
  }
  return 0;
}

function getComposerNodeExpandedTextLength(node: LexicalNode): number {
  if (isComposerInlineTokenNode(node)) {
    return getComposerInlineTokenExpandedTextLength(node);
  }
  if ($isTextNode(node)) {
    return node.getTextContentSize();
  }
  if ($isLineBreakNode(node)) {
    return 1;
  }
  if ($isElementNode(node)) {
    return node
      .getChildren()
      .reduce((total, child) => total + getComposerNodeExpandedTextLength(child), 0);
  }
  return 0;
}

function getAbsoluteOffsetForPoint(node: LexicalNode, pointOffset: number): number {
  let offset = 0;
  let current: LexicalNode | null = node;

  while (current) {
    const nextParent = current.getParent() as LexicalNode | null;
    if (!nextParent || !$isElementNode(nextParent)) {
      break;
    }
    const siblings = nextParent.getChildren();
    const index = current.getIndexWithinParent();
    for (let i = 0; i < index; i += 1) {
      const sibling = siblings[i];
      if (!sibling) continue;
      offset += getComposerNodeTextLength(sibling);
    }
    current = nextParent;
  }

  if (isComposerInlineTokenNode(node)) {
    return getAbsoluteOffsetForInlineTokenPoint(node, offset, pointOffset);
  }

  if ($isTextNode(node)) {
    return offset + Math.min(pointOffset, node.getTextContentSize());
  }

  if ($isLineBreakNode(node)) {
    return offset + Math.min(pointOffset, 1);
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    const clampedOffset = Math.max(0, Math.min(pointOffset, children.length));
    for (let i = 0; i < clampedOffset; i += 1) {
      const child = children[i];
      if (!child) continue;
      offset += getComposerNodeTextLength(child);
    }
    return offset;
  }

  return offset;
}

function getExpandedAbsoluteOffsetForPoint(node: LexicalNode, pointOffset: number): number {
  let offset = 0;
  let current: LexicalNode | null = node;

  while (current) {
    const nextParent = current.getParent() as LexicalNode | null;
    if (!nextParent || !$isElementNode(nextParent)) {
      break;
    }
    const siblings = nextParent.getChildren();
    const index = current.getIndexWithinParent();
    for (let i = 0; i < index; i += 1) {
      const sibling = siblings[i];
      if (!sibling) continue;
      offset += getComposerNodeExpandedTextLength(sibling);
    }
    current = nextParent;
  }

  if (isComposerInlineTokenNode(node)) {
    return getExpandedAbsoluteOffsetForInlineTokenPoint(node, offset, pointOffset);
  }

  if ($isTextNode(node)) {
    return offset + Math.min(pointOffset, node.getTextContentSize());
  }

  if ($isLineBreakNode(node)) {
    return offset + Math.min(pointOffset, 1);
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    const clampedOffset = Math.max(0, Math.min(pointOffset, children.length));
    for (let i = 0; i < clampedOffset; i += 1) {
      const child = children[i];
      if (!child) continue;
      offset += getComposerNodeExpandedTextLength(child);
    }
    return offset;
  }

  return offset;
}

function findSelectionPointAtOffset(
  node: LexicalNode,
  remainingRef: { value: number },
): { key: string; offset: number; type: "text" | "element" } | null {
  if (isComposerInlineTokenNode(node)) {
    return findSelectionPointForInlineToken(node, remainingRef);
  }

  if ($isTextNode(node)) {
    const size = node.getTextContentSize();
    if (remainingRef.value <= size) {
      return {
        key: node.getKey(),
        offset: remainingRef.value,
        type: "text",
      };
    }
    remainingRef.value -= size;
    return null;
  }

  if ($isLineBreakNode(node)) {
    const parent = node.getParent();
    if (!parent) return null;
    const index = node.getIndexWithinParent();
    if (remainingRef.value === 0) {
      return {
        key: parent.getKey(),
        offset: index,
        type: "element",
      };
    }
    if (remainingRef.value === 1) {
      return {
        key: parent.getKey(),
        offset: index + 1,
        type: "element",
      };
    }
    remainingRef.value -= 1;
    return null;
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    for (const child of children) {
      const point = findSelectionPointAtOffset(child, remainingRef);
      if (point) {
        return point;
      }
    }
    if (remainingRef.value === 0) {
      return {
        key: node.getKey(),
        offset: children.length,
        type: "element",
      };
    }
  }

  return null;
}

function $getComposerRootLength(): number {
  const root = $getRoot();
  const children = root.getChildren();
  return children.reduce((sum, child) => sum + getComposerNodeTextLength(child), 0);
}

function $setSelectionAtComposerOffset(nextOffset: number): void {
  const root = $getRoot();
  const composerLength = $getComposerRootLength();
  const boundedOffset = Math.max(0, Math.min(nextOffset, composerLength));
  const remainingRef = { value: boundedOffset };
  const point = findSelectionPointAtOffset(root, remainingRef) ?? {
    key: root.getKey(),
    offset: root.getChildren().length,
    type: "element" as const,
  };
  const selection = $createRangeSelection();
  selection.anchor.set(point.key, point.offset, point.type);
  selection.focus.set(point.key, point.offset, point.type);
  $setSelection(selection);
}

function $readSelectionOffsetFromEditorState(fallback: number): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return fallback;
  }
  const anchorNode = selection.anchor.getNode();
  const offset = getAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const composerLength = $getComposerRootLength();
  return Math.max(0, Math.min(offset, composerLength));
}

function $readExpandedSelectionOffsetFromEditorState(fallback: number): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return fallback;
  }
  const anchorNode = selection.anchor.getNode();
  const offset = getExpandedAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const expandedLength = $getRoot().getTextContent().length;
  return Math.max(0, Math.min(offset, expandedLength));
}

function $appendTextWithLineBreaks(parent: ElementNode, text: string): void {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.length > 0) {
      parent.append($createTextNode(line));
    }
    if (index < lines.length - 1) {
      parent.append($createLineBreakNode());
    }
  }
}

function $setComposerEditorPrompt(
  prompt: string,
  terminalContexts: ReadonlyArray<TerminalContextDraft>,
  mentionReferences: ReadonlyArray<ProviderMentionReference> = [],
  imageReferences: readonly ComposerImageReference[] = [],
): void {
  const root = $getRoot();
  const previousImages = new Map(
    (root.getTextContent() === prompt ? $nodesOfType(ComposerImageReferenceNode) : []).map(
      (node) => [node.__label, node.__imageId],
    ),
  );
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);

  const segments = splitPromptIntoComposerSegments(prompt, terminalContexts, mentionReferences);
  for (const segment of segments) {
    if (segment.type === "mention") {
      const thread = segment.threadId
        ? useStore.getState().sidebarThreadSummaryById[segment.threadId]
        : undefined;
      const provider = thread ? resolveThreadDisplayProvider(thread) : undefined;
      paragraph.append(
        $createComposerMentionNode(segment.path, segment.kind, provider, segment.threadId),
      );
      continue;
    }
    if (segment.type === "skill") {
      const prefixedName = `${segment.prefix ?? "$"}${segment.name}`;
      paragraph.append($createComposerSkillNode(prefixedName));
      continue;
    }
    if (segment.type === "slash-command") {
      paragraph.append($createComposerSlashCommandNode(segment.command));
      continue;
    }
    if (segment.type === "terminal-context") {
      if (segment.context) {
        paragraph.append($createComposerTerminalContextNode(segment.context));
      }
      continue;
    }
    if (segment.type === "agent-mention") {
      paragraph.append($createComposerAgentMentionNode(segment.alias, segment.color));
      continue;
    }
    if (segment.type === "link") {
      paragraph.append($createComposerLinkNode(segment.url));
      continue;
    }
    if (segment.type === "image-reference") {
      paragraph.append(
        $createComposerImageReferenceNode(
          segment.label,
          previousImages.get(segment.label) ??
            imageReferences.find((image) => image.label === segment.label)?.id,
        ),
      );
      continue;
    }
    $appendTextWithLineBreaks(paragraph, segment.text);
  }
}

function collectTerminalContextIds(node: LexicalNode): string[] {
  if (node instanceof ComposerTerminalContextNode) {
    return [node.__context.id];
  }
  if ($isElementNode(node)) {
    return node.getChildren().flatMap((child) => collectTerminalContextIds(child));
  }
  return [];
}

export interface ComposerPromptEditorHandle {
  blur: () => void;
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  /**
   * Takes DOM focus with the caret at the end, without reporting a change.
   * For callers inside a commit, where the draft may still be settling.
   */
  claimFocusAtEnd: () => void;
  isFocused: () => boolean;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    selectionCollapsed: boolean;
    terminalContextIds: string[];
  };
}

interface ComposerPromptEditorProps {
  value: string;
  cursor: number;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  mentionReferences?: ReadonlyArray<ProviderMentionReference>;
  imageReferences?: readonly ComposerImageReference[];
  onOpenImageReference?: (imageId: string) => void;
  disabled: boolean;
  placeholder: string;
  /**
   * A predicted next message to show instead of the placeholder while the editor is empty:
   * the ghost stays outside the Lexical document until the owner accepts it as a draft.
   */
  prediction?: string | null | undefined;
  onAcceptPrediction?: ((shown: { suggestion: string }) => boolean) | undefined;
  ariaLabel?: string | undefined;
  className?: string;
  /** One-line field for the single-row composer: one line tall, placeholder truncated. */
  singleLine?: boolean;
  onRemoveTerminalContext: (contextId: string) => void;
  /**
   * Invoked when a sufficiently large text paste should collapse into an attachment
   * card instead of inserting raw text. When omitted, pastes insert as text.
   */
  onCollapsePastedText?: (text: string) => void;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    terminalContextIds: string[],
  ) => void;
  onCommandKeyDown?: (key: ComposerCommandKey, event: KeyboardEvent) => boolean;
  onPaste: ClipboardEventHandler<HTMLElement>;
}

interface ComposerPromptEditorInnerProps extends ComposerPromptEditorProps {
  editorRef: Ref<ComposerPromptEditorHandle>;
}

function ComposerCommandKeyPlugin(props: {
  onCommandKeyDown?: (key: ComposerCommandKey, event: KeyboardEvent) => boolean;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const handleCommand = (key: ComposerCommandKey, event: KeyboardEvent | null): boolean => {
      if (!props.onCommandKeyDown || !event) {
        return false;
      }
      const handled = props.onCommandKeyDown(key, event);
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
      return handled;
    };

    const unregisterArrowDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => handleCommand("ArrowDown", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterArrowUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => handleCommand("ArrowUp", event),
      COMMAND_PRIORITY_HIGH,
    );
    // Only for the owner's accept of a composer prediction, which needs an empty editor; the
    // owner returns false otherwise, so the inline-token arrow handling still applies.
    const unregisterArrowRight = editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => handleCommand("ArrowRight", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => handleCommand("Enter", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => handleCommand("Tab", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterSlash = editor.registerCommand(
      KEY_DOWN_COMMAND,
      (event) =>
        event instanceof KeyboardEvent && event.key === "/" ? handleCommand("Slash", event) : false,
      COMMAND_PRIORITY_HIGH,
    );

    return () => {
      unregisterArrowDown();
      unregisterArrowUp();
      unregisterArrowRight();
      unregisterEnter();
      unregisterTab();
      unregisterSlash();
    };
  }, [editor, props]);

  return null;
}

function ComposerInlineTokenArrowPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const unregisterLeft = editor.registerCommand(
      KEY_ARROW_LEFT_COMMAND,
      (event) => {
        if (event?.shiftKey) return false;
        let nextOffset: number | null = null;
        editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
          const currentOffset = $readSelectionOffsetFromEditorState(0);
          if (currentOffset <= 0) return;
          const promptValue = $getRoot().getTextContent();
          if (!isCollapsedCursorAdjacentToInlineToken(promptValue, currentOffset, "left")) {
            return;
          }
          nextOffset = currentOffset - 1;
        });
        if (nextOffset === null) return false;
        const selectionOffset = nextOffset;
        event?.preventDefault();
        event?.stopPropagation();
        editor.update(() => {
          $setSelectionAtComposerOffset(selectionOffset);
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterRight = editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => {
        if (event?.shiftKey) return false;
        let nextOffset: number | null = null;
        editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
          const currentOffset = $readSelectionOffsetFromEditorState(0);
          const composerLength = $getComposerRootLength();
          if (currentOffset >= composerLength) return;
          const promptValue = $getRoot().getTextContent();
          if (!isCollapsedCursorAdjacentToInlineToken(promptValue, currentOffset, "right")) {
            return;
          }
          nextOffset = currentOffset + 1;
        });
        if (nextOffset === null) return false;
        const selectionOffset = nextOffset;
        event?.preventDefault();
        event?.stopPropagation();
        editor.update(() => {
          $setSelectionAtComposerOffset(selectionOffset);
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    return () => {
      unregisterLeft();
      unregisterRight();
    };
  }, [editor]);

  return null;
}

function ComposerInlineTokenSelectionNormalizePlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      let afterOffset: number | null = null;
      editorState.read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
        const anchorNode = selection.anchor.getNode();
        if (!isComposerInlineTokenNode(anchorNode)) return;
        if (selection.anchor.offset === 0) return;
        const beforeOffset = getAbsoluteOffsetForPoint(anchorNode, 0);
        afterOffset = beforeOffset + 1;
      });
      if (afterOffset !== null) {
        queueMicrotask(() => {
          editor.update(() => {
            $setSelectionAtComposerOffset(afterOffset!);
          });
        });
      }
    });
  }, [editor]);

  return null;
}

function ComposerInlineTokenDeletePlugin() {
  const [editor] = useLexicalComposerContext();
  const onRemoveTerminalContext = useContext(ComposerRemoveTerminalContextContext);

  useEffect(() => {
    const registerDelete = (backward: boolean) =>
      editor.registerCommand(
        backward ? KEY_BACKSPACE_COMMAND : KEY_DELETE_COMMAND,
        (event) => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
            return false;
          }

          const anchorNode = selection.anchor.getNode();
          const selectionOffset = $readSelectionOffsetFromEditorState(0);
          const removeInlineTokenNode = (candidate: unknown): boolean => {
            if (!isComposerInlineTokenNode(candidate)) {
              return false;
            }
            const tokenStart = getAbsoluteOffsetForPoint(candidate, 0);
            candidate.remove();
            if (candidate instanceof ComposerTerminalContextNode) {
              onRemoveTerminalContext(candidate.__context.id);
              $setSelectionAtComposerOffset(backward ? selectionOffset : tokenStart);
            } else {
              $setSelectionAtComposerOffset(tokenStart);
            }
            event?.preventDefault();
            return true;
          };
          if (backward && removeInlineTokenNode(anchorNode)) {
            return true;
          }

          if ($isTextNode(anchorNode)) {
            if (selection.anchor.offset !== (backward ? 0 : anchorNode.getTextContentSize())) {
              return false;
            }
            if (
              removeInlineTokenNode(
                backward ? anchorNode.getPreviousSibling() : anchorNode.getNextSibling(),
              )
            ) {
              return true;
            }
            return false;
          }

          if ($isElementNode(anchorNode)) {
            const childIndex = selection.anchor.offset - (backward ? 1 : 0);
            if (childIndex >= 0 && removeInlineTokenNode(anchorNode.getChildAtIndex(childIndex))) {
              return true;
            }
          }

          return false;
        },
        COMMAND_PRIORITY_HIGH,
      );
    const unregisterBackspace = registerDelete(true);
    const unregisterDelete = registerDelete(false);
    return () => {
      unregisterBackspace();
      unregisterDelete();
    };
  }, [editor, onRemoveTerminalContext]);

  return null;
}

function ComposerImageReferenceTransformPlugin({
  imageReferences,
}: {
  imageReferences: readonly ComposerImageReference[];
}) {
  const [editor] = useLexicalComposerContext();

  const imageReferencesRef = useRef(imageReferences);
  useLayoutEffect(() => {
    imageReferencesRef.current = imageReferences;
  }, [imageReferences]);

  // Register once. Registering a text transform marks existing nodes dirty,
  // which can restore Lexical's selection after focus has moved to a picker.
  useEffect(() => {
    const keepValidReference = (node: LexicalNode | null) => {
      if (!(node instanceof ComposerImageReferenceNode)) return;
      const prefix = node.getPreviousSibling()?.getTextContent().slice(-1) ?? "";
      const suffix = node.getNextSibling()?.getTextContent().slice(0, 1) ?? "";
      const match = matchComposerImageReferenceToken(`${prefix}${node.__label}${suffix}`);
      if (!match || match.start !== prefix.length) {
        node.replace($createTextNode(node.__label));
      }
    };
    const unregisterImages = editor.registerNodeTransform(
      ComposerImageReferenceNode,
      keepValidReference,
    );
    const unregisterText = editor.registerNodeTransform(TextNode, (node) => {
      if (isComposerInlineTokenNode(node)) return;
      keepValidReference(node.getPreviousSibling());
      keepValidReference(node.getNextSibling());
      const prefix = node.getPreviousSibling()?.getTextContent().slice(-1) ?? "";
      const suffix = node.getNextSibling()?.getTextContent().slice(0, 1) ?? "";
      const match = matchComposerImageReferenceToken(`${prefix}${node.getTextContent()}${suffix}`);
      if (!match) return;
      const start = match.start - prefix.length;
      const end = match.end - prefix.length;
      const splitNodes = node.splitText(start, end);
      const imageNode = start === 0 ? splitNodes[0] : splitNodes[1];
      imageNode?.replace(
        $createComposerImageReferenceNode(
          match.label,
          imageReferencesRef.current.find((image) => image.label === match.label)?.id,
        ),
      );
    });
    return () => {
      unregisterImages();
      unregisterText();
    };
  }, [editor]);

  return null;
}

function ComposerSlashCommandTransformPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerNodeTransform(TextNode, (node) => {
      if (isComposerInlineTokenNode(node)) {
        return;
      }
      const match = matchComposerSlashCommandChipToken(node.getTextContent());
      if (!match) {
        return;
      }
      const splitNodes = node.splitText(match.start, match.end);
      const commandNode = match.start === 0 ? splitNodes[0] : splitNodes[1];
      commandNode?.replace($createComposerSlashCommandNode(match.command));
    });
  }, [editor]);

  return null;
}

// Converts a bare URL into a link chip as soon as a delimiter follows it while typing, mirroring
// the read-only message bubble. The controlled value→editor sync never re-tokenizes user input
// (the editor text already equals the prompt string, so the rewrite is skipped), so live chipping
// must run as a node transform. A chip's text content is the raw URL, so the serialized prompt is
// unchanged and selection/length stay stable.
function ComposerLinkTransformPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    // registerNodeTransform(TextNode) fires only for plain text nodes; the chip subclasses have
    // their own node types and are skipped. The isComposerInlineTokenNode guard is defensive.
    return editor.registerNodeTransform(TextNode, (node) => {
      if (isComposerInlineTokenNode(node)) {
        return;
      }
      const match = matchComposerLinkToken(node.getTextContent(), {
        includeTrailingTokenAtEnd: false,
      });
      if (!match) {
        return;
      }
      const splitNodes = node.splitText(match.start, match.end);
      const urlNode = match.start === 0 ? splitNodes[0] : splitNodes[1];
      urlNode?.replace($createComposerLinkNode(match.url));
    });
  }, [editor]);

  return null;
}

// A paste whose entire payload is one bare URL chips immediately, with no trailing delimiter,
// matching how the sent-message bubble renders it. Mixed or prose pastes fall through to the
// default handler; ComposerLinkTransformPlugin then chips any delimiter-terminated URLs in them.
function ComposerLinkPastePlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        const clipboardData = event instanceof ClipboardEvent ? event.clipboardData : null;
        const url = parseBareComposerLink(clipboardData?.getData("text/plain") ?? "");
        if (!url) {
          return false;
        }
        // Command listeners already run inside an editor update, so read the selection and insert
        // synchronously here (a nested editor.update would be deferred, letting the default paste
        // also run — a double insert). When there is no caret to insert at, fall through to the
        // default paste so the URL is still pasted as text and the transform chips it later.
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) {
          return false;
        }
        event.preventDefault();
        selection.insertNodes([$createComposerLinkNode(url)]);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  return null;
}

// Thread mention chips resolve their provider icon from the sidebar summaries,
// which may not be loaded yet when a draft is restored (and can change after a
// provider handoff). Refresh the stored provider on existing chips whenever the
// summaries change so the icon never stays stale.
function ComposerThreadMentionProviderPlugin() {
  const [editor] = useLexicalComposerContext();
  const threadMentionSources = useStore(
    useMemo(() => createComposerThreadMentionSourcesSelector(), []),
  );
  const providerByThreadId = useMemo(
    () => new Map(threadMentionSources.map((source) => [source.id as string, source.provider])),
    [threadMentionSources],
  );

  useEffect(() => {
    const staleProvider = (node: ComposerMentionNode): boolean => {
      const threadId = node.getMentionThreadId();
      if (!threadId) return false;
      const provider = providerByThreadId.get(threadId);
      return provider !== undefined && provider !== node.getMentionProvider();
    };
    const needsUpdate = editor
      .getEditorState()
      .read(() => $nodesOfType(ComposerMentionNode).some(staleProvider));
    if (!needsUpdate) return;
    editor.update(
      () => {
        for (const node of $nodesOfType(ComposerMentionNode)) {
          if (!staleProvider(node)) continue;
          const provider = providerByThreadId.get(node.getMentionThreadId() ?? "");
          if (provider) node.setMentionProvider(provider);
        }
      },
      { tag: "history-merge" },
    );
  }, [editor, providerByThreadId]);

  return null;
}

// A sufficiently large text paste collapses into an attachment card instead of
// flooding the editor. Intercepting at the Lexical command level (rather than the
// React onPaste prop) is required: Lexical's own paste listener would otherwise
// insert the raw text before a bubbled React handler could preventDefault.
function ComposerBigPastePlugin(props: { onCollapsePastedText: (text: string) => void }) {
  const [editor] = useLexicalComposerContext();
  const onCollapseRef = useRef(props.onCollapsePastedText);

  useEffect(() => {
    onCollapseRef.current = props.onCollapsePastedText;
  }, [props.onCollapsePastedText]);

  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        const clipboardData = event instanceof ClipboardEvent ? event.clipboardData : null;
        if (!clipboardData) {
          return false;
        }
        // Image/file pastes are handled by the composer dropzone — never collapse them.
        if (clipboardData.files.length > 0) {
          return false;
        }
        const text = clipboardData.getData("text/plain");
        if (!shouldCollapsePastedText(text)) {
          return false;
        }
        event.preventDefault();
        onCollapseRef.current(text);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  return null;
}

function ComposerPromptEditorInner({
  value,
  cursor,
  terminalContexts,
  mentionReferences: mentionReferencesProp,
  imageReferences: imageReferencesProp,
  onOpenImageReference,
  disabled,
  placeholder,
  prediction,
  onAcceptPrediction,
  ariaLabel,
  className,
  singleLine,
  onRemoveTerminalContext,
  onCollapsePastedText,
  onChange,
  onCommandKeyDown,
  onPaste,
  editorRef,
}: ComposerPromptEditorInnerProps) {
  const mentionReferences = mentionReferencesProp ?? EMPTY_MENTION_REFERENCES;
  const imageReferences = imageReferencesProp ?? EMPTY_IMAGE_REFERENCES;
  const imageReferencesContext = useMemo(
    () => ({ references: imageReferences, onOpen: onOpenImageReference }),
    [imageReferences, onOpenImageReference],
  );
  const [editor] = useLexicalComposerContext();
  const isEditable = useLexicalEditable();
  const onChangeRef = useRef(onChange);
  const terminalContextsSignature = terminalContextSignature(terminalContexts);
  const terminalContextsSignatureRef = useRef(terminalContextsSignature);
  const mentionsSignature = mentionReferencesSignature(mentionReferences);
  const mentionsSignatureRef = useRef(mentionsSignature);
  const imagesSignature = imageReferencesSignature(imageReferences);
  const imagesSignatureRef = useRef(imagesSignature);
  const [initialSnapshot] = useState(() => {
    const initialCursor = clampCollapsedComposerCursor(value, cursor);
    return {
      value,
      cursor: initialCursor,
      expandedCursor: expandCollapsedComposerCursor(value, initialCursor),
      selectionCollapsed: true,
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
  });
  const snapshotRef = useRef(initialSnapshot);
  const isApplyingControlledUpdateRef = useRef(false);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  // Disabling the editor (e.g. while a turn dispatch is connecting) turns off
  // contenteditable, which drops browser focus to <body>. Remember whether the
  // composer owned focus at disable time and hand it back once re-enabled, so
  // sending a message never silently kicks the user out of the input.
  const restoreFocusOnEnableRef = useRef(false);
  useEffect(() => {
    if (disabled) {
      const rootElement = editor.getRootElement();
      restoreFocusOnEnableRef.current = Boolean(
        rootElement && document.hasFocus() && document.activeElement === rootElement,
      );
      editor.setEditable(false);
      return;
    }
    editor.setEditable(true);
  }, [disabled, editor]);

  useEffect(() => {
    // ContentEditable commits its editable state separately from setEditable().
    // Wait for that commit, and preserve any control/window chosen in the meantime.
    if (disabled || !isEditable || !restoreFocusOnEnableRef.current) return;
    restoreFocusOnEnableRef.current = false;
    const rootElement = editor.getRootElement();
    if (
      document.hasFocus() &&
      (document.activeElement === document.body || document.activeElement === rootElement)
    ) {
      rootElement?.focus();
    }
  }, [disabled, editor, isEditable]);

  useLayoutEffect(() => {
    const previousSnapshot = snapshotRef.current;
    // Local edits already carry a bounded cursor from the Lexical change event.
    const normalizedCursor =
      previousSnapshot.value === value && previousSnapshot.cursor === cursor
        ? cursor
        : clampCollapsedComposerCursor(value, cursor);
    const contextsChanged = terminalContextsSignatureRef.current !== terminalContextsSignature;
    const mentionsChanged = mentionsSignatureRef.current !== mentionsSignature;
    const imagesChanged = imagesSignatureRef.current !== imagesSignature;
    if (
      previousSnapshot.value === value &&
      previousSnapshot.cursor === normalizedCursor &&
      !contextsChanged &&
      !mentionsChanged &&
      !imagesChanged
    ) {
      return;
    }

    snapshotRef.current = {
      value,
      cursor: normalizedCursor,
      expandedCursor: expandCollapsedComposerCursor(value, normalizedCursor),
      selectionCollapsed: true,
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    terminalContextsSignatureRef.current = terminalContextsSignature;
    mentionsSignatureRef.current = mentionsSignature;
    imagesSignatureRef.current = imagesSignature;

    const rootElement = editor.getRootElement();
    const isFocused = Boolean(
      rootElement && document.hasFocus() && document.activeElement === rootElement,
    );
    if (
      previousSnapshot.value === value &&
      !contextsChanged &&
      !mentionsChanged &&
      !imagesChanged &&
      !isFocused
    ) {
      return;
    }

    isApplyingControlledUpdateRef.current = true;
    const updateTags = isFocused ? [] : [SKIP_DOM_SELECTION_TAG];
    if (imagesChanged && previousSnapshot.value === value) updateTags.push("history-merge");
    editor.update(
      () => {
        const shouldRewriteEditorState =
          previousSnapshot.value !== value || contextsChanged || mentionsChanged || imagesChanged;
        if (shouldRewriteEditorState) {
          $setComposerEditorPrompt(value, terminalContexts, mentionReferences, imageReferences);
        }
        if (shouldRewriteEditorState || isFocused) {
          $setSelectionAtComposerOffset(normalizedCursor);
        }
      },
      // Keep Lexical's draft cursor current without moving the user's DOM selection.
      { tag: updateTags },
    );
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [
    cursor,
    editor,
    mentionReferences,
    imageReferences,
    imagesSignature,
    mentionsSignature,
    terminalContexts,
    terminalContextsSignature,
    value,
  ]);

  const focusAt = useCallback(
    (nextCursor: number) => {
      const rootElement = editor.getRootElement();
      if (!rootElement) return;
      const boundedCursor = clampCollapsedComposerCursor(snapshotRef.current.value, nextCursor);
      rootElement.focus();
      editor.update(() => {
        $setSelectionAtComposerOffset(boundedCursor);
      });
      snapshotRef.current = {
        value: snapshotRef.current.value,
        cursor: boundedCursor,
        expandedCursor: expandCollapsedComposerCursor(snapshotRef.current.value, boundedCursor),
        selectionCollapsed: true,
        terminalContextIds: snapshotRef.current.terminalContextIds,
      };
      onChangeRef.current(
        snapshotRef.current.value,
        boundedCursor,
        snapshotRef.current.expandedCursor,
        false,
        snapshotRef.current.terminalContextIds,
      );
    },
    [editor],
  );

  const claimFocusAtEnd = useCallback(() => {
    const rootElement = editor.getRootElement();
    if (!rootElement) return;
    const endCursor = collapseExpandedComposerCursor(
      snapshotRef.current.value,
      snapshotRef.current.value.length,
    );
    rootElement.focus();
    // Same guard as a controlled update: the caret move must not surface as a user edit.
    isApplyingControlledUpdateRef.current = true;
    editor.update(() => {
      $setSelectionAtComposerOffset(endCursor);
    });
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [editor]);

  const blurEditor = useCallback(() => {
    editor.getRootElement()?.blur();
  }, [editor]);

  // Keep global shortcuts decoupled from Lexical's root element details.
  const isEditorFocused = useCallback(() => {
    const rootElement = editor.getRootElement();
    return Boolean(
      rootElement &&
      typeof document !== "undefined" &&
      document.hasFocus() &&
      document.activeElement === rootElement,
    );
  }, [editor]);

  const readSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
    selectionCollapsed: boolean;
    terminalContextIds: string[];
  } => {
    let snapshot = snapshotRef.current;
    editor.getEditorState().read(() => {
      const selection = $getSelection();
      const selectionCollapsed = !$isRangeSelection(selection) || selection.isCollapsed();
      const nextValue = $getRoot().getTextContent();
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(snapshotRef.current.cursor),
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(snapshotRef.current.expandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      snapshot = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        selectionCollapsed,
        terminalContextIds,
      };
    });
    snapshotRef.current = snapshot;
    return snapshot;
  }, [editor]);

  useImperativeHandle(
    editorRef,
    () => ({
      blur: blurEditor,
      focus: () => {
        focusAt(snapshotRef.current.cursor);
      },
      focusAt,
      focusAtEnd: () => {
        focusAt(
          collapseExpandedComposerCursor(
            snapshotRef.current.value,
            snapshotRef.current.value.length,
          ),
        );
      },
      claimFocusAtEnd,
      isFocused: isEditorFocused,
      readSnapshot,
    }),
    [blurEditor, claimFocusAtEnd, focusAt, isEditorFocused, readSnapshot],
  );

  const handleEditorChange = useCallback((editorState: EditorState) => {
    editorState.read(() => {
      const selection = $getSelection();
      const selectionCollapsed = !$isRangeSelection(selection) || selection.isCollapsed();
      const nextValue = $getRoot().getTextContent();
      const {
        cursor: nextCursor,
        left,
        right,
      } = resolveComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(snapshotRef.current.cursor),
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(snapshotRef.current.expandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      const previousSnapshot = snapshotRef.current;
      if (
        previousSnapshot.value === nextValue &&
        previousSnapshot.cursor === nextCursor &&
        previousSnapshot.expandedCursor === nextExpandedCursor &&
        previousSnapshot.terminalContextIds.length === terminalContextIds.length &&
        previousSnapshot.terminalContextIds.every((id, index) => id === terminalContextIds[index])
      ) {
        return;
      }
      if (isApplyingControlledUpdateRef.current) {
        return;
      }
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        selectionCollapsed,
        terminalContextIds,
      };
      onChangeRef.current(
        nextValue,
        nextCursor,
        nextExpandedCursor,
        left || right,
        terminalContextIds,
      );
    });
  }, []);

  return (
    <ComposerRemoveTerminalContextContext.Provider value={onRemoveTerminalContext}>
      <ComposerImageReferencesContext.Provider value={imageReferencesContext}>
        {/* The prediction shares the editor's viewport without letting a narrow composer
            grow past the draft's scroll limit. */}
        <div className={cn("relative", prediction && ["grid", COMPOSER_TEXT_SCROLL_CLASS_NAME])}>
          <PlainTextPlugin
            contentEditable={
              <ContentEditable
                className={cn(
                  "block w-full whitespace-pre-wrap break-words bg-transparent text-foreground focus:outline-none",
                  // The shared grid scrolls the ghost and its editable hit area together.
                  !prediction && COMPOSER_TEXT_SCROLL_CLASS_NAME,
                  COMPOSER_EDITOR_TYPOGRAPHY_CLASS_NAME,
                  COMPOSER_EDITOR_MIN_HEIGHT_CLASS_NAME,
                  COMPOSER_EDITOR_CONTENT_RESET_CLASS_NAME,
                  singleLine && "min-h-[1lh]",
                  prediction && "col-start-1 row-start-1",
                  className,
                )}
                data-testid="composer-editor"
                aria-placeholder={prediction || placeholder}
                aria-label={ariaLabel}
                placeholder={<span />}
                onPaste={onPaste}
              />
            }
            placeholder={
              terminalContexts.length > 0 ? null : prediction ? (
                <ComposerPredictionGhost
                  suggestion={prediction}
                  disabled={disabled || !isEditable || value.length > 0}
                  onAccept={
                    onAcceptPrediction
                      ? () => {
                          if (editor.isComposing()) return;
                          if (onAcceptPrediction({ suggestion: prediction })) {
                            editor.getRootElement()?.focus();
                          }
                        }
                      : undefined
                  }
                  className="col-start-1 row-start-1 self-start"
                />
              ) : (
                <div
                  className={cn(
                    "pointer-events-none absolute inset-0",
                    COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME,
                    COMPOSER_EDITOR_TYPOGRAPHY_CLASS_NAME,
                    singleLine && "truncate",
                  )}
                  dir="auto"
                  data-testid="composer-placeholder"
                >
                  {placeholder}
                </div>
              )
            }
            ErrorBoundary={LexicalErrorBoundary}
          />
          <OnChangePlugin onChange={handleEditorChange} />
          <ComposerCommandKeyPlugin {...(onCommandKeyDown ? { onCommandKeyDown } : {})} />
          <ComposerInlineTokenArrowPlugin />
          <ComposerInlineTokenSelectionNormalizePlugin />
          <ComposerInlineTokenDeletePlugin />
          <ComposerSlashCommandTransformPlugin />
          <ComposerLinkTransformPlugin />
          <ComposerImageReferenceTransformPlugin imageReferences={imageReferences} />
          <ComposerLinkPastePlugin />
          <ComposerThreadMentionProviderPlugin />
          {onCollapsePastedText ? (
            <ComposerBigPastePlugin onCollapsePastedText={onCollapsePastedText} />
          ) : null}
          <HistoryPlugin />
        </div>
      </ComposerImageReferencesContext.Provider>
    </ComposerRemoveTerminalContextContext.Provider>
  );
}

export const ComposerPromptEditor = forwardRef<
  ComposerPromptEditorHandle,
  ComposerPromptEditorProps
>(function ComposerPromptEditor(
  {
    value,
    cursor,
    terminalContexts,
    mentionReferences,
    imageReferences,
    onOpenImageReference,
    disabled,
    placeholder,
    prediction,
    onAcceptPrediction,
    ariaLabel,
    className,
    singleLine,
    onRemoveTerminalContext,
    onCollapsePastedText,
    onChange,
    onCommandKeyDown,
    onPaste,
  },
  ref,
) {
  const initialValueRef = useRef(value);
  const initialTerminalContextsRef = useRef(terminalContexts);
  // Normalize once at the wrapper boundary so the inner editor can treat mention refs as concrete.
  const normalizedMentionReferences = mentionReferences ?? [];
  const initialMentionReferencesRef = useRef(normalizedMentionReferences);
  const normalizedImageReferences = imageReferences ?? EMPTY_IMAGE_REFERENCES;
  const initialImageReferencesRef = useRef(normalizedImageReferences);
  const initialConfig: InitialConfigType = {
    namespace: "synara-composer-editor",
    editable: true,
    nodes: [...COMPOSER_NODE_CLASSES],
    editorState: () => {
      $setComposerEditorPrompt(
        initialValueRef.current,
        initialTerminalContextsRef.current,
        initialMentionReferencesRef.current,
        initialImageReferencesRef.current,
      );
    },
    onError: (error) => {
      throw error;
    },
  };

  return (
    <LexicalComposer key={COMPOSER_EDITOR_HMR_KEY} initialConfig={initialConfig}>
      <ComposerPromptEditorInner
        value={value}
        cursor={cursor}
        terminalContexts={terminalContexts}
        mentionReferences={normalizedMentionReferences}
        imageReferences={normalizedImageReferences}
        {...(onOpenImageReference ? { onOpenImageReference } : {})}
        disabled={disabled}
        placeholder={placeholder}
        prediction={prediction}
        onAcceptPrediction={onAcceptPrediction}
        ariaLabel={ariaLabel}
        onRemoveTerminalContext={onRemoveTerminalContext}
        onChange={onChange}
        onPaste={onPaste}
        editorRef={ref}
        {...(onCollapsePastedText ? { onCollapsePastedText } : {})}
        {...(onCommandKeyDown ? { onCommandKeyDown } : {})}
        {...(className ? { className } : {})}
        {...(singleLine ? { singleLine } : {})}
      />
    </LexicalComposer>
  );
});
