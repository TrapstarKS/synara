import { ExternalMcpCapability } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  allowedExternalMcpTools,
  EXTERNAL_MCP_TOOL_ACCESS,
  EXTERNAL_MCP_TOOL_POLICY_VERSION,
  externalMcpToolAccess,
} from "./externalMcpToolAccess";

const MUTATIONS = [
  "synara_create_task",
  "synara_find_or_create_thread",
  "synara_send_message",
  "synara_interrupt_thread",
  "synara_create_automation",
  "synara_update_automation",
  "synara_run_automation",
  "synara_delete_automation",
  "synara_cancel_automation",
  "synara_cancel_automation_run",
];
const WRITES = ["synara_ack_events", "synara_decide", "synara_resolve_decision"];

describe("externalMcpToolAccess", () => {
  it("covers the 33 external tools with valid capabilities and a positive version", () => {
    expect(Object.keys(EXTERNAL_MCP_TOOL_ACCESS)).toHaveLength(33);
    for (const entry of Object.values(EXTERNAL_MCP_TOOL_ACCESS)) {
      expect(ExternalMcpCapability.literals).toContain(entry.capability);
    }
    expect(Number.isInteger(EXTERNAL_MCP_TOOL_POLICY_VERSION)).toBe(true);
    expect(EXTERNAL_MCP_TOOL_POLICY_VERSION).toBeGreaterThanOrEqual(1);
  });

  it("never classifies a mutation as read", () => {
    for (const name of MUTATIONS) expect(externalMcpToolAccess(name)).toBe("approval");
    const reads = Object.keys(EXTERNAL_MCP_TOOL_ACCESS).filter(
      (name) => externalMcpToolAccess(name) === "read",
    );
    expect(reads.filter((name) => MUTATIONS.includes(name))).toEqual([]);
    for (const name of WRITES) expect(externalMcpToolAccess(name)).toBe("write");
    expect(reads.filter((name) => WRITES.includes(name))).toEqual([]);
    expect(reads).toHaveLength(33 - MUTATIONS.length - WRITES.length);
  });

  it("lists the memory and library reads and keeps memory:write out (BOT-20, D6)", () => {
    expect(allowedExternalMcpTools(["memory:read", "library:read"])).toEqual([
      "synara_recall_memories",
      "synara_memory_status",
      "synara_project_library_list",
      "synara_project_read_document",
    ]);
    expect(allowedExternalMcpTools(["memory:write"])).toEqual([]);
    expect(EXTERNAL_MCP_TOOL_POLICY_VERSION).toBe(4);
  });

  it("treats unknown tools as off", () => {
    expect(externalMcpToolAccess("synara_computer_click")).toBe("off");
    expect(externalMcpToolAccess("toString")).toBe("off");
    expect(externalMcpToolAccess("")).toBe("off");
  });

  it("filters allowed tools by capability", () => {
    expect(allowedExternalMcpTools([])).toEqual([]);
    expect(allowedExternalMcpTools(["projects:read", "tasks:wait"])).toEqual([
      "synara_overview",
      "synara_capabilities",
      "synara_list_allowed_projects",
      "synara_bot_profile",
      "synara_wait_for_task",
    ]);
    expect(allowedExternalMcpTools(["computer:control", "runtime:full-access"])).toEqual([]);
    expect(allowedExternalMcpTools(["events:ack"])).toEqual(["synara_ack_events"]);
    expect(allowedExternalMcpTools(["decisions:use"])).toEqual([
      "synara_get_decision",
      "synara_resolve_decision",
    ]);
    expect(allowedExternalMcpTools(ExternalMcpCapability.literals)).toEqual(
      Object.keys(EXTERNAL_MCP_TOOL_ACCESS),
    );
  });
});
