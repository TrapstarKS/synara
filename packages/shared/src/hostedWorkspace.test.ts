import { describe, expect, it } from "vitest";
import { normalizeHostedWorkspaceOrigin } from "./hostedWorkspace";

describe("normalizeHostedWorkspaceOrigin", () => {
  it("shares only the normalized HTTPS origin", () => {
    expect(
      normalizeHostedWorkspaceOrigin(" HTTPS://Workspace.Example:443/app?token=private#secret "),
    ).toBe("https://workspace.example");
  });

  it.each([
    "",
    "not a URL",
    "http://workspace.example",
    "http://localhost:3000",
    "https://user:password@workspace.example",
    `https://workspace.example/${"a".repeat(4096)}`,
  ])("rejects an invalid shared workspace URL: %s", (value) => {
    expect(normalizeHostedWorkspaceOrigin(value)).toBeNull();
  });
});
