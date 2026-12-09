import { describe, expect, it } from "vitest";
import { Schema } from "effect";

import { ExternalMcpCapability, ExternalMcpCreateIntegrationInput } from "./externalMcp";

const ALL_CAPABILITIES = [
  "projects:read",
  "tasks:create",
  "tasks:wait",
  "tasks:read",
  "tasks:read-project",
  "tasks:write",
  "automations:read",
  "automations:write",
  "runtime:local",
  "runtime:full-access",
  "computer:control",
  "changes:read",
  "activity:read",
  "memory:read",
  "memory:write",
  "library:read",
  "instructions:read",
  "events:ack",
] as const;

const decodeCreate = Schema.decodeUnknownSync(ExternalMcpCreateIntegrationInput);

describe("ExternalMcpCapability", () => {
  it("accepts all 18 capabilities in one integration", () => {
    expect(ALL_CAPABILITIES).toHaveLength(18);
    expect(decodeCreate({ name: "bot", capabilities: ALL_CAPABILITIES }).capabilities).toEqual(
      ALL_CAPABILITIES,
    );
  });

  it("rejects unknown capabilities", () => {
    expect(() => Schema.decodeUnknownSync(ExternalMcpCapability)("events:write")).toThrow();
    expect(() => decodeCreate({ name: "bot", capabilities: ["events:write"] })).toThrow();
  });

  it("rejects more than 18 entries", () => {
    expect(() =>
      decodeCreate({ name: "bot", capabilities: [...ALL_CAPABILITIES, "projects:read"] }),
    ).toThrow();
  });
});
