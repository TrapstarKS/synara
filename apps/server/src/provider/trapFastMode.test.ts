import { describe, expect, it } from "vitest";

import {
  TRAPFAST_BLOCK_BYTES,
  TRAPFAST_COORDINATOR_BLOCK,
  TRAPFAST_MAIN_WITH_WAKE_BLOCK,
  TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK,
  TRAPFAST_OFF_BLOCK,
  TRAPFAST_REMINDER_BLOCK,
  TRAPFAST_WORKER_BLOCK,
  stripPromptBlocks,
  stripTrapFastBlocks,
  trapFastMainBlock,
  withPromptBlocks,
  wrapPromptBlock,
} from "./trapFastMode.ts";

const BLOCKS = {
  mainWithWake: TRAPFAST_MAIN_WITH_WAKE_BLOCK,
  mainWithoutWake: TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK,
  worker: TRAPFAST_WORKER_BLOCK,
  coordinator: TRAPFAST_COORDINATOR_BLOCK,
  reminder: TRAPFAST_REMINDER_BLOCK,
  off: TRAPFAST_OFF_BLOCK,
} as const;

// Byte ceilings per wrapped block (plan FAST-30/61).
const CEILINGS = {
  mainWithWake: 1_900,
  mainWithoutWake: 1_900,
  worker: 700,
  coordinator: 850,
  reminder: 200,
  off: 120,
} as const;

describe("TrapFast prompt blocks", () => {
  it("stays under the byte ceiling and exports the real sizes", () => {
    for (const [name, block] of Object.entries(BLOCKS)) {
      const key = name as keyof typeof BLOCKS;
      expect(TRAPFAST_BLOCK_BYTES[key]).toBe(Buffer.byteLength(block));
      expect(TRAPFAST_BLOCK_BYTES[key]).toBeLessThanOrEqual(CEILINGS[key]);
    }
  });

  it("is tag-delimited", () => {
    for (const block of Object.values(BLOCKS)) {
      expect(block.startsWith("<synara_trapfast>\n")).toBe(true);
      expect(block.endsWith("\n</synara_trapfast>")).toBe(true);
    }
  });

  it("names no model, tier or fast-mode setting", () => {
    const forbidden =
      /\bfast mode\b|\bfastMode\b|serviceTier|service tier|ultrafast|\b(claude|opus|sonnet|haiku|fable|gpt|codex|gemini|o3|o4)\b/i;
    for (const block of Object.values(BLOCKS)) {
      expect(block).not.toMatch(forbidden);
    }
  });

  it("picks the wake variant only with gateway control", () => {
    expect(trapFastMainBlock({ gatewayControlAvailable: true })).toBe(
      TRAPFAST_MAIN_WITH_WAKE_BLOCK,
    );
    expect(trapFastMainBlock({ gatewayControlAvailable: false })).toBe(
      TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK,
    );
    expect(TRAPFAST_MAIN_WITH_WAKE_BLOCK).toContain("the completion wake resumes you");
    expect(TRAPFAST_MAIN_WITH_WAKE_BLOCK).not.toContain("Batch independent reads");
    expect(TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK).toContain("Work still pending when you finish");
    expect(TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK).toContain("Batch independent reads");
    expect(TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK).not.toContain("completion wake");
  });

  it("states three verification levels and the four check states", () => {
    for (const block of [TRAPFAST_MAIN_WITH_WAKE_BLOCK, TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK]) {
      expect(block).toContain("Per change:");
      expect(block).toContain("Final pass,");
      expect(block).toContain("Expensive checks");
      for (const state of ["ran", "failed", "notRun", "skippedOptional"]) {
        expect(block).toContain(state);
      }
      expect(block).not.toMatch(/skip required/i);
    }
  });
});

describe("prompt block composer", () => {
  it("wraps a body in any valid tag and rejects unsafe tags", () => {
    expect(wrapPromptBlock("synara_orq", "body")).toBe("<synara_orq>\nbody\n</synara_orq>");
    expect(() => wrapPromptBlock("x>y", "body")).toThrow();
    expect(() => wrapPromptBlock("", "body")).toThrow();
  });

  it("prepends missing blocks in order, exactly once", () => {
    const other = wrapPromptBlock("synara_orq", "orchestra");
    const once = withPromptBlocks({
      text: "Do the task",
      blocks: [TRAPFAST_REMINDER_BLOCK, other, TRAPFAST_REMINDER_BLOCK],
    });
    expect(once).toBe(`${TRAPFAST_REMINDER_BLOCK}\n\n${other}\n\nDo the task`);
    expect(withPromptBlocks({ text: once, blocks: [TRAPFAST_REMINDER_BLOCK, other] })).toBe(once);
    expect(withPromptBlocks({ text: "", blocks: [other] })).toBe(other);
    expect(withPromptBlocks({ text: "hi", blocks: [] })).toBe("hi");
  });

  it("strips composed TrapFast blocks and keeps the user's text and other blocks", () => {
    const other = wrapPromptBlock("synara_orq", "orchestra");
    const main = trapFastMainBlock({ gatewayControlAvailable: true });
    const composed = withPromptBlocks({
      text: "Do the task",
      blocks: [main, TRAPFAST_REMINDER_BLOCK, other],
    });
    expect(stripTrapFastBlocks(composed)).toBe(`${other}\n\nDo the task`);
    expect(stripPromptBlocks(stripTrapFastBlocks(composed), "synara_orq")).toBe("Do the task");
    expect(stripTrapFastBlocks(TRAPFAST_OFF_BLOCK)).toBe("");
    expect(stripTrapFastBlocks("Explain <synara_trapfast> tags")).toBe(
      "Explain <synara_trapfast> tags",
    );
    expect(() => stripPromptBlocks("text", "x>y")).toThrow();
  });
});
