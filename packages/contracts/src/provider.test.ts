import { describe, expect, it } from "vitest";
import { Schema } from "effect";

import { ProviderSendTurnInput, ProviderSessionStartInput } from "./provider";

const decodeProviderSessionStartInput = Schema.decodeUnknownSync(ProviderSessionStartInput);
const decodeProviderSendTurnInput = Schema.decodeUnknownSync(ProviderSendTurnInput);

describe("ProviderSessionStartInput", () => {
  it("rejects payloads without runtime mode", () => {
    expect(() =>
      decodeProviderSessionStartInput({
        threadId: "thread-1",
        provider: "codex",
      }),
    ).toThrow();
  });
});

describe("ProviderSendTurnInput", () => {
  it("decodes without trapFastMode", () => {
    expect(decodeProviderSendTurnInput({ threadId: "thread-1" }).trapFastMode).toBeUndefined();
  });

  it("keeps an explicit trapFastMode", () => {
    expect(
      decodeProviderSendTurnInput({ threadId: "thread-1", trapFastMode: true }).trapFastMode,
    ).toBe(true);
  });
});
