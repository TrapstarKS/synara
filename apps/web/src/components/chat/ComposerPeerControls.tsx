// FILE: ComposerPeerControls.tsx
// Purpose: The new-chat composer's device chip and, while a paired computer is chosen, its
//          model, effort and worker pickers. The project chip reuses ProjectPicker scoped to
//          that computer.
// Layer: Chat composer controls
// Depends on: the environment registry (paired computers), the peer store partitions filled
//             from each computer's shell snapshot, and that computer's composer catalog
//             (`server.getComposerCatalog`, `provider.listModels`) through its relay.

import {
  ThreadId,
  type EnvironmentId,
  type ModelSelection,
  type ModelSlug,
  type ProviderInstanceId,
  type ProviderKind,
  type RuntimeMode,
} from "@synara/contracts";
import { useEffect, useMemo } from "react";
import { useTranslation } from "~/i18n";
import { DeviceComputerIcon } from "~/lib/icons";
import {
  chooseComposerComputer,
  chooseComposerPeerModel,
  chooseComposerPeerWorker,
  resetComposerPeerSelection,
  resolveComposerPeerSelection,
  useComposerPeerSelectionStore,
  type ComposerPeerSelection,
} from "~/lib/peers/composerPeerTarget";
import { getSharedPeerEnvironmentApi } from "~/lib/peers/environmentApi";
import {
  findPeerEnvironment,
  useEnvironmentRegistry,
  type PeerEnvironment,
} from "~/lib/peers/environmentRegistry";
import {
  peerComposerDraftThreadId,
  resolvePeerComposerModelSelection,
  usePeerComposerCatalog,
  type PeerComposerCatalog,
} from "~/lib/peers/peerComposerCatalog";
import type { PeerRequest } from "~/lib/peers/peerThreadCreate";
import { useComposerDraftStore } from "../../composerDraftStore";
import { makeModelSelection } from "../../composerDraftModels";
import { useStore } from "../../store";
import { selectEnvironmentState } from "../../storeState";
import type { Project } from "../../types";
import { ComputerPicker, type ComputerChoice } from "../hosts/ComputerPicker";
import { ProviderIcon } from "../ProviderIcon";
import { ComposerModelPicker, type ComposerModelSelectionOptions } from "./ComposerModelPicker";
import { OrchestraWorkerPicker } from "./ComposerOrchestraWorkerPicker";
import { resolveRuntimeModelDescriptor } from "./runtimeModelCapabilities";
import { COMPOSER_TOOLBAR_CHIP_TRIGGER_CLASS_NAME } from "./composerPickerStyles";
import { PickerTriggerButton } from "./PickerTriggerButton";

const LOCAL_CHOICE_ID = "local";
const EMPTY_PROJECTS: readonly Project[] = [];
// Read while no computer is chosen; nothing is ever stored under it.
const PLACEHOLDER_PEER_DRAFT_ID = ThreadId.makeUnsafe("peer-draft:none");

/** Reads a computer's models through its relay. Injected in tests. */
export type ReadPeerRequest = (environmentId: EnvironmentId) => PeerRequest;

const readSharedPeerRequest: ReadPeerRequest = (environmentId) =>
  getSharedPeerEnvironmentApi(environmentId).request as PeerRequest;

export interface ComposerPeerTarget {
  readonly selection: ComposerPeerSelection;
  readonly peer: PeerEnvironment | null;
  readonly online: boolean;
  readonly name: string;
  readonly projects: readonly Project[];
  readonly project: Project | null;
  /** A chat without a project: that computer starts it in its own chats location. */
  readonly projectless: boolean;
  /** The access mode the chat starts in (the composer's own picker). */
  readonly runtimeMode: RuntimeMode;
  /** That computer's accounts and models, shaped for the local pickers. */
  readonly catalog: PeerComposerCatalog;
  /** The composer draft holding that computer's model and effort choices. */
  readonly peerDraftThreadId: ThreadId;
  /** The project's default (else the composer's) provider instance, when there is one. */
  readonly baseSelection: ModelSelection | null;
  /** Model, account and effort the thread there starts with; null until the catalog loads. */
  readonly modelSelection: ModelSelection | null;
  readonly orchestraWorker: ModelSelection | null;
}

/**
 * The paired computer this draft sends to, or null for this computer. Its projects come from
 * that computer's shell snapshot; its accounts, models and Orchestra support from
 * `server.getComposerCatalog` and `provider.listModels` there, so the pickers match a chat
 * started on that computer.
 */
