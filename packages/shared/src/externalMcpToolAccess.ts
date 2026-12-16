import type { ExternalMcpCapability } from "@synara/contracts";

/**
 * Single source of truth for every external MCP tool: the access class a
 * client-side connector must apply and the capability the server handler
 * requires (`requiredCapability` in the external gateway and control tools).
 * Tools missing from this table are `off`.
 */
export type ExternalMcpToolAccess = "read" | "approval" | "write" | "off";

export interface ExternalMcpToolPolicy {
  readonly access: Exclude<ExternalMcpToolAccess, "off">;
  readonly capability: ExternalMcpCapability;
  /** Additional grant set that exposes a restricted form of the same tool. */
  readonly alternative?: readonly ExternalMcpCapability[];
}

/** Bump whenever an entry's access or capability changes. */
export const EXTERNAL_MCP_TOOL_POLICY_VERSION = 7;

export const EXTERNAL_MCP_TOOL_ACCESS = {
  synara_overview: { access: "read", capability: "projects:read" },
  synara_capabilities: { access: "read", capability: "projects:read" },
  synara_list_allowed_projects: { access: "read", capability: "projects:read" },
  synara_bot_profile: { access: "read", capability: "projects:read" },
  synara_create_task: { access: "approval", capability: "tasks:create" },
  synara_find_or_create_thread: { access: "approval", capability: "tasks:create" },
  synara_wait_for_task: { access: "read", capability: "tasks:wait" },
  synara_read_task: { access: "read", capability: "tasks:read" },
  synara_list_task_artifacts: { access: "read", capability: "tasks:read" },
  synara_thread_digest: { access: "read", capability: "tasks:read" },
  synara_read_task_artifact: { access: "read", capability: "tasks:read" },
  synara_read_thread_activity: { access: "read", capability: "activity:read" },
  synara_changes_since: { access: "read", capability: "changes:read" },
  synara_list_threads: { access: "read", capability: "tasks:read-project" },
  synara_recall_memories: { access: "read", capability: "memory:read" },
  synara_memory_status: { access: "read", capability: "memory:read" },
  synara_project_library_list: { access: "read", capability: "library:read" },
  synara_project_read_document: { access: "read", capability: "library:read" },
  synara_read_instruction_file: { access: "read", capability: "instructions:read" },
  synara_send_message: {
    access: "approval",
    capability: "tasks:write",
    alternative: ["tasks:message", "tasks:read"],
  },
  synara_interrupt_thread: { access: "approval", capability: "tasks:write" },
  synara_list_automations: { access: "read", capability: "automations:read" },
  synara_read_automation: { access: "read", capability: "automations:read" },
  synara_create_automation: { access: "approval", capability: "automations:write" },
  synara_update_automation: { access: "approval", capability: "automations:write" },
  synara_run_automation: { access: "approval", capability: "automations:write" },
  synara_delete_automation: { access: "approval", capability: "automations:write" },
  synara_cancel_automation: { access: "approval", capability: "automations:write" },
  synara_cancel_automation_run: { access: "approval", capability: "automations:write" },
  synara_ack_events: { access: "write", capability: "events:ack" },
  // DEC-21: a decision spends at most the resolver's capped budget and grants nothing, so it
  // is a plain write rather than a per-call approval.
  synara_list_decision_resolvers: { access: "read", capability: "decisions:use" },
  synara_decide: { access: "write", capability: "decisions:use" },
  synara_get_decision: { access: "read", capability: "decisions:use" },
  // The person already chose in agentes.chat; the bot only relays that answer (DEC-22).
  synara_resolve_decision: { access: "write", capability: "decisions:use" },
  // Owner decision 2026-12-09: a bot with hubs:write creates and edits hubs directly; asking a
  // person first is up to the bot in agentes.chat. Deleting a hub is not offered.
  synara_hub_list: { access: "read", capability: "hubs:read" },
  synara_hub_read: { access: "read", capability: "hubs:read" },
  synara_hub_create: { access: "write", capability: "hubs:write" },
  synara_hub_update: { access: "write", capability: "hubs:write" },
  // Queue only, framed as a bot's untrusted message; never steers or speaks as the owner.
  synara_hub_send_message: { access: "write", capability: "hubs:write" },
  synara_remember: { access: "approval", capability: "memory:write" },
  synara_confirm_memory: { access: "approval", capability: "memory:write" },
  synara_forget_memory: { access: "approval", capability: "memory:write" },
} as const satisfies Readonly<Record<string, ExternalMcpToolPolicy>>;

export type ExternalMcpToolName = keyof typeof EXTERNAL_MCP_TOOL_ACCESS;

export function externalMcpToolAccess(name: string): ExternalMcpToolAccess {
  return Object.hasOwn(EXTERNAL_MCP_TOOL_ACCESS, name)
    ? EXTERNAL_MCP_TOOL_ACCESS[name as ExternalMcpToolName].access
    : "off";
}

export const EXTERNAL_MCP_TOOL_CAPABILITIES: ReadonlySet<ExternalMcpCapability> = new Set(
  Object.values(EXTERNAL_MCP_TOOL_ACCESS).flatMap((policy: ExternalMcpToolPolicy) =>
    [policy.capability].concat(policy.alternative ?? []),
  ),
);

export function canSendFollowUp(capabilities: ReadonlySet<ExternalMcpCapability>): boolean {
  return EXTERNAL_MCP_TOOL_ACCESS.synara_send_message.alternative.every((capability) =>
    capabilities.has(capability),
  );
}

/** Tool names (table order) whose required capabilities are granted. */
export function allowedExternalMcpTools(
  capabilities: Iterable<ExternalMcpCapability>,
): ExternalMcpToolName[] {
  const granted = new Set(capabilities);
  return (Object.keys(EXTERNAL_MCP_TOOL_ACCESS) as ExternalMcpToolName[]).filter((name) => {
    const policy: ExternalMcpToolPolicy = EXTERNAL_MCP_TOOL_ACCESS[name];
    return (
      granted.has(policy.capability) ||
      policy.alternative?.every((capability) => granted.has(capability))
    );
  });
}
