// FILE: hostedBotsAgentDetail.logic.ts
// Purpose: Splits one agent's hosted tasks into what needs the owner, current work and recent
//          work, using the same status grouping as the Bots board.
// Layer: web UI logic (pure, no React)
// Exports: HostedAgentWork, splitHostedAgentWork

import type { HostedBotsTask } from "@synara/contracts";

import { buildHostedBotsBoardSections } from "./hostedBotsBoard.logic";

export interface HostedAgentWork {
  /** Waiting on the owner; the detail only links out to agentes.chat for these. */
  needsYou: HostedBotsTask[];
  /** Running or queued. */
  now: HostedBotsTask[];
  /** Done, failed or canceled, most recent first. */
  recent: HostedBotsTask[];
}

export function splitHostedAgentWork(
  agentId: string,
  tasks: readonly HostedBotsTask[],
): HostedAgentWork {
  const work: HostedAgentWork = { needsYou: [], now: [], recent: [] };
  const own = tasks.filter((task) => task.agentId === agentId);
  // Labels are unused here; the board's ordering and status grouping are what we reuse.
  for (const section of buildHostedBotsBoardSections(own, (key) => key)) {
    const target =
      section.key === "needs" ? work.needsYou : section.key === "done" ? work.recent : work.now;
    target.push(...section.rows);
  }
  return work;
}
