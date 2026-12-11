// The computer a new-chat composer sends to. "This computer" is the default and is
// represented by no selection at all; choosing a paired computer records it for that one
// draft, so another draft, a reset composer or a new thread always starts on this computer.
// The created peer thread and its pending `thread.create` stay here between presses, so a
// second Send after a failure never creates a second thread there.
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderListModelsResult,
  ThreadId,
} from "@synara/contracts";
import { create } from "zustand";
import { useComposerDraftStore } from "../../composerDraftStore";
import { peerComposerDraftThreadId } from "./peerComposerCatalog";
import type { PeerEnvironment } from "./environmentRegistry";
import type { buildPeerThreadCreateCommand } from "./peerThreadCreate";

export type PeerThreadCreateCommand = ReturnType<typeof buildPeerThreadCreateCommand>;

export interface ComposerPeerSelection {
  readonly draftThreadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  /**
   * The chat belongs to no project: that computer starts it in its own chats location, like a
   * project-less chat there. The default once a computer is chosen; picking a project clears it.
   */
  readonly projectless: boolean;
  readonly modelSlug: string | null;
  /** Orchestra worker for the thread there; null leaves Orchestra off. */
  readonly orchestraWorker: ModelSelection | null;
  /** The `thread.create` sent (or being sent) for this draft; replayed as-is if its outcome was unknown. */
  readonly createCommand: PeerThreadCreateCommand | null;
  /** True once that computer accepted `createCommand`; later presses only send the message. */
  readonly threadCreated: boolean;
}

interface ComposerPeerSelectionState {
  readonly selection: ComposerPeerSelection | null;
}

export const useComposerPeerSelectionStore = create<ComposerPeerSelectionState>(() => ({
  selection: null,
}));

/** The selection when it belongs to this draft; anything else reads as "This computer". */
export function resolveComposerPeerSelection(
  selection: ComposerPeerSelection | null,
  draftThreadId: ThreadId | null,
): ComposerPeerSelection | null {
  if (!selection || !draftThreadId) return null;
  return selection.draftThreadId === draftThreadId ? selection : null;
}

/** Only online computers can be chosen; offline ones are shown disabled. */
export function canChooseComposerPeer(
  peers: readonly PeerEnvironment[],
  environmentId: EnvironmentId,
): boolean {
  return peers.some((peer) => peer.ref.environmentId === environmentId && peer.state === "online");
}

function updateOwnSelection(
  draftThreadId: ThreadId,
  update: (selection: ComposerPeerSelection) => ComposerPeerSelection | null,
): void {
  useComposerPeerSelectionStore.setState((state) => {
    const current = resolveComposerPeerSelection(state.selection, draftThreadId);
    if (!current) return state;
    const next = update(current);
    return next === current ? state : { selection: next };
  });
}

/**
 * Chooses the computer for `draftThreadId`: `null` (or an offline/unknown computer) means
 * this computer. Choosing a different computer starts over with no project or model.
 */
export function chooseComposerComputer(
  draftThreadId: ThreadId,
  environmentId: EnvironmentId | null,
  peers: readonly PeerEnvironment[],
): void {
  useComposerPeerSelectionStore.setState((state) => {
    const current = resolveComposerPeerSelection(state.selection, draftThreadId);
    if (environmentId === null || !canChooseComposerPeer(peers, environmentId)) {
      return current ? { selection: null } : state;
    }
    if (current?.environmentId === environmentId) return state;
    return {
      selection: {
        draftThreadId,
        environmentId,
        projectId: null,
        projectless: true,
        modelSlug: null,
        orchestraWorker: null,
        createCommand: null,
        threadCreated: false,
      },
    };
  });
}

/** A new project or model means a new thread there: the pending create no longer applies. */
export function chooseComposerPeerProject(draftThreadId: ThreadId, projectId: ProjectId): void {
  updateOwnSelection(draftThreadId, (current) =>
    current.projectId === projectId && !current.projectless
      ? current
      : {
          ...current,
          projectId,
          projectless: false,
          modelSlug: null,
          createCommand: null,
          threadCreated: false,
        },
  );
}

/** Back to a chat without a project on that computer (the default after choosing it). */
export function chooseComposerPeerChats(draftThreadId: ThreadId): void {
  updateOwnSelection(draftThreadId, (current) =>
    current.projectless
      ? current
      : {
          ...current,
          projectId: null,
          projectless: true,
          modelSlug: null,
          createCommand: null,
          threadCreated: false,
        },
  );
}

export function chooseComposerPeerModel(draftThreadId: ThreadId, modelSlug: string): void {
  updateOwnSelection(draftThreadId, (current) =>
    current.modelSlug === modelSlug
      ? current
      : { ...current, modelSlug, createCommand: null, threadCreated: false },
  );
}

/** The Orchestra worker the thread there starts with (null: Orchestra off). */
export function chooseComposerPeerWorker(
  draftThreadId: ThreadId,
  orchestraWorker: ModelSelection | null,
): void {
  updateOwnSelection(draftThreadId, (current) =>
    current.orchestraWorker === orchestraWorker ? current : { ...current, orchestraWorker },
  );
}

/** Records the `thread.create` before it is sent, so a retry replays the same command id. */
export function recordComposerPeerCreateCommand(
  draftThreadId: ThreadId,
  createCommand: PeerThreadCreateCommand | null,
): void {
  updateOwnSelection(draftThreadId, (current) => ({ ...current, createCommand }));
}

export function markComposerPeerThreadCreated(draftThreadId: ThreadId): void {
  updateOwnSelection(draftThreadId, (current) =>
    current.threadCreated ? current : { ...current, threadCreated: true },
  );
}

/** Back to this computer. With a draft id, only that draft's selection is cleared. */
export function resetComposerPeerSelection(draftThreadId?: ThreadId): void {
  const current = useComposerPeerSelectionStore.getState().selection;
  if (!current) return;
  if (draftThreadId !== undefined && current.draftThreadId !== draftThreadId) return;
  useComposerPeerSelectionStore.setState({ selection: null });
  // That computer's model and effort choices belonged to this draft only.
  useComposerDraftStore
    .getState()
    .clearDraftThread(peerComposerDraftThreadId(current.draftThreadId, current.environmentId));
}

/**
 * The model the peer thread is created with: the chosen model, else the base selection's
 * model, else the first one the peer lists, always on the base selection's provider
 * instance. The base is the peer project's default, else the composer's own selection.
 * Null while the peer's models are unknown or none match.
 */
export function resolveComposerPeerModelSelection(input: {
  readonly projectDefault: ModelSelection | null | undefined;
  readonly fallback: ModelSelection | null | undefined;
  readonly models: ProviderListModelsResult["models"] | undefined;
  readonly modelSlug: string | null;
}): ModelSelection | null {
  const base = input.projectDefault ?? input.fallback;
  const models = input.models ?? [];
  if (!base || models.length === 0) return null;
  const chosen =
    models.find((model) => model.slug === input.modelSlug) ??
    models.find((model) => model.slug === base.model) ??
    models[0];
  if (!chosen) return null;
  return {
    provider: base.provider,
    instanceId: base.instanceId,
    model: chosen.slug,
  } as ModelSelection;
}
