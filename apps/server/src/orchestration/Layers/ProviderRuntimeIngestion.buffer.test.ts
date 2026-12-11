import { TurnId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  appendCappedBufferedText,
  sessionStatusForStateChange,
} from "./ProviderRuntimeIngestion.ts";

describe("ProviderRuntimeIngestion buffered text helpers", () => {
  it("caps appended buffered text with a truncation marker", () => {
    const result = appendCappedBufferedText("abcdef", "ghijklmnopqrstuvwxyz", 20);

    expect(result).toBe("abcde... [truncated]");
    expect(result.length).toBeLessThanOrEqual(20);
  });
});

describe("sessionStatusForStateChange", () => {
  const turnId = TurnId.makeUnsafe("turn-live");

  it("keeps a live turn running when the provider reports a starting state mid-turn", () => {
    expect(sessionStatusForStateChange("starting", turnId)).toBe("running");
  });

  it("keeps starting when no turn is in flight", () => {
    expect(sessionStatusForStateChange("starting", null)).toBe("starting");
  });

  it("maps waiting to running and passes other states through", () => {
    expect(sessionStatusForStateChange("waiting", null)).toBe("running");
    expect(sessionStatusForStateChange("ready", turnId)).toBe("ready");
    expect(sessionStatusForStateChange("stopped", turnId)).toBe("stopped");
    expect(sessionStatusForStateChange("error", turnId)).toBe("error");
    expect(sessionStatusForStateChange("running", null)).toBe("running");
  });
});
