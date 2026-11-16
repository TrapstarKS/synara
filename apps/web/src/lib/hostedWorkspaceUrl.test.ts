import { describe, expect, it } from "vitest";

import {
  hostedWorkspaceDevicesUrl,
  hostedWorkspaceSameSite,
  normalizeHostedWorkspaceUrl,
} from "./hostedWorkspaceUrl";

describe("normalizeHostedWorkspaceUrl", () => {
  it.each([
    [
      " https://workspace.example/path?view=agents#home ",
      "https://workspace.example/path?view=agents#home",
    ],
    ["https://internal", "https://internal/"],
    ["http://localhost:8080", "http://localhost:8080/"],
    ["http://127.0.0.2:8080", "http://127.0.0.2:8080/"],
    ["http://[::1]:8080", "http://[::1]:8080/"],
  ])("accepts %s", (value, expected) => {
    expect(normalizeHostedWorkspaceUrl(value)).toBe(expected);
  });

  it.each([
    "",
    "workspace.example",
    "https://",
    "javascript:alert(1)",
    "file:///tmp/workspace.html",
    "http://workspace.example",
    "http://192.168.1.2",
    "http://localhost.example",
    "https://user:password@workspace.example",
    "https://user@workspace.example",
    `https://workspace.example/${"a".repeat(4096)}`,
  ])("rejects %s", (value) => {
    expect(normalizeHostedWorkspaceUrl(value)).toBeNull();
  });
});

describe("hostedWorkspaceDevicesUrl", () => {
  it("opens devices for the current workspace", () => {
    expect(hostedWorkspaceDevicesUrl("https://workspace.example/org/abc-123/dm/agent/lodi")).toBe(
      "https://workspace.example/org/abc-123/settings/devices",
    );
    expect(hostedWorkspaceDevicesUrl("https://workspace.example/login")).toBeNull();
  });
});

describe("hostedWorkspaceSameSite", () => {
  it("embeds only from the workspace's own site", () => {
    expect(hostedWorkspaceSameSite("https://bots.traphub.xyz/", "synara.traphub.xyz")).toBe(true);
    expect(hostedWorkspaceSameSite("https://bots.traphub.xyz/", "mac.tail1234.ts.net")).toBe(false);
    expect(hostedWorkspaceSameSite("https://internal/", "internal")).toBe(false);
    expect(hostedWorkspaceSameSite("not a url", "synara.traphub.xyz")).toBe(false);
  });
});
