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
  "synara_remember",
  "synara_confirm_memory",
  "synara_forget_memory",
];
const WRITES = [
  "synara_ack_events",
  "synara_decide",
  "synara_resolve_decision",
  "synara_hub_create",
  "synara_hub_update",
  "synara_hub_send_message",
];

describe("externalMcpToolAccess", () => {
  it("covers the 42 external tools with valid capabilities and a positive version", () => {
    expect(Object.keys(EXTERNAL_MCP_TOOL_ACCESS)).toHaveLength(42);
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
    expect(reads).toHaveLength(42 - MUTATIONS.length - WRITES.length);
  });

  it("lists the memory and library reads; memory:write is approval only (BOT-20, BOT-26, D6)", () => {
    expect(allowedExternalMcpTools(["memory:read", "library:read"])).toEqual([
      "synara_recall_memories",
      "synara_memory_status",
      "synara_project_library_list",
      "synara_project_read_document",
    ]);
    const memoryWrites = allowedExternalMcpTools(["memory:write"]);
    expect(memoryWrites).toEqual([
      "synara_remember",
      "synara_confirm_memory",
      "synara_forget_memory",
    ]);
    for (const name of memoryWrites) expect(externalMcpToolAccess(name)).toBe("approval");
    expect(EXTERNAL_MCP_TOOL_POLICY_VERSION).toBe(7);
  });

  it("lists the instruction file read under instructions:read (BOT-20, BOT-24, BOT-102)", () => {
    expect(allowedExternalMcpTools(["instructions:read"])).toEqual([
      "synara_read_instruction_file",
    ]);
    expect(externalMcpToolAccess("synara_read_instruction_file")).toBe("read");
  });

  it("treats unknown tools as off", () => {
    expect(externalMcpToolAccess("synara_computer_click")).toBe("off");
    expect(externalMcpToolAccess("toString")).toBe("off");
    expect(externalMcpToolAccess("")).toBe("off");
  });

  it("distinguishes follow-ups from full task control", () => {
    expect(allowedExternalMcpTools(["tasks:message"])).toEqual([]);
    const followUps = allowedExternalMcpTools(["tasks:message", "tasks:read"]);
    expect(followUps).toContain("synara_send_message");
    expect(followUps).not.toContain("synara_interrupt_thread");
    expect(allowedExternalMcpTools(["tasks:write"])).toEqual([
      "synara_send_message",
      "synara_interrupt_thread",
    ]);
    expect(
      allowedExternalMcpTools(["tasks:write", "tasks:message", "tasks:read"]).filter(
        (tool) => tool === "synara_send_message",
      ),
    ).toHaveLength(1);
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
      "synara_list_decision_resolvers",
      "synara_decide",
      "synara_get_decision",
      "synara_resolve_decision",
    ]);
    expect(allowedExternalMcpTools(["hubs:read"])).toEqual(["synara_hub_list", "synara_hub_read"]);
    expect(allowedExternalMcpTools(["hubs:write"])).toEqual([
      "synara_hub_create",
      "synara_hub_update",
      "synara_hub_send_message",
    ]);
    expect(allowedExternalMcpTools(ExternalMcpCapability.literals)).toEqual(
      Object.keys(EXTERNAL_MCP_TOOL_ACCESS),
    );
  });
});
