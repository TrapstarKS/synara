// FILE: DefaultOrchestraWorkerRow.tsx
// Purpose: Settings row that shows the Orchestra worker new chats start with and clears it.
//   Choosing a worker happens in the chat; this row only shows and resets the shared default.
// Layer: Settings UI
// Depends on: composer draft store (stickyOrchestraWorker, synced as NewThreadDefaults), server config.

import { formatModelDisplayName } from "@synara/shared/model";
import { useQuery } from "@tanstack/react-query";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useTranslation } from "~/i18n";
import { serverConfigQueryOptions } from "~/lib/serverReactQuery";

import { ProviderOptionLabel } from "../ProviderIcon";
import { SettingResetButton } from "./SettingControls";
import { SettingsRow } from "./SettingsPanelPrimitives";

export function DefaultOrchestraWorkerRow() {
  const { t } = useTranslation();
  const supported = useQuery(serverConfigQueryOptions()).data?.orchestraMode === true;
  const worker = useComposerDraftStore((state) => state.stickyOrchestraWorker);
  const setStickyOrchestraWorker = useComposerDraftStore((state) => state.setStickyOrchestraWorker);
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
        <span
          className="flex min-w-0 items-center text-ui-sm text-muted-foreground"
          data-testid="default-orchestra-worker-value"
        >
          {worker ? (
            <ProviderOptionLabel
              provider={worker.provider}
              label={formatModelDisplayName(worker.model) ?? worker.model}
            />
          ) : (
            t("settings:general_orchestraWorkerOff")
          )}
        </span>
      }
    />
  );
}
