// FILE: PeerFilePreviewSheet.tsx
// Purpose: Opens the file links of a paired computer's thread in this window. A peer thread has
//          no right dock, so without this a link fell back to this computer's external editor,
//          which cannot see the other computer's path. Files are read-only: text and markdown
//          come from that computer's API, images through this computer's bridge.
// Layer: Web chat surface
// Exports: PeerFileOpenerProvider

import { resolveThreadWorkspaceCwd } from "@synara/shared/threadEnvironment";
import type { EnvironmentId, ThreadId } from "@synara/contracts";
import { type ReactNode, useMemo, useState } from "react";

import { basenameOfPath } from "~/file-icons";
import {
  type WorkspaceFileOpener,
  WorkspaceFileOpenerContext,
  resolveDockFileOpenTarget,
} from "~/lib/workspaceFileOpener";
import { useStore } from "~/store";
import { selectEnvironmentState } from "~/storeState";
import { getThreadFromState } from "~/threadDerivation";
import { WorkspaceFilePreview } from "../WorkspaceFilePreview";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";

/** The owner's workspace of the thread, as its own file panel resolves it. */
function usePeerThreadWorkspaceRoot(environmentId: EnvironmentId, threadId: ThreadId) {
  return useStore((state) => {
    const environment = selectEnvironmentState(state, environmentId);
    const thread = getThreadFromState(environment, threadId);
    if (!thread) return null;
    const project = environment.projects.find((candidate) => candidate.id === thread.projectId);
    return resolveThreadWorkspaceCwd({
      projectCwd: project?.cwd ?? null,
      envMode: thread.envMode ?? null,
      worktreePath: thread.worktreePath ?? null,
      workingDirectory: thread.workingDirectory ?? null,
    });
  });
}

export function PeerFileOpenerProvider(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  children: ReactNode;
}) {
  const workspaceRoot = usePeerThreadWorkspaceRoot(props.environmentId, props.threadId);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const opener = useMemo<WorkspaceFileOpener>(() => {
    const open = (path: string, beforeOpen?: () => void) => {
      const target = resolveDockFileOpenTarget(path, workspaceRoot);
      if (!target) return false;
      beforeOpen?.();
      setOpenPath(target);
      return true;
    };
    return {
      openFile: (path, beforeOpen, options) => (options?.external ? false : open(path, beforeOpen)),
      openFileReference: async (path, beforeOpen) => open(path, beforeOpen),
    };
  }, [workspaceRoot]);
  return (
    <WorkspaceFileOpenerContext.Provider value={opener}>
      {props.children}
      <Sheet
        open={openPath !== null}
        onOpenChange={(open) => {
          if (!open) setOpenPath(null);
        }}
      >
        <SheetPopup className="w-[min(56rem,calc(100%-3rem))] max-w-none p-0" side="right">
          <SheetHeader className="sr-only">
            <SheetTitle>{openPath ? basenameOfPath(openPath) : ""}</SheetTitle>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col pt-10">
            <WorkspaceFilePreview
              workspaceRoot={workspaceRoot}
              filePath={openPath}
              liveRevalidationEnabled={openPath !== null}
              markdownPreviewDefault
            />
          </div>
        </SheetPopup>
      </Sheet>
    </WorkspaceFileOpenerContext.Provider>
  );
}