export function useComposerPeerTarget(
  draftThreadId: ThreadId | null,
  fallbackModelSelection: ModelSelection | null,
  readPeerRequest: ReadPeerRequest = readSharedPeerRequest,
  runtimeMode: RuntimeMode = "approval-required",
): ComposerPeerTarget | null {
  const selection = useComposerPeerSelectionStore((state) =>
    resolveComposerPeerSelection(state.selection, draftThreadId),
  );
  const environmentId = selection?.environmentId ?? null;
  const peer = useEnvironmentRegistry((state) =>
    environmentId ? (findPeerEnvironment(state, environmentId) ?? null) : null,
  );
  const allProjects = useStore((state) =>
    environmentId ? selectEnvironmentState(state, environmentId).projects : EMPTY_PROJECTS,
  );
  const projects = useMemo(
    () => allProjects.filter((project) => project.kind === "project"),
    [allProjects],
  );
  const project = projects.find((item) => item.id === selection?.projectId) ?? null;
  const projectless = selection?.projectless === true;
  // A chat without a project has no project default: the composer's own model is the base.
  const hasChatTarget = project !== null || projectless;
  const baseSelection = project
    ? (project.defaultModelSelection ?? fallbackModelSelection ?? null)
    : projectless
      ? (fallbackModelSelection ?? null)
      : null;
  const online = peer?.state === "online";
  const catalog = usePeerComposerCatalog(environmentId, online, readPeerRequest);
  const peerDraftThreadId =
    selection && environmentId
      ? peerComposerDraftThreadId(selection.draftThreadId, environmentId)
      : PLACEHOLDER_PEER_DRAFT_ID;
  const draftSelection = useComposerDraftStore((store) => {
    const draft = store.draftsByThreadId[peerDraftThreadId];
    return draft?.activeProvider ? draft.modelSelectionByProvider[draft.activeProvider] : null;
  });
  const modelSelection = useMemo(
    () =>
      resolvePeerComposerModelSelection({
        draftSelection,
        projectDefault: project?.defaultModelSelection,
        fallback: hasChatTarget ? fallbackModelSelection : null,
        instances: catalog.providerInstances,
        modelOptionsByProviderInstance: catalog.modelOptionsByProviderInstance,
      }),
    [
      catalog.modelOptionsByProviderInstance,
      catalog.providerInstances,
      draftSelection,
      fallbackModelSelection,
      hasChatTarget,
      project,
    ],
  );
  if (!selection) return null;
  return {
    selection,
    peer,
    online,
    name: peer?.name ?? selection.environmentId,
    projects,
    project,
    projectless,
    runtimeMode,
    catalog,
    peerDraftThreadId,
    baseSelection,
    modelSelection: hasChatTarget ? modelSelection : null,
    orchestraWorker: catalog.orchestraMode ? selection.orchestraWorker : null,
  };
}

/** The computer choices: this computer first, then each paired computer with its link state. */
export function buildComposerComputerChoices(
  peers: readonly PeerEnvironment[],
  labels: { thisComputer: string; online: string; offline: string },
): ComputerChoice[] {
  return [
    { id: LOCAL_CHOICE_ID, label: labels.thisComputer, detail: "", available: true },
    ...peers.map((peer) => ({
      id: peer.ref.environmentId,
      label: peer.name,
      detail: [peer.os, peer.state === "online" ? labels.online : labels.offline]
        .filter(Boolean)
        .join(" · "),
      available: peer.state === "online",
    })),
  ];
}

/**
 * Device chip beside the project chip. Shown only once a computer is paired; "This computer"
 * is the default and the choice lives with this draft only, so leaving it resets it.
 */
