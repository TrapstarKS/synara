import { executionStorage } from "./lib/hosts/executionStorage";

import {
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderKind,
  type RuntimeMode,
  type ThreadId,
} from "@synara/contracts";
import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { useShallow } from "zustand/react/shallow";

import { createComposerDraftStoreState } from "./composerDraftActions";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  COMPOSER_DRAFT_STORAGE_VERSION,
  composerThreadDraftIsPending,
  composerThreadDraftPreviewText,
  selectComposerThreadDraft,
  selectThreadIdsWithPendingDraft,
  type ComposerDraftStoreState,
  type ComposerThreadDraftState,
} from "./composerDraftDomain";
import {
  deriveEffectiveComposerModelState,
  type EffectiveComposerModelState,
} from "./composerDraftModels";
import {
  migratePersistedComposerDraftStoreState,
  normalizeCurrentPersistedComposerDraftStoreState,
  partializeComposerDraftStoreState,
  toHydratedThreadDraft,
  type PersistedComposerDraftStoreState,
} from "./composerDraftPersistence";
import {
  createDeferredPersistStorage,
  createMemoryStorage,
  flushStorageBeforePageHide,
  type StateStorage,
} from "./lib/storage";
import { threadRefKey, type ThreadRef } from "./store";
import { DEFAULT_RUNTIME_MODE } from "./types";

export {
  findSupersededComposerImageBlobAttachments,
  isComposerImageBlobReferenced,
  stageQueuedComposerImageBlobs,
} from "./composerDraftAttachments";
export {
  captureComposerPromptHistorySavedDraft,
  composerThreadDraftIsPending,
  queuedComposerTurnHasPendingImages,
  COMPOSER_DRAFT_STORAGE_KEY,
  COMPOSER_DRAFT_STORAGE_VERSION,
  PersistedComposerImageAttachment,
} from "./composerDraftDomain";
export type {
  ComposerAssistantSelectionAttachment,
  ComposerAttachmentPersistenceResult,
  ComposerDraftStoreState,
  ComposerFileAttachment,
  ComposerImageAttachment,
  ComposerDraftContent,
  ComposerPromptHistorySavedDraft,
  ComposerThreadDraftState,
  DraftThreadEnvMode,
  DraftThreadState,
  QueuedComposerChatTurn,
  QueuedComposerPlanFollowUp,
  QueuedComposerTurn,
  RestoredComposerSourceProposedPlan,
  SharedNewThreadDefaults,
} from "./composerDraftDomain";
export type { BrowserAnnotationDraft } from "./lib/browserAnnotations";
export {
  deriveEffectiveComposerModelState,
  providerInstanceModelSelectionKey,
  resolvePreferredComposerModelSelection,
} from "./composerDraftModels";
export type { EffectiveComposerModelState } from "./composerDraftModels";
export { partializeComposerDraftStoreState } from "./composerDraftPersistence";

const COMPOSER_PERSIST_DEBOUNCE_MS = 300;
const composerBaseStorage: StateStorage =
  typeof localStorage !== "undefined" ? executionStorage : createMemoryStorage();
const composerPersistStorage = createDeferredPersistStorage<
  ComposerDraftStoreState,
  PersistedComposerDraftStoreState
>({
  getStorage: () => composerBaseStorage,
  partialize: partializeComposerDraftStoreState,
  debounceMs: COMPOSER_PERSIST_DEBOUNCE_MS,
});

export function flushComposerDraftStorage(): void {
  composerPersistStorage.flush();
}
flushStorageBeforePageHide(flushComposerDraftStorage);

export const useComposerDraftStore = create<ComposerDraftStoreState>()(
  persist(
    createComposerDraftStoreState(() => composerPersistStorage.flush()),
    {
      name: COMPOSER_DRAFT_STORAGE_KEY,
      version: COMPOSER_DRAFT_STORAGE_VERSION,
      storage: composerPersistStorage,
      migrate: migratePersistedComposerDraftStoreState,
      merge: (persistedState, currentState) => {
        const normalizedPersisted =
          normalizeCurrentPersistedComposerDraftStoreState(persistedState);
        const draftsByThreadId = Object.fromEntries(
          Object.entries(normalizedPersisted.draftsByThreadId).map(([threadId, draft]) => [
            threadId,
            toHydratedThreadDraft(threadId as ThreadId, draft),
          ]),
        );
        return {
          ...currentState,
          draftsByThreadId,
          draftThreadsByThreadId: normalizedPersisted.draftThreadsByThreadId,
          projectDraftThreadIdByProjectId: normalizedPersisted.projectDraftThreadIdByProjectId,
          stickyModelSelectionByProvider: normalizedPersisted.stickyModelSelectionByProvider ?? {},
          stickyActiveProvider: normalizedPersisted.stickyActiveProvider ?? null,
          stickyRuntimeMode: normalizedPersisted.stickyRuntimeMode ?? null,
          stickyOrchestraWorker: normalizedPersisted.stickyOrchestraWorker ?? null,
        };
      },
    },
  ),
);

