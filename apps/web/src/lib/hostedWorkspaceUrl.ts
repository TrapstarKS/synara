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
