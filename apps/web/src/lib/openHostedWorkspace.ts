import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";
import { canEmbedHostedWorkspace } from "~/lib/hostedWorkspaceUrl";
import { ensureNativeApi } from "~/nativeApi";

/**
 * Opens the saved hosted workspace: inside Synara when it can be embedded,
 * otherwise in the system browser. Rejects when the external open fails.
 */
export async function openHostedWorkspace(url: string): Promise<void> {
  if (canEmbedHostedWorkspace(url)) {
    useHostedWorkspaceStore.getState().show();
    return;
  }
  await ensureNativeApi().shell.openExternal(url);
}