/** Force the current snapshot through the existing serializer before a controlled reload. */
export function persistComposerDraftsNow(): void {
  composerPersistStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, {
    // As with Zustand's middleware, deferred storage receives the full state.
    // Its PersistStorage signature names the eventual shape; it partializes once on flush.
    state: useComposerDraftStore.getState() as unknown as PersistedComposerDraftStoreState,
    version: COMPOSER_DRAFT_STORAGE_VERSION,
  });
  composerPersistStorage.flush();
}

/** The access mode a brand-new chat starts in: the shared pick, else the app default. */
export function resolveNewThreadRuntimeMode(): RuntimeMode {
  return useComposerDraftStore.getState().stickyRuntimeMode ?? DEFAULT_RUNTIME_MODE;
}

/** The orchestra worker a brand-new chat starts with: the shared pick, else off. */
export function resolveNewThreadOrchestraWorker(): ModelSelection | null {
  return useComposerDraftStore.getState().stickyOrchestraWorker;
}

export function useComposerThreadDraft(threadId: ThreadId): ComposerThreadDraftState {
  return useComposerDraftStore((state) => selectComposerThreadDraft(state, threadId));
}

/**
 * Draft key of a thread on any computer. Local threads keep their bare id (the same key
 * as before, so persisted drafts need no migration); peer threads get an
 * environment-prefixed key, so a remote draft never lands on a local thread with the
 * same id. Pass it wherever the draft API takes a `threadId`.
 */
export function composerDraftKeyForThreadRef(ref: ThreadRef): ThreadId {
  return threadRefKey(ref);
}

export function useComposerThreadDraftForRef(ref: ThreadRef): ComposerThreadDraftState {
  return useComposerThreadDraft(composerDraftKeyForThreadRef(ref));
}

export function useThreadHasPendingDraft(threadId: ThreadId): boolean {
  return useComposerDraftStore((state) => {
    const draft = state.draftsByThreadId[threadId];
    return draft !== undefined && composerThreadDraftIsPending(draft);
  });
}

export function useThreadDraftPreviewText(threadId: ThreadId): string | null {
  return useComposerDraftStore((state) =>
    composerThreadDraftPreviewText(state.draftsByThreadId[threadId]),
  );
}

export function useThreadIdsWithPendingDraft(): ReadonlySet<ThreadId> {
  const threadIds = useComposerDraftStore(useShallow(selectThreadIdsWithPendingDraft));
  return useMemo(() => new Set(threadIds), [threadIds]);
}

export function useEffectiveComposerModelState(input: {
  threadId: ThreadId;
  selectedProvider: ProviderKind;
  selectedProviderInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  projectModelSelection: ModelSelection | null | undefined;
  customModelsByProvider: Record<ProviderKind, readonly string[]>;
  availableModelOptionsByProvider?: Partial<
    Record<ProviderKind, ReadonlyArray<{ slug: string; name: string }>>
  >;
}): EffectiveComposerModelState {
  const draft = useComposerThreadDraft(input.threadId);
  return deriveEffectiveComposerModelState({
    draft,
    selectedProvider: input.selectedProvider,
    selectedProviderInstanceId: input.selectedProviderInstanceId,
    threadModelSelection: input.threadModelSelection,
    projectModelSelection: input.projectModelSelection,
    customModelsByProvider: input.customModelsByProvider,
    ...(input.availableModelOptionsByProvider !== undefined
      ? { availableModelOptionsByProvider: input.availableModelOptionsByProvider }
      : {}),
  });
}

export function markPromotedDraftThreads(serverThreadIds: ReadonlySet<ThreadId>): void {
  const store = useComposerDraftStore.getState();
  const draftThreadIds = Object.keys(store.draftThreadsByThreadId) as ThreadId[];
  for (const draftId of draftThreadIds) {
    if (serverThreadIds.has(draftId)) {
      store.markDraftThreadPromoting(draftId);
    }
  }
}

export function finalizePromotedDraftThreads(serverThreadIds: ReadonlySet<ThreadId>): void {
  const store = useComposerDraftStore.getState();
  for (const threadId of serverThreadIds) {
    store.finalizePromotedDraftThread(threadId);
  }
}
