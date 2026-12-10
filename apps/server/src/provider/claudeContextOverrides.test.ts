import { describe, expect, it } from "vitest";
import {
  getModelCapabilities,
  normalizeClaudeModelOptions,
  resolveApiModelId,
} from "@synara/shared/model";
import {
  resolveSelectedClaudeAutoCompactWindow,
  resolveClaudeApiModelIdContextWindowMaxTokens,
} from "./claudeTokenUsage";

describe("Claude explicit compact overrides", () => {
  it.each(["claude-opus-4-6", "claude-sonnet-4-6", "claude-fable-5-1", "claude-sonnet-5"])(
    "defaults %s to 200k and keeps explicit 1M and auto",
    (model) => {
      expect(normalizeClaudeModelOptions(model, { autoCompactWindow: "200k" })).toBeUndefined();
      expect(resolveSelectedClaudeAutoCompactWindow(model, undefined)).toBe(200_000);
      for (const [value, tokens] of [
        ["400k", 400_000],
        ["1m", 1_000_000],
      ] as const) {
        const options = normalizeClaudeModelOptions(model, { autoCompactWindow: value });
        expect(options?.autoCompactWindow).toBe(value);
        expect(resolveSelectedClaudeAutoCompactWindow(model, options?.autoCompactWindow)).toBe(
          tokens,
        );
      }
      const auto = normalizeClaudeModelOptions(model, { autoCompactWindow: "auto" });
      expect(auto?.autoCompactWindow).toBe("auto");
      expect(resolveSelectedClaudeAutoCompactWindow(model, "auto")).toBeUndefined();
      expect(getModelCapabilities("claudeAgent", model).contextWindowTokens).toBe(1_000_000);
    },
  );
  it.each([
    ["claude-opus-4-6", "1m"],
    ["claude-sonnet-4-6", "1m"],
    ["claude-opus-4-6", "400k"],
    ["claude-sonnet-4-6", "400k"],
  ] as const)("opts %s into extended context when %s is requested", (model, autoCompactWindow) => {
    const apiId = resolveApiModelId({
      provider: "claudeAgent",
      model,
      options: { autoCompactWindow },
    });
    expect(apiId).toBe(`${model}[1m]`);
    expect(resolveClaudeApiModelIdContextWindowMaxTokens(apiId)).toBe(1_000_000);
  });
});
