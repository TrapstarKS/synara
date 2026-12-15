// FILE: useLiveThreadModelSelection.ts
// Purpose: Connects a chat composer to the shared thread model-selection sync, so
//          its model, effort and speed and the phone's stay in step live. A mate's
//          chat passes the mate's engine sync and its saved engine instead.
// Layer: Chat composer hook
// Exports: useLiveThreadModelSelection

import type { ModelSelection, ProviderInstanceId, ThreadId } from "@synara/contracts";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

import { hasActiveComposerSend, subscribeComposerSends } from "~/lib/composerSendOwnership";
import { newCommandId } from "~/lib/utils";
import {
  LOCAL_ENVIRONMENT_API,
  readEnvironmentDispatchCommand,
  type EnvironmentApi,
} from "~/lib/peers/environmentApi";
import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { modelSelectionStorageKey } from "../../composerDraftModels";
import { useComposerDraftStore } from "../../composerDraftStore";
import { onComposerModelSelectionCommitted } from "../../composerModelSelectionCommits";
import { toastManager } from "../ui/toast";
import {
  createThreadModelSelectionSync,
  type ThreadModelSelectionSync,
} from "./threadModelSelectionSync";

// The environment each open chat belongs to. The sync below is shared by every pane, so a
// paired computer's pick must reach that computer's server, never this window's own.
const environmentApiByThreadId = new Map<ThreadId, EnvironmentApi>();

// One sync for every pane, so two panes on one chat share a single pending write.
const threadModelSelectionSync = createThreadModelSelectionSync({
  persist: async (threadId, modelSelection) => {
    const environmentApi = environmentApiByThreadId.get(threadId) ?? LOCAL_ENVIRONMENT_API;
    const dispatchCommand = readEnvironmentDispatchCommand(environmentApi);
    if (!dispatchCommand) return;
    await dispatchCommand({
      type: "thread.meta.update",
      commandId: newCommandId(),
      threadId,
      modelSelection,
    });
  },
  showSelection: (threadId, modelSelection) =>
    useComposerDraftStore.getState().syncDraftWithThreadModelSelection(threadId, modelSelection),
  reportFailure: (error) =>
    toastManager.add({
      type: "error",
      title: "Could not change the model",
      description: error instanceof Error ? error.message : "An unexpected error occurred.",
    }),
  isSending: hasActiveComposerSend,
  subscribeSends: subscribeComposerSends,
});

export function useLiveThreadModelSelection(input: {
  threadId: ThreadId;
  /** The selection stored on the server thread; absent for a chat not created yet. */
  serverModelSelection: ModelSelection | null | undefined;
  sessionInstanceId?: ProviderInstanceId | undefined;
  /** What a send would store: the composer's normalized selection. */
  composerModelSelection: ModelSelection;
  /** Where picks are stored instead of the thread (a mate chat: the mate's engine). */
  sync?: ThreadModelSelectionSync;
}) {
  const { threadId, serverModelSelection, sessionInstanceId, composerModelSelection } = input;
  const environmentApi = useEnvironmentApi();
  const sync = input.sync ?? threadModelSelectionSync;
  const queuedTurns = useComposerDraftStore(
    (state) => state.draftsByThreadId[threadId]?.queuedTurns,
  );
  const queuedModelSelections = useMemo(
    () => (queuedTurns ?? []).map((turn) => turn.modelSelection),
    [queuedTurns],
  );

  // Metadata moves before startup and may roll back. Follow a switch from another
  // window only once the session agrees, and keep a newer pick of a third account.
  const lastSession = useRef<{
    threadId: ThreadId;
    environment: EnvironmentApi;
    account: ProviderInstanceId;
  } | null>(null);
  useLayoutEffect(() => {
    if (
      !sessionInstanceId ||
      !serverModelSelection ||
      modelSelectionStorageKey(serverModelSelection) !== sessionInstanceId
    )
      return;
    const previous = lastSession.current;
    lastSession.current = { threadId, environment: environmentApi, account: sessionInstanceId };
    if (
      !previous ||
      previous.threadId !== threadId ||
      previous.environment !== environmentApi ||
      previous.account === sessionInstanceId
    )
      return;
    const store = useComposerDraftStore.getState();
    if (store.draftsByThreadId[threadId]?.activeProvider === previous.account) {
      store.setModelSelection(threadId, serverModelSelection);
    }
  }, [threadId, environmentApi, sessionInstanceId, serverModelSelection]);

  // Set before the view update, and kept after unmount: leaving the chat flushes a pick that is
  // still waiting out its pause, and that write must find its environment.
  useLayoutEffect(() => {
    environmentApiByThreadId.set(threadId, environmentApi);
  }, [environmentApi, threadId]);

  useLayoutEffect(() => {
    sync.updateView({
      threadId,
      serverModelSelection,
      composerModelSelection,
      queuedModelSelections,
    });
  }, [composerModelSelection, queuedModelSelections, serverModelSelection, sync, threadId]);

  useEffect(() => {
    const stopListening = onComposerModelSelectionCommitted((committedThreadId) => {
      if (committedThreadId === threadId) sync.committed(threadId);
    });
    return () => {
      stopListening();
      // Leaving the chat stores a pick still waiting out its pause instead of dropping it.
      sync.flush(threadId);
    };
  }, [sync, threadId]);

  useEffect(() => {
    sync.serverChanged(threadId);
  }, [serverModelSelection, sync, threadId]);
}
