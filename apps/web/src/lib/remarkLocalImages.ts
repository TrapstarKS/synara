import { encodeFilePathForUrl } from "@synara/shared/fileUrls";
import type { Root, RootContent, Text } from "mdast";
import { decodeString } from "micromark-util-decode-string";

import { isLocalImageMarkdownSrc, normalizeMarkdownImagePath } from "./localImageUrls";
import {
  advancePoint,
  findMarkdownBracketEnd,
  isMarkdownEscaped,
  sourceTextNodes,
} from "./markdownSource";

export function parseLocalImageDestination(
  value: string,
): { path: string; title: string | null } | null {
  const destination = value.trim();
  const titled = /^(.*?)\s+(?:"([^"\r\n]*)"|'([^'\r\n]*)'|\(([^()\r\n]*)\))$/s.exec(destination);
  let path = destination;
  let title: string | null = null;
  if (titled && !isLocalImageMarkdownSrc(path)) {
    path = titled[1]!;
    title = titled[2] ?? titled[3] ?? titled[4] ?? null;
  }
  if (path.startsWith("<") && path.endsWith(">")) path = path.slice(1, -1);
  if (/[\r\n<>]/.test(path) || path.includes("\0") || !isLocalImageMarkdownSrc(path)) return null;
  return { path, title };
}

function findImageEnd(raw: string, start: number): number {
  let depth = 1;
  let quote = "";
  let angle = false;
  for (let index = start + 1; index < raw.length; index++) {
    const char = raw[index]!;
    if (quote) {
      if (char === quote && !isMarkdownEscaped(raw, index)) quote = "";
    } else if (angle) {
      if (char === ">") angle = false;
    } else if (char === "<") {
      angle = true;
    } else if ((char === '"' || char === "'") && /\s/.test(raw[index - 1]!)) {
      quote = char;
    } else if (char === "(") {
      depth++;
    } else if (char === ")" && --depth === 0) {
      return index;
    }
  }
  return -1;
}

function repairText(node: Text, source: string): RootContent[] | null {
  const start = node.position?.start;
  const end = node.position?.end.offset;
  if (start?.offset === undefined || end === undefined || !node.value.includes("![")) return null;
  const raw = source.slice(start.offset, end);
  // Container prefixes removed by Markdown are not displayed text to reconstruct.
  if (decodeString(raw).replaceAll("\r\n", "\n") !== node.value) return null;
  const parts: RootContent[] = [];
  let cursor = 0;
  let point = start;
  for (let index = raw.indexOf("!["); index !== -1; index = raw.indexOf("![", index + 2)) {
    if (isMarkdownEscaped(raw, index)) continue;
    const bracketEnd = findMarkdownBracketEnd(raw, index + 1);
    if (bracketEnd === -1) break;
    const gap = /^[ \t]*(?:\r?\n[ \t]*)?\(/.exec(raw.slice(bracketEnd + 1));
    if (!gap) continue;
    const opening = bracketEnd + gap[0].length;
    const closing = findImageEnd(raw, opening);
    if (closing === -1) break;
    const destination = parseLocalImageDestination(raw.slice(opening + 1, closing));
    if (!destination) {
      index = closing;
      continue;
    }
    const before = raw.slice(cursor, index);
    parts.push(...sourceTextNodes(before, point));
    point = advancePoint(point, before);
    const imageEnd = advancePoint(point, raw.slice(index, closing + 1));
    parts.push({
      type: "image",
      url: encodeFilePathForUrl(normalizeMarkdownImagePath(destination.path)),
      alt: decodeString(raw.slice(index + 2, bracketEnd)),
      title: destination.title,
      position: { start: point, end: imageEnd },
    });
    cursor = closing + 1;
    point = imageEnd;
    index = closing;
  }
  if (!parts.length) return null;
  parts.push(...sourceTextNodes(raw.slice(cursor), point));
  return parts;
}

// Recover local images rejected by CommonMark without rewriting stored text or positions.
export function remarkLocalImages() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    if (!source.includes("![")) return;
    function walk(parent: { children: RootContent[] }) {
      parent.children = parent.children.flatMap((node) => {
        if (node.type === "text") return repairText(node, source) ?? [node];
        if (
          !["link", "linkReference", "code", "inlineCode", "html"].includes(node.type) &&
          "children" in node
        ) {
          walk(node as { children: RootContent[] });
        }
        return [node];
      });
    }
    walk(tree);
  };
}
