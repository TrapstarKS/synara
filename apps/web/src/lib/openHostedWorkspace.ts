import { ensureNativeApi } from "~/nativeApi";

/**
 * Opens the saved hosted workspace in the system browser. Synara no longer embeds it
 * (BOT-69 retired the webview). Rejects when the external open fails.
 */
export async function openHostedWorkspace(url: string): Promise<void> {
  await ensureNativeApi().shell.openExternal(url);
}
