import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { DEFAULT_SERVER_SETTINGS, ServerSettings, ServerSettingsPatch } from "./settings";

describe("ServerSettings continueThreadsAfterRestart", () => {
  it("decoding old settings keeps the continueThreadsAfterRestart default", () => {
    const decoded = Schema.decodeUnknownSync(ServerSettings)({ autoResumeAfterUsageLimits: true });
    expect(decoded.continueThreadsAfterRestart).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.continueThreadsAfterRestart).toBe(true);
  });

  it("accepts continueThreadsAfterRestart in the settings patch", () => {
    expect(
      Schema.decodeUnknownSync(ServerSettingsPatch)({ continueThreadsAfterRestart: false }),
    ).toEqual({ continueThreadsAfterRestart: false });
  });
});

describe("ServerSettings desktopBackgroundUpdate", () => {
  it("defaults to off for old settings", () => {
    expect(Schema.decodeUnknownSync(ServerSettings)({}).desktopBackgroundUpdate).toBe("off");
    expect(DEFAULT_SERVER_SETTINGS.desktopBackgroundUpdate).toBe("off");
  });

  it("accepts the known modes in the patch and rejects others", () => {
    expect(
      Schema.decodeUnknownSync(ServerSettingsPatch)({
        desktopBackgroundUpdate: "download-and-install-on-quit",
      }),
    ).toEqual({ desktopBackgroundUpdate: "download-and-install-on-quit" });
    expect(() =>
      Schema.decodeUnknownSync(ServerSettingsPatch)({ desktopBackgroundUpdate: "always" }),
    ).toThrow();
  });
});

describe("ServerSettings Claude Auto Basic slot and judge", () => {
  const decode = Schema.decodeUnknownSync(ServerSettings);
  const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

  it("keeps Basic unset for settings saved before it existed", () => {
    const { autoRouting } = decode({ providers: { claudeAgent: {} } }).providers.claudeAgent;
    expect(Object.keys(autoRouting.slots)).toEqual(["light", "standard", "heavy"]);
    expect(autoRouting).toMatchObject({
      classifier: false,
      judge: "model",
      judgeSlot: "light",
      judgeResolverId: "",
    });
  });

  it("decodes a Basic slot with a model and cheap effort defaults", () => {
    const { autoRouting } = decode({
      providers: {
        claudeAgent: { autoRouting: { slots: { basic: { model: "claude-haiku-5-5" } } } },
      },
    }).providers.claudeAgent;
    expect(autoRouting.slots.basic).toEqual({
      model: "claude-haiku-5-5",
      effort: "low",
      maxEffort: "low",
    });
    expect(() =>
      decode({ providers: { claudeAgent: { autoRouting: { slots: { basic: {} } } } } }),
    ).toThrow();
  });

  it("patches Basic with a model, or clears it with null", () => {
    const patch = (basic: unknown) =>
      decodePatch({ providers: { claudeAgent: { autoRouting: { slots: { basic } } } } });
    expect(() => patch({ model: "claude-haiku-5-5", effort: "low" })).not.toThrow();
    expect(() => patch(null)).not.toThrow();
    expect(() => patch({ effort: "low" })).toThrow();
    expect(() => patch({ model: "claude-haiku-5-5", effort: "max" })).toThrow();
  });

  it("validates the judge settings and the default resolver", () => {
    const patch = (autoRouting: unknown) =>
      decodePatch({ providers: { claudeAgent: { autoRouting } } });
    expect(() =>
      patch({ classifier: true, judge: "resolver", judgeSlot: "standard", judgeResolverId: "r-1" }),
    ).not.toThrow();
    expect(() => patch({ judge: "oracle" })).toThrow();
    expect(() => patch({ judgeSlot: "ultra" })).toThrow();
    expect(decode({}).decisionDefaultResolverId).toBe("");
    expect(decodePatch({ decisionDefaultResolverId: "r-1" })).toEqual({
      decisionDefaultResolverId: "r-1",
    });
  });
});