export function ComposerDevicePicker({
  draftThreadId,
  disabled = false,
}: {
  draftThreadId: ThreadId;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const peers = useEnvironmentRegistry((state) => state.peers);
  const selectedId = useComposerPeerSelectionStore(
    (state) => resolveComposerPeerSelection(state.selection, draftThreadId)?.environmentId ?? null,
  );
  // Another draft, a new thread or a reset composer starts on this computer again.
  useEffect(() => () => resetComposerPeerSelection(draftThreadId), [draftThreadId]);
  if (peers.length === 0) return null;
  const computers = buildComposerComputerChoices(peers, {
    thisComputer: t("workspace:peerThread_thisComputer"),
    online: t("chat:connected"),
    offline: t("workspace:remoteComputers_offline"),
  });
  return (
    <ComputerPicker
      computers={computers}
      value={selectedId ?? LOCAL_CHOICE_ID}
      disabled={disabled}
      purpose={t("workspace:peerComposer_runOn")}
      unavailableLabel={t("workspace:remoteComputers_unavailable")}
      onChange={(id) =>
        chooseComposerComputer(
          draftThreadId,
          id === LOCAL_CHOICE_ID ? null : (id as EnvironmentId),
          useEnvironmentRegistry.getState().peers,
        )
      }
      // Same icon, primary text, capsule hover and no chevron as the project chip beside it.
      triggerClassName={COMPOSER_TOOLBAR_CHIP_TRIGGER_CLASS_NAME}
      triggerIcon={<DeviceComputerIcon className="size-3.5" />}
      hideChevron
    />
  );
}

/**
 * While a paired computer is chosen, the same model/account/effort picker and Orchestra worker
 * picker as a local chat, fed with that computer's accounts and models. Choices live in the
 * peer draft (`peerDraftThreadId`), never in this computer's draft.
 */
export function ComposerPeerModelPicker({
  target,
  compact = false,
  onSelectionCommitted,
}: {
  target: ComposerPeerTarget;
  compact?: boolean;
  onSelectionCommitted?: () => void;
}) {
  const { t } = useTranslation();
  const { catalog, modelSelection, peerDraftThreadId, selection, project } = target;
  const setModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  if ((!project && !target.projectless) || !modelSelection) {
    const label =
      !project && !target.projectless
        ? t("workspace:peerThread_model")
        : catalog.failed
          ? t("workspace:peerThread_loadError")
          : catalog.loaded
            ? t("workspace:peerThread_noModel")
            : t("workspace:peerComposer_loadingModels");
    return (
      <PickerTriggerButton
        data-testid="composer-peer-model-picker"
        icon={<ProviderIcon provider={target.baseSelection?.provider} className="size-3.5" />}
        label={label}
        compact={compact}
        aria-label={`${t("workspace:peerThread_model")}: ${label}`}
        variant="ghost"
        disabled
      />
    );
  }
  const provider = modelSelection.provider;
  const instanceId = (modelSelection.instanceId ?? provider) as ProviderInstanceId;
  const runtimeModels =
    catalog.runtimeModelsByProviderInstance[instanceId] ??
    catalog.runtimeModelsByProvider[provider];
  const commitModel = (
    nextProvider: ProviderKind,
    nextModel: ModelSlug,
    options?: ComposerModelSelectionOptions,
  ) => {
    const nextInstanceId = options?.instanceId ?? nextProvider;
    // A model switch within the same account keeps its effort, like a local chat.
    const keptOptions =
      nextProvider === provider && nextInstanceId === instanceId
        ? modelSelection.options
        : undefined;
    setModelSelection(
      peerDraftThreadId,
      makeModelSelection(
        nextProvider,
        nextModel,
        options?.modelOptions ?? keptOptions,
        undefined,
        nextInstanceId,
      ),
    );
    // A different model means a different thread there: a pending create no longer applies.
    chooseComposerPeerModel(selection.draftThreadId, `${nextInstanceId}:${nextModel}`);
  };
  return (
    <>
      <span data-testid="composer-peer-model-picker" className="contents">
        <ComposerModelPicker
          provider={provider}
          model={modelSelection.model as ModelSlug}
          lockedProvider={null}
          providers={catalog.providers}
          modelOptionsByProvider={catalog.modelOptionsByProvider}
          modelOptionsByProviderInstance={catalog.modelOptionsByProviderInstance}
          loadingModelProviders={catalog.loadingModelProviders}
          discoveryErrorsByProvider={catalog.discoveryErrorsByProvider}
          providerInstances={catalog.providerInstances}
          selectedProviderInstanceId={instanceId}
          threadId={peerDraftThreadId}
          runtimeModel={resolveRuntimeModelDescriptor({
            provider,
            model: modelSelection.model,
            runtimeModels,
          })}
          runtimeModelsByProvider={catalog.runtimeModelsByProvider}
          runtimeModelsByProviderInstance={catalog.runtimeModelsByProviderInstance}
          modelOptions={modelSelection.options}
          prompt=""
          onPromptChange={() => {}}
          onProviderModelChange={commitModel}
          {...(onSelectionCommitted ? { onSelectionCommitted } : {})}
          collapseAccountName={compact}
          hideContextWindowLabel={compact}
        />
      </span>
      {catalog.orchestraMode ? (
        <OrchestraWorkerPicker
          threadId={peerDraftThreadId}
          parentRuntimeMode={target.runtimeMode}
          fallbackProvider={provider}
          fallbackModel={modelSelection.model as ModelSlug}
          providers={catalog.providers}
          modelOptionsByProvider={catalog.modelOptionsByProvider}
          modelOptionsByProviderInstance={catalog.modelOptionsByProviderInstance}
          loadingModelProviders={catalog.loadingModelProviders}
          discoveryErrorsByProvider={catalog.discoveryErrorsByProvider}
          providerInstances={catalog.providerInstances}
          runtimeModelsByProvider={catalog.runtimeModelsByProvider}
          runtimeModelsByProviderInstance={catalog.runtimeModelsByProviderInstance}
          hideModelLabel={compact}
          hideStatusLabel={compact}
          {...(onSelectionCommitted ? { onSelectionCommitted } : {})}
          value={target.orchestraWorker}
          onChange={(next) => chooseComposerPeerWorker(selection.draftThreadId, next)}
        />
      ) : null}
    </>
  );
}
