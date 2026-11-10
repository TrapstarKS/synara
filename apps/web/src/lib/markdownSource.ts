import type { Text } from "mdast";
import { decodeString } from "micromark-util-decode-string";

type Point = NonNullable<Text["position"]>["start"];

export function advancePoint(start: Point, raw: string): Point {
  const lines = raw.split("\n");
  return {
    line: start.line + lines.length - 1,
    column: lines.length === 1 ? start.column + raw.length : lines[lines.length - 1]!.length + 1,
    offset: (start.offset ?? 0) + raw.length,
  };
}

// Decoded escapes/entities need separate spans to retain following source offsets.
export function sourceTextNodes(raw: string, start: Point): Text[] {
  const nodes: Text[] = [];
  let cursor = 0;
  let point = start;
  const append = (part: string) => {
    if (!part) return;
    const end = advancePoint(point, part);
    nodes.push({ type: "text", value: decodeString(part), position: { start: point, end } });
    point = end;
  };
  for (const match of raw.matchAll(/\\[!-/:-@[-`{-~]|&(?:#[\da-fx]+|[\da-z]+);/gi)) {
    append(raw.slice(cursor, match.index));
    append(match[0]);
    cursor = match.index + match[0].length;
  }
  append(raw.slice(cursor));
  return nodes;
}

export function isMarkdownEscaped(raw: string, index: number): boolean {
  let slashCount = 0;
  while (raw[--index] === "\\") slashCount++;
  return slashCount % 2 === 1;
}

export function findMarkdownBracketEnd(value: string, startIndex: number): number {
  let depth = 0;
  for (let cursor = startIndex; cursor < value.length; cursor++) {
    if (value[cursor] === "\\") {
      cursor++;
    } else if (value[cursor] === "[") {
      depth++;
    } else if (value[cursor] === "]" && --depth === 0) {
      return cursor;
    }
  }
  return -1;
}
