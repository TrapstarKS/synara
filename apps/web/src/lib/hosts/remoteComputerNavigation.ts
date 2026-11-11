import type { QueryClient } from "@tanstack/react-query";
import { flushDeferredStorage } from "../storage";
import { flushWorkspaceEditors, hasUnsavedWorkspaceEditors } from "../workspaceEditorSession";

export async function prepareRemoteComputerNavigation(client: QueryClient): Promise<boolean> {
  if (hasUnsavedWorkspaceEditors(client) && !(await flushWorkspaceEditors(client))) return false;
  flushDeferredStorage();
  return true;
}
