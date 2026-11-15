import { isMcpLoopbackHostname } from "./mcpConnectors";

export const HOSTED_WORKSPACE_PARTITION = "persist:synara-hosted-workspace";

export function normalizeHostedWorkspaceUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096) return null;

  try {
    const url = new URL(trimmed);
    if (url.username || url.password) return null;
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && isMcpLoopbackHostname(url.hostname))
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export function normalizeHostedWorkspaceOrigin(value: string): string | null {
  const normalized = normalizeHostedWorkspaceUrl(value);
  if (!normalized) return null;
  const url = new URL(normalized);
  return url.protocol === "https:" ? url.origin : null;
}
