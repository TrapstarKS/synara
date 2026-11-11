import { isProductAnalyticsCommand } from "@synara/contracts/productAnalytics";
import { describe, expect, it } from "vitest";

import { isBuiltInComposerSlashCommandName } from "./composerSlashCommands";

describe("fork composer commands", () => {
  it.each(["btw", "mcp", "chrome", "claude-in-chrome"])(
    "keeps %s available to parsing and the finite telemetry vocabulary",
    (command) => {
      expect(isBuiltInComposerSlashCommandName(` /${command.toUpperCase()} `)).toBe(true);
      expect(isProductAnalyticsCommand(`slash:${command}`)).toBe(true);
    },
  );

  it("excludes user-defined names from the telemetry vocabulary", () => {
    expect(isProductAnalyticsCommand("slash:private-project-command")).toBe(false);
    expect(isProductAnalyticsCommand("slash:custom")).toBe(true);
  });
});
