// FILE: hostedBotsKnowledge.logic.ts
// Purpose: Pure helpers for the Bots Memory and wiki tab: which projects the external MCP
//          grants expose for a capability (D7: granted projects only, never provider homes),
//          and the root instruction file paths of a project.
// Layer: Bots UI logic
// Exports: HOSTED_KNOWLEDGE_INSTRUCTION_FILES, grantedKnowledgeProjects, instructionFilePath

import type { ExternalMcpCapability, ExternalMcpIntegration } from "@synara/contracts";

export const HOSTED_KNOWLEDGE_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "MEMORY.md"] as const;

export interface KnowledgeProject {
  id: string;
  name: string;
  cwd: string;
}

function isActiveGrant(integration: ExternalMcpIntegration, nowMs: number): boolean {
  if (integration.revokedAt !== null) return false;
  const expiresAtMs = Date.parse(integration.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

/**
 * Projects at least one live integration grants with `capability`, in the order of
 * `projects`. Projects that no longer exist locally are dropped.
 */
export function grantedKnowledgeProjects(
  integrations: readonly ExternalMcpIntegration[],
  projects: readonly KnowledgeProject[],
  capability: ExternalMcpCapability,
  nowMs: number,
): KnowledgeProject[] {
  const granted = new Set<string>();
  let all = false;
  for (const integration of integrations) {
    if (!isActiveGrant(integration, nowMs)) continue;
    if (!integration.capabilities.includes(capability)) continue;
    if (integration.projectScope === "all") {
      all = true;
      break;
    }
    for (const grant of integration.allowedProjects) granted.add(grant.projectId);
  }
  return all ? [...projects] : projects.filter((project) => granted.has(project.id));
}

/** The instruction file at the project root, using the separator the root already uses. */
export function instructionFilePath(cwd: string, fileName: string): string {
  const separator = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const root = cwd.endsWith(separator) ? cwd.slice(0, -1) : cwd;
  return `${root}${separator}${fileName}`;
}
