// FILE: ComposerPeerControls.tsx
// Purpose: The new-chat composer's device chip and, while a paired computer is chosen, its
//          model chip. The project chip reuses ProjectPicker scoped to that computer.
// Layer: Chat composer controls
// Depends on: the environment registry (paired computers), the peer store partitions filled
//             from each computer's shell snapshot, and `providerListModels` through its relay.

import type { EnvironmentId, ModelSelection, ThreadId } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useTranslation } from "~/i18n";
import { CheckIcon, DeviceComputerIcon } from "~/lib/icons";
import {
  chooseComposerComputer,
  chooseComposerPeerModel,
  resetComposerPeerSelection,
  resolveComposerPeerModelSelection,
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
import { loadPeerModels, type PeerRequest } from "~/lib/peers/peerThreadCreate";
import { useStore } from "../../store";
import { selectEnvironmentState } from "../../storeState";
import type { Project } from "../../types";
import { ComputerPicker, type ComputerChoice } from "../hosts/ComputerPicker";
import { ProviderIcon } from "../ProviderIcon";
import { Menu, MenuItem, MenuTrigger } from "../ui/menu";
import { ComposerPickerMenuPopup } from "./ComposerPickerMenuPopup";
import { COMPOSER_TOOLBAR_CHIP_TRIGGER_CLASS_NAME } from "./composerPickerStyles";
import { PickerTriggerButton } from "./PickerTriggerButton";

const LOCAL_CHOICE_ID = "local";
const EMPTY_PROJECTS: readonly Project[] = [];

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
  readonly models: {
    readonly list: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
    readonly loading: boolean;
    readonly failed: boolean;
  };
  /** The project's default (else the composer's) provider instance, when there is one. */
  readonly baseSelection: ModelSelection | null;
  readonly modelSelection: ModelSelection | null;
}

/**
 * The paired computer this draft sends to, or null for this computer. Its projects come from
 * that computer's shell snapshot; its models from `providerListModels` on the project's
 * provider instance (the composer's own selection when the project has no default).
 */
export function useComposerPeerTarget(
  draftThreadId: ThreadId | null,
  fallbackModelSelection: ModelSelection | null,
  readPeerRequest: ReadPeerRequest = readSharedPeerRequest,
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
  const baseSelection = project
    ? (project.defaultModelSelection ?? fallbackModelSelection ?? null)
    : null;
  const online = peer?.state === "online";
  const models = useQuery({
    queryKey: [
      "composer-peer-models",
      environmentId,
      baseSelection?.provider ?? null,
      baseSelection?.instanceId ?? null,
    ],
    enabled: Boolean(environmentId && baseSelection && online),
    retry: 1,
    staleTime: 60_000,
    queryFn: () => loadPeerModels(readPeerRequest(environmentId!), baseSelection!),
  });
  if (!selection) return null;
  return {
    selection,
    peer,
    online,
    name: peer?.name ?? selection.environmentId,
    projects,
    project,
    models: {
      list: models.data ?? [],
      loading: models.isLoading,
      failed: models.isError,
    },
    baseSelection,
    modelSelection: resolveComposerPeerModelSelection({
      projectDefault: project?.defaultModelSelection,
      fallback: project ? fallbackModelSelection : null,
      models: models.data,
      modelSlug: selection.modelSlug,
    }),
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

/** The model chip that replaces the local model pickers while a paired computer is chosen. */
export function ComposerPeerModelPicker({
  target,
  compact = false,
}: {
  target: ComposerPeerTarget;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const { selection, project, baseSelection, models, modelSelection } = target;
  const chosen = models.list.find((model) => model.slug === modelSelection?.model) ?? null;
  const label = !project
    ? t("workspace:peerThread_model")
    : !baseSelection
      ? t("workspace:peerThread_noModel")
      : models.failed
        ? t("workspace:peerThread_loadError")
        : (chosen?.name ?? t("workspace:peerComposer_loadingModels"));
  const icon = <ProviderIcon provider={baseSelection?.provider} className="size-3.5" />;
  return (
    <Menu>
      <MenuTrigger
        render={
          <PickerTriggerButton
            data-testid="composer-peer-model-picker"
            icon={icon}
            label={label}
            compact={compact}
            aria-label={`${t("workspace:peerThread_model")}: ${label}`}
            variant="ghost"
            disabled={models.list.length === 0}
          />
        }
      />
      <ComposerPickerMenuPopup align="start" side="top" className="w-64">
        {models.list.map((model) => (
          <MenuItem
            key={model.slug}
            aria-current={model.slug === chosen?.slug ? true : undefined}
            onClick={() => chooseComposerPeerModel(selection.draftThreadId, model.slug)}
          >
            <span className="min-w-0 flex-1 truncate">{model.name}</span>
            {model.slug === chosen?.slug ? <CheckIcon className="size-3.5 shrink-0" /> : null}
          </MenuItem>
        ))}
      </ComposerPickerMenuPopup>
    </Menu>
  );
}
