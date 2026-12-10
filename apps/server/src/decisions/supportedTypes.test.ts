import type { DecisionResolverConfig, DecisionType } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { jevFallbackPricePerMInput } from "./adapters/jev.ts";
import { resolverSupportsType } from "./resolution.ts";

const TYPES: ReadonlyArray<DecisionType> = [
  "single_choice",
  "multi_choice",
  "boolean",
  "scale",
  "percent",
  "weighted_split",
  "ranking",
  "number",
  "structured",
];
const openai = (api?: "decisions" | "responses"): DecisionResolverConfig => ({
  kind: "openai",
  ...(api === undefined ? {} : { api }),
  model: "gpt-6-luna",
  pricePerMInput: 0.1,
  pricePerMOutput: 0,
});

describe("resolverSupportsType", () => {
  it("lets OpenAI Decisions answer everything except structured JSON", () => {
    const supported = TYPES.filter((type) =>
      resolverSupportsType("openai", type, openai("decisions")),
    );
    expect(supported).toEqual(TYPES.filter((type) => type !== "structured"));
  });

  it("keeps the Responses API, saved or default, answering every type", () => {
    for (const config of [openai(), openai("responses")]) {
      expect(TYPES.every((type) => resolverSupportsType("openai", type, config))).toBe(true);
    }
    // No config (a caller that knows only the kind) stays permissive.
    expect(resolverSupportsType("openai", "structured")).toBe(true);
  });

  it("keeps Jev and Clef off structured", () => {
    const clef: DecisionResolverConfig = { kind: "jev", via: "experiential", model: "clef" };
    expect(resolverSupportsType("jev", "structured", clef)).toBe(false);
    expect(resolverSupportsType("jev", "ranking", clef)).toBe(true);
  });
});

describe("jevFallbackPricePerMInput", () => {
  it("prices Clef at 0.24 and any other Jev model at 0.042 per million input tokens", () => {
    expect(jevFallbackPricePerMInput({ kind: "jev", via: "experiential", model: "clef" })).toBe(
      0.24,
    );
    expect(jevFallbackPricePerMInput({ kind: "jev", via: "typesafe", model: "jev-latest" })).toBe(
      0.042,
    );
  });
});
