import { isElectron } from "~/env";

export { normalizeHostedWorkspaceUrl } from "@synara/shared/hostedWorkspace";

export function hostedWorkspaceDevicesUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const org = /^\/org\/([\w-]+)(?:\/|$)/.exec(url.pathname)?.[1];
    return org ? new URL(`/org/${org}/settings/devices`, url).href : null;
  } catch {
    return null;
  }
}

/**
 * A browser can frame the workspace only from the same site: its session cookie
 * is SameSite=Lax and the host allowlists that origin as a frame ancestor.
 */
export function hostedWorkspaceSameSite(workspaceUrl: string, pageHostname: string): boolean {
  // ponytail: last-two-labels site match; use a public-suffix list if a workspace
  // ever lives under a multi-label suffix such as co.uk.
  const site = (hostname: string) => hostname.toLowerCase().split(".").slice(-2).join(".");
  try {
    const hostname = new URL(workspaceUrl).hostname;
    return hostname.includes(".") && site(hostname) === site(pageHostname);
  } catch {
    return false;
  }
}

/** Desktop embeds through its webview; Remote Control and web embed same-site workspaces. */
export function canEmbedHostedWorkspace(url: string | null | undefined): boolean {
  if (!url) return false;
  return isElectron || hostedWorkspaceSameSite(url, window.location.hostname);
}
