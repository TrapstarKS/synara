import { describe, expect, it } from "vitest";
import { Schema } from "effect";

import {
  ExternalMcpBotBinding,
  ExternalMcpCallerClaims,
  ExternalMcpCallerIdentityConfig,
  ExternalMcpCapability,
  ExternalMcpCreateIntegrationInput,
  ExternalMcpUpsertBotBindingInput,
  EXTERNAL_MCP_MAX_CAPABILITIES,
} from "./externalMcp";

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
  "decisions:use",
  "hubs:read",
  "hubs:write",
] as const;

const decodeCreate = Schema.decodeUnknownSync(ExternalMcpCreateIntegrationInput);

describe("ExternalMcpCapability", () => {
  it("accepts all 21 capabilities in one integration", () => {
    expect(ALL_CAPABILITIES).toHaveLength(21);
    expect(decodeCreate({ name: "bot", capabilities: ALL_CAPABILITIES }).capabilities).toEqual(
      ALL_CAPABILITIES,
    );
  });

  it("rejects unknown capabilities", () => {
    expect(() => Schema.decodeUnknownSync(ExternalMcpCapability)("events:write")).toThrow();
    expect(() => decodeCreate({ name: "bot", capabilities: ["events:write"] })).toThrow();
  });

  it("rejects more than EXTERNAL_MCP_MAX_CAPABILITIES entries", () => {
    const tooMany = Array.from(
      { length: EXTERNAL_MCP_MAX_CAPABILITIES + 1 },
      () => "projects:read" as const,
    );
    expect(() => decodeCreate({ name: "bot", capabilities: tooMany })).toThrow();
  });
});

const decodeBinding = Schema.decodeUnknownSync(ExternalMcpBotBinding);
const decodeUpsert = Schema.decodeUnknownSync(ExternalMcpUpsertBotBindingInput);

const off = { state: "off", expiresAt: null } as const;

const bcbBinding = {
  bindingId: "binding-bcb",
  integrationId: "integration-1",
  callerOrg: "org-pessoal",
  callerAgentId: "agent-bcb",
  agentLabel: "BCB",
  projectId: "project-abc",
  capabilities: ["projects:read", "tasks:create", "tasks:read", "tasks:write", "runtime:local"],
  writeGrants: {
    tasks: { state: "on", expiresAt: "2026-12-31T00:00:00.000Z" },
    interrupt: off,
    automations: off,
    memory: off,
  },
  runtimeCeiling: "full-access",
  envCeiling: "local",
  defaults: { provider: "claudeAgent", model: "claude-opus-5-5", environment: "local" },
  threadTitleTemplate: "Brainrot {key}",
  docPaths: ["AGENTS.md", "docs/release.md"],
  ownerNotes: "Publish only with the owner's explicit approval.",
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
};

const radarBinding = {
  ...bcbBinding,
  bindingId: "binding-radar",
  callerAgentId: "agent-radar",
  agentLabel: "Radar",
  projectId: "project-aws",
  capabilities: ["projects:read", "tasks:read"],
  writeGrants: { tasks: off, interrupt: off, automations: off, memory: off },
  runtimeCeiling: "approval-required",
  envCeiling: "worktree",
  defaults: {},
  threadTitleTemplate: "AWS {key}",
  docPaths: [],
  ownerNotes: "",
};

describe("ExternalMcpBotBinding", () => {
  it("decodes the BCB (ABC, local, full-access) and Radar (AWS, read-only) bindings", () => {
    expect(decodeBinding(bcbBinding).runtimeCeiling).toBe("full-access");
    expect(decodeBinding(radarBinding).capabilities).toEqual(["projects:read", "tasks:read"]);
  });

  it("rejects a title template without {key}", () => {
    expect(() => decodeBinding({ ...bcbBinding, threadTitleTemplate: "Brainrot" })).toThrow();
  });

  it("rejects owner notes above 4096 characters", () => {
    expect(() => decodeBinding({ ...bcbBinding, ownerNotes: "x".repeat(4097) })).toThrow();
    expect(decodeBinding({ ...bcbBinding, ownerNotes: "x".repeat(4096) }).ownerNotes).toHaveLength(
      4096,
    );
  });
});

describe("ExternalMcpUpsertBotBindingInput", () => {
  it("accepts a new binding without id and rejects excess properties", () => {
    const { bindingId: _id, createdAt: _c, updatedAt: _u, ...input } = bcbBinding;
    expect(decodeUpsert(input).bindingId).toBeUndefined();
    expect(() => decodeUpsert({ ...input, extra: true })).toThrow();
  });
});

describe("ExternalMcpCallerClaims", () => {
  it("accepts extra claims from newer agentes.chat builds", () => {
    const claims = Schema.decodeUnknownSync(ExternalMcpCallerClaims)({
      iss: "https://bots.traphub.xyz",
      aud: "hub.example",
      org: "org-pessoal",
      agent: "agent-bcb",
      conn: "conn-1",
      iat: 1_765_000_000,
      exp: 1_765_000_060,
      jti: "jti-1",
      user: "user-1",
      futureClaim: "ignored",
    });
    expect(claims.agent).toBe("agent-bcb");
  });

  it("requires agent and conn", () => {
    expect(() =>
      Schema.decodeUnknownSync(ExternalMcpCallerClaims)({
        iss: "i",
        aud: "a",
        org: "o",
        iat: 1,
        exp: 2,
        jti: "j",
      }),
    ).toThrow();
  });
});

describe("ExternalMcpCallerIdentityConfig", () => {
  it("rejects excess properties", () => {
    const config = { required: true, issuer: "i", audience: "a", org: "o" };
    expect(Schema.decodeUnknownSync(ExternalMcpCallerIdentityConfig)(config)).toEqual(config);
    expect(() =>
      Schema.decodeUnknownSync(ExternalMcpCallerIdentityConfig)({ ...config, secret: "x" }),
    ).toThrow();
  });
});
