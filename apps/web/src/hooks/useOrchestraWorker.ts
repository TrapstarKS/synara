// FILE: useOrchestraWorker.ts
// Purpose: Reads and sets a thread's Orchestra worker: the server thread's value once it
// exists, otherwise the value staged on the local draft (sent when the draft is promoted).
// Every choice also becomes the shared new-chat default, so the next new chat starts with it.

import type { ModelSelection, ThreadId } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { serverConfigQueryOptions } from "~/lib/serverReactQuery";
import { newCommandId } from "~/lib/utils";
import { readNativeApi } from "~/nativeApi";
import { useStore } from "~/store";

export type OrchestraWorkerSource = "server" | "draft" | "none";

export type ResolvedOrchestraWorker =
  | { status: "unsupported" }
  | { status: "ready"; source: OrchestraWorkerSource; value: ModelSelection | null };

export type OrchestraWorkerState =
  | { status: "unsupported" }
  | {
      status: "ready";
      source: OrchestraWorkerSource;
      value: ModelSelection | null;
      setValue: (next: ModelSelection | null) => Promise<void>;
    };

/** The server thread wins over a leftover draft; a server without the capability is unsupported. */
export function resolveOrchestraWorker(input: {
  supported: boolean;
  serverThread: { orchestraWorker?: ModelSelection | null } | undefined;
  draftThread: { orchestraWorker?: ModelSelection | null } | null | undefined;
}): ResolvedOrchestraWorker {
  if (!input.supported) {
    return { status: "unsupported" };
  }
  if (input.serverThread) {
    return { status: "ready", source: "server", value: input.serverThread.orchestraWorker ?? null };
  }
  if (input.draftThread) {
    return { status: "ready", source: "draft", value: input.draftThread.orchestraWorker ?? null };
  }
  return { status: "ready", source: "none", value: null };
}

/**
 * Applies a worker choice: stages it on the draft or dispatches it for a server thread,
 * and makes it (null = Off) the default new chats start with.
 */
export async function chooseOrchestraWorker(input: {
  threadId: ThreadId;
  source: OrchestraWorkerSource;
  next: ModelSelection | null;
}): Promise<void> {
  const { threadId, source, next } = input;
  if (source === "none") {
    return;
  }
  useComposerDraftStore.getState().setStickyOrchestraWorker(next);
  if (source === "draft") {
    useComposerDraftStore.getState().setDraftThreadContext(threadId, { orchestraWorker: next });
    return;
  }
  const api = readNativeApi();
  if (!api) {
    return;
  }
  await api.orchestration.dispatchCommand({
    type: "thread.meta.update",
    commandId: newCommandId(),
    threadId,
    orchestraWorker: next,
  });
}

export function useOrchestraWorker(threadId: ThreadId): OrchestraWorkerState {
  const supported = useQuery(serverConfigQueryOptions()).data?.orchestraMode === true;
  const serverThread = useStore((state) => state.threadShellById?.[threadId]);
  const draftThread = useComposerDraftStore((state) => state.draftThreadsByThreadId[threadId]);
  const resolved = resolveOrchestraWorker({ supported, serverThread, draftThread });
  const source = resolved.status === "ready" ? resolved.source : "none";

  const setValue = useCallback(
    (next: ModelSelection | null) => chooseOrchestraWorker({ threadId, source, next }),
    [source, threadId],
  );

  return resolved.status === "ready" ? { ...resolved, setValue } : resolved;
}
