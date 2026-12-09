import type { ExternalMcpBotWriteGrants } from "@synara/contracts";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

import { gatewayToolErrorResult, GatewayToolError } from "../agentGateway/toolRuntime";
import { mcpToolResultJson } from "../agentGateway/protocol";
import {
  assertBotWriteGrant,
  botWriteDeniedAuditDetail,
  type BotWriteGrantContext,
  type BotWriteGrantGroup,
} from "./botGrants";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const off = { state: "off", expiresAt: null } as const;
const allOff: ExternalMcpBotWriteGrants = {
  tasks: off,
  interrupt: off,
  automations: off,
  memory: off,
};

const callerWith = (
  bindings: ReadonlyArray<{ projectId: string; writeGrants: ExternalMcpBotWriteGrants }>,
): BotWriteGrantContext => ({
  caller: { agentId: "agent-bcb", bindings: bindings as never },
});

const outcome = (
  context: BotWriteGrantContext,
  group: BotWriteGrantGroup,
  projectId: string,
): "granted" | string => {
  const exit = Effect.runSyncExit(
    assertBotWriteGrant(context, group, projectId, NOW).pipe(Effect.flip),
  );
  if (Exit.isFailure(exit)) return "granted";
  return exit.value.code;
};

describe("assertBotWriteGrant", () => {
  it("leaves behavior unchanged without a verified caller", () => {
    for (const group of ["tasks", "interrupt", "automations", "memory"] as const) {
      expect(outcome({ caller: null }, group, "project-abc")).toBe("granted");
    }
  });

  it("grants only the group switched on in the target project's binding", () => {
    const context = callerWith([
      {
        projectId: "project-abc",
        writeGrants: { ...allOff, tasks: { state: "on", expiresAt: null } },
      },
      { projectId: "project-aws", writeGrants: allOff },
    ]);
    expect(outcome(context, "tasks", "project-abc")).toBe("granted");
    expect(outcome(context, "interrupt", "project-abc")).toBe("write_denied");
    expect(outcome(context, "automations", "project-abc")).toBe("write_denied");
    expect(outcome(context, "memory", "project-abc")).toBe("write_denied");
    expect(outcome(context, "tasks", "project-aws")).toBe("write_denied");
    expect(outcome(context, "tasks", "project-unbound")).toBe("write_denied");
  });

  it("treats an expired or unreadable grant as off", () => {
    const grantWith = (expiresAt: string) =>
      callerWith([
        {
          projectId: "project-abc",
          writeGrants: { ...allOff, memory: { state: "on", expiresAt } },
        },
      ]);
    expect(outcome(grantWith("2026-12-10T00:00:00.000Z"), "memory", "project-abc")).toBe("granted");
    expect(outcome(grantWith(NOW.toISOString()), "memory", "project-abc")).toBe("write_denied");
    expect(outcome(grantWith("2026-12-01T00:00:00.000Z"), "memory", "project-abc")).toBe(
      "write_denied",
    );
    expect(outcome(grantWith("not-a-date"), "memory", "project-abc")).toBe("write_denied");
  });

  it("denies a verified caller with no bindings at all", () => {
    expect(outcome(callerWith([]), "tasks", "project-abc")).toBe("write_denied");
  });
});

describe("botWriteDeniedAuditDetail", () => {
  it("names the denial only for write_denied results", () => {
    const denied = gatewayToolErrorResult(new GatewayToolError("write_denied", "No tasks grant."));
    expect(botWriteDeniedAuditDetail(denied)).toBe("Write denied: No tasks grant.");
    const other = gatewayToolErrorResult(new GatewayToolError("project_denied", "Denied."));
    expect(botWriteDeniedAuditDetail(other)).toBeNull();
    expect(botWriteDeniedAuditDetail(mcpToolResultJson({ error: { code: "write_denied" } }))).toBe(
      null,
    );
  });
});
