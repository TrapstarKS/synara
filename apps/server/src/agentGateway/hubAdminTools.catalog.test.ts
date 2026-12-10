import { describe, expect, it } from "vitest";

import type { ProjectAgentServiceShape } from "../projectAgent/Services/ProjectAgentService.ts";
import { renderSynaraHarnessPolicy } from "./harnessPolicy.ts";
import { makeProjectAgentTools } from "./projectAgentTools.ts";

// Every advertised description is paid for in each session's prompt.
const NEW_HUB_TOOL_NAMES = [
  "synara_hub_list",
  "synara_hub_propose_create",
  "synara_hub_propose_update",
  "synara_hub_propose_move",
] as const;
// Direct hub admin and coordinator messaging (owner decision 2026-12-09).
const HUB_DIRECT_AND_MESSAGE_TOOL_NAMES = [
  "synara_hub_create",
  "synara_hub_update",
  "synara_hub_send_message",
  "synara_hub_read_coordinator",
] as const;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_TOTAL_DESCRIPTION_CHARS = 2_000;

const tools = makeProjectAgentTools({ projectAgent: {} as unknown as ProjectAgentServiceShape });

describe("hub admin tool catalog", () => {
  it("new hub tool descriptions stay within budget", () => {
    let total = 0;
    for (const name of NEW_HUB_TOOL_NAMES) {
      const entry = tools.find((tool) => tool.definition.name === name);
      expect(entry, `missing ${name}`).toBeDefined();
      const length = entry?.definition.description?.length ?? 0;
      expect(length, name).toBeGreaterThan(0);
      expect(length, name).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
      total += length;
    }
    expect(total).toBeLessThanOrEqual(MAX_TOTAL_DESCRIPTION_CHARS);
  });

  it("direct hub and messaging tool descriptions stay within budget", () => {
    let total = 0;
    for (const name of HUB_DIRECT_AND_MESSAGE_TOOL_NAMES) {
      const length = tools.find((tool) => tool.definition.name === name)?.definition.description
        ?.length;
      expect(length, `missing ${name}`).toBeGreaterThan(0);
      expect(length ?? 0, name).toBeLessThanOrEqual(400);
      total += length ?? 0;
    }
    expect(total).toBeLessThanOrEqual(MAX_TOTAL_DESCRIPTION_CHARS);
  });

  it("tells the coordinator that mate hubs stay out of hub_list and hub_update (BOTN-04)", () => {
    const description = (name: string) =>
      tools.find((tool) => tool.definition.name === name)?.definition.description ?? "";
    expect(description("synara_hub_list")).toContain("Mate hubs are left out.");
    expect(description("synara_hub_update")).toContain("Mate hubs are refused.");
  });

  it("keeps hub admin guidance out of the harness policy", () => {
    // The guidance belongs in the coordinator playbook, not the always-on policy.
    for (const options of [
      { gatewayControlAvailable: true },
      { gatewayControlAvailable: true, inlineVisuals: true },
    ]) {
      const policy = renderSynaraHarnessPolicy(options);
      for (const name of [...NEW_HUB_TOOL_NAMES, ...HUB_DIRECT_AND_MESSAGE_TOOL_NAMES]) {
        expect(policy).not.toContain(name);
      }
    }
  });
});
