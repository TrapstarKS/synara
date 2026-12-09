// FILE: DefaultOrchestraWorkerRow.tsx
// Purpose: Settings row for the Orchestra worker new chats start with: the composer's
//   worker picker (compact) to choose it or pick Off, plus the standard reset to Off.
// Layer: Settings UI
// Depends on: composer draft store (stickyOrchestraWorker, synced as NewThreadDefaults),
//   OrchestraWorkerPicker, the shared provider model catalog, server config.

import { ThreadId, type ProviderKind } from "@synara/contracts";
import { getDefaultModel } from "@synara/shared/model";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { getProviderInstanceOptions, useAppSettings } from "~/appSettings";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useProviderModelCatalog } from "~/hooks/useProviderModelCatalog";
import { useProviderStatusesForLocalConfig } from "~/hooks/useProviderStatusesForLocalConfig";
import { useTranslation } from "~/i18n";
import { resolveProviderDiscoveryCwd } from "~/lib/providerDiscovery";
import { serverConfigQueryOptions } from "~/lib/serverReactQuery";
import { DEFAULT_RUNTIME_MODE } from "~/types";

import { OrchestraWorkerPicker } from "../chat/ComposerOrchestraWorkerPicker";
import { SettingResetButton } from "./SettingControls";
import { SettingsRow } from "./SettingsPanelPrimitives";

// The picker is keyed by thread; the default belongs to no thread, so it reads no draft.
const SETTINGS_WORKER_PICKER_THREAD_ID = ThreadId.makeUnsafe("settings-default-orchestra-worker");

export function DefaultOrchestraWorkerRow() {
  const { t } = useTranslation();
  const serverConfig = useQuery(serverConfigQueryOptions()).data;
  const supported = serverConfig?.orchestraMode === true;
  const worker = useComposerDraftStore((state) => state.stickyOrchestraWorker);
  const setStickyOrchestraWorker = useComposerDraftStore((state) => state.setStickyOrchestraWorker);
  const stickyRuntimeMode = useComposerDraftStore((state) => state.stickyRuntimeMode);
  const stickyActiveProvider = useComposerDraftStore((state) => state.stickyActiveProvider);
  const stickyModelSelectionByProvider = useComposerDraftStore(
    (state) => state.stickyModelSelectionByProvider,
  );
  const { settings } = useAppSettings();
  const providerStatuses = useProviderStatusesForLocalConfig();
  const providerInstances = useMemo(() => getProviderInstanceOptions(settings), [settings]);
  const [open, setOpen] = useState(false);

  // With no worker the panel opens on the provider/model new chats start with.
  const stickySelection = stickyActiveProvider
    ? stickyModelSelectionByProvider[stickyActiveProvider]
    : undefined;
  const fallbackProvider: ProviderKind = worker?.provider ?? stickySelection?.provider ?? "codex";
  const fallbackModel =
    worker?.model ??
    stickySelection?.model ??
    getDefaultModel(fallbackProvider) ??
    getDefaultModel("codex");
  const modelHintByProvider = useMemo(
    () => ({ [fallbackProvider]: fallbackModel }),
    [fallbackModel, fallbackProvider],
  );
  const catalog = useProviderModelCatalog({
    selectedProvider: fallbackProvider,
    selectedProviderInstanceId: worker?.instanceId ?? null,
    discoveryEnabled: supported && open,
    cwd: resolveProviderDiscoveryCwd({
      activeThreadWorktreePath: null,
      activeProjectCwd: null,
      serverCwd: serverConfig?.cwd ?? null,
    }),
    modelHintByProvider,
  });
  if (!supported) return null;

  return (
    <SettingsRow
      id="setting-default-orchestra-worker"
      title="settings:general_orchestraWorker"
      description="settings:general_orchestraWorkerDescription"
      resetAction={
        worker ? (
          <SettingResetButton
            label={t("settings:general_orchestraWorkerResetLabel")}
            onClick={() => setStickyOrchestraWorker(null)}
          />
        ) : null
      }
      control={
        <div className="flex min-w-0 items-center" data-testid="default-orchestra-worker-value">
          <OrchestraWorkerPicker
            threadId={SETTINGS_WORKER_PICKER_THREAD_ID}
            value={worker}
            onChange={setStickyOrchestraWorker}
            // New chats start in the shared access mode; the worker never runs wider.
            parentRuntimeMode={stickyRuntimeMode ?? DEFAULT_RUNTIME_MODE}
            fallbackProvider={fallbackProvider}
            fallbackModel={fallbackModel}
            hideStatusLabel
            open={open}
            onOpenChange={setOpen}
            providers={providerStatuses}
            modelOptionsByProvider={catalog.modelOptionsByProvider}
            modelOptionsByProviderInstance={catalog.modelOptionsByProviderInstance}
            loadingModelProviders={catalog.loadingModelProviders}
            onRefreshModels={catalog.refreshModels}
            discoveryErrorsByProvider={catalog.discoveryErrorsByProvider}
            hiddenProviders={settings.hiddenProviders}
            providerOrder={settings.providerOrder}
            providerInstances={providerInstances}
            runtimeModelsByProvider={catalog.runtimeModelsByProvider}
            runtimeModelsByProviderInstance={catalog.runtimeModelsByProviderInstance}
          />
        </div>
      }
    />
  );
}
