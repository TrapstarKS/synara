import type { HostedBotsAgent, HostedBotsTask } from "@synara/contracts";

/** What an agent is doing, derived from the tasks assigned to it. */
export type HostedAgentState = "needsYou" | "busy" | "idle";

/**
 * Any task waiting on the owner wins over running work; otherwise running work makes the
 * agent busy, and everything else (done, failed, queued, unknown) leaves it idle.
 */
export function deriveHostedAgentState(
  agentId: string,
  tasks: readonly HostedBotsTask[],
): HostedAgentState {
  let state: HostedAgentState = "idle";
  for (const task of tasks) {
    if (task.agentId !== agentId) continue;
    if (task.status === "waiting_approval" || task.status === "waiting_input") return "needsYou";
    if (task.status === "still_running") state = "busy";
  }
  return state;
}

export function deriveHostedAgentStates(
  agents: readonly HostedBotsAgent[],
  tasks: readonly HostedBotsTask[],
): ReadonlyMap<string, HostedAgentState> {
  return new Map(agents.map((agent) => [agent.id, deriveHostedAgentState(agent.id, tasks)]));
}
