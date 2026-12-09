import type { ExternalMcpBotBinding, ExternalMcpCapability } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import type { ExternalMcpVerifiedClient } from "../Services/ExternalMcpService";
import {
  bindingGrantsCapability,
  narrowExternalMcpClientToCapability,
  resolveExternalMcpCallerScope,
} from "./ExternalMcpGateway";

const binding = (
  projectId: string,
  capabilities: ReadonlyArray<ExternalMcpCapability>,
): ExternalMcpBotBinding =>
  ({ projectId, capabilities: [...capabilities] }) as unknown as ExternalMcpBotBinding;

const integrationClient = (): ExternalMcpVerifiedClient =>
  ({
    integration: { integrationId: "one" },
    capabilities: new Set<ExternalMcpCapability>([
      "projects:read",
      "memory:read",
      "library:read",
      "tasks:create",
      "computer:control",
    ]),
    allowedProjectIds: new Set(["alpha", "beta", "gamma"]),
  }) as unknown as ExternalMcpVerifiedClient;

describe("per-binding capability scope", () => {
  // alpha's binding reads memory and drives the computer; beta's only reads projects and creates.
  const bound = resolveExternalMcpCallerScope(integrationClient(), {
    claims: { agent: "agent-radar", conn: "conn" },
    bindings: [
      binding("alpha", ["projects:read", "memory:read", "computer:control"]),
      binding("beta", ["projects:read", "tasks:create"]),
    ],
    required: true,
  } as never).client;

  it("does not lend one binding's capability to another bound project", () => {
    expect(bound.capabilities.has("memory:read")).toBe(true);
    const memory = narrowExternalMcpClientToCapability(bound, "memory:read");
    expect([...memory.allowedProjectIds]).toEqual(["alpha"]);
    const create = narrowExternalMcpClientToCapability(bound, "tasks:create");
    expect([...create.allowedProjectIds]).toEqual(["beta"]);
    expect([
      ...narrowExternalMcpClientToCapability(bound, "projects:read").allowedProjectIds,
    ]).toEqual(["alpha", "beta"]);
    expect(bindingGrantsCapability(bound, "computer:control", "alpha")).toBe(true);
    expect(bindingGrantsCapability(bound, "computer:control", "beta")).toBe(false);
  });

  it("never grants what the integration lacks, even when a binding lists it", () => {
    const narrowed = resolveExternalMcpCallerScope(integrationClient(), {
      claims: { agent: "agent-radar", conn: "conn" },
      bindings: [binding("alpha", ["projects:read", "memory:write"])],
      required: true,
    } as never).client;
    expect(bindingGrantsCapability(narrowed, "memory:write", "alpha")).toBe(false);
    expect(
      narrowExternalMcpClientToCapability(narrowed, "memory:write").allowedProjectIds.size,
    ).toBe(0);
  });

  it("leaves an integration without bound callers unchanged", () => {
    const client = integrationClient();
    expect(narrowExternalMcpClientToCapability(client, "memory:read")).toBe(client);
    expect(bindingGrantsCapability(client, "computer:control", "gamma")).toBe(true);
  });
});
