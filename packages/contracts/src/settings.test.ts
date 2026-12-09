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
