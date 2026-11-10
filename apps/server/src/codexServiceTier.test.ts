import { describe, expect, it } from "vitest";

import { resolveCodexServiceTier } from "./codexServiceTier.ts";

describe("resolveCodexServiceTier", () => {
  it("maps the speed options onto Codex service tiers", () => {
    const tier = (options?: { fastMode?: boolean; ultrafastMode?: boolean }) =>
      resolveCodexServiceTier({
        provider: "codex",
        model: "gpt-6-astra",
        ...(options ? { options } : {}),
      } as never);
    expect(tier()).toBeUndefined();
    expect(tier({ fastMode: false, ultrafastMode: true })).toBe("default");
    expect(tier({ fastMode: true })).toBe("fast");
    expect(tier({ fastMode: true, ultrafastMode: true })).toBe("ultrafast");
  });
});
