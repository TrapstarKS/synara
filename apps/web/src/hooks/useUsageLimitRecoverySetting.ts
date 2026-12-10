// FILE: useUsageLimitRecoverySetting.ts
// Purpose: Read and toggle a boolean policy owned by this computer's server settings
//          ("resume after usage limits", "continue threads after restart").
// Layer: Server settings hook shared by Settings and the composer usage-limit popover.

import { WS_USAGE_LIMIT_RECOVERY_CAPABILITY } from "@synara/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "~/i18n";
import { serverQueryKeys, serverSettingsQueryOptions } from "~/lib/serverReactQuery";
import {
  ensureNativeApi,
  onNativeApiServerCapabilitiesChange,
  readNativeApiServerCapability,
} from "~/nativeApi";
import { toastManager } from "~/components/ui/toast";

const subscribe = (listener: () => void) => onNativeApiServerCapabilitiesChange(listener);
const readUsageLimitCapability = () =>
  readNativeApiServerCapability(WS_USAGE_LIMIT_RECOVERY_CAPABILITY);
const unavailable = () => false;
const alwaysSupported = () => true;

export type ServerBooleanSettingKey = "autoResumeAfterUsageLimits" | "continueThreadsAfterRestart";

export interface ServerBooleanSettingState {
  /** The connected server can act on this setting. */
  readonly supported: boolean;
  readonly enabled: boolean;
  /** Settings are loaded and no update is in flight. */
  readonly ready: boolean;
  /** Resolves true once the server accepted the new policy. */
  readonly setEnabled: (enabled: boolean) => Promise<boolean>;
}

export type UsageLimitRecoverySettingState = ServerBooleanSettingState;

export function useServerBooleanSetting(options: {
  readonly key: ServerBooleanSettingKey;
  /** Toast title (i18n key) shown when the server rejects the update. */
  readonly errorTitle: string;
  /** Stable capability reader; omit when every server that knows the key honors it. */
  readonly readSupported?: () => boolean;
}): ServerBooleanSettingState {
  const { key, errorTitle, readSupported = alwaysSupported } = options;
  const { t } = useTranslation();
  const supported = useSyncExternalStore(subscribe, readSupported, unavailable);
  const queryClient = useQueryClient();
  const settings = useQuery(serverSettingsQueryOptions());
  const mutationInFlight = useRef(false);
  const [pending, setPending] = useState(false);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (mutationInFlight.current) return false;
      mutationInFlight.current = true;
      setPending(true);
      // `.finally` instead of try/finally: React Compiler skips hooks and components that use it.
      return (async () => {
        try {
          const next = await ensureNativeApi().server.updateSettings({ [key]: enabled });
          queryClient.setQueryData(serverQueryKeys.settings(), next);
          return true;
        } catch (error) {
          toastManager.add({
            type: "error",
            title: t(errorTitle),
            description: error instanceof Error ? error.message : undefined,
          });
          await queryClient
            .invalidateQueries({ queryKey: serverQueryKeys.settings() })
            .catch(() => undefined);
          return false;
        }
      })().finally(() => {
        mutationInFlight.current = false;
        setPending(false);
      });
    },
    [errorTitle, key, queryClient, t],
  );

  return {
    supported,
    enabled: settings.data?.[key] === true,
    ready: settings.data !== undefined && !pending,
    setEnabled,
  };
}

export function useUsageLimitRecoverySetting(): UsageLimitRecoverySettingState {
  return useServerBooleanSetting({
    key: "autoResumeAfterUsageLimits",
    errorTitle: "settings:couldNotUpdateUsageLimitRecovery",
    readSupported: readUsageLimitCapability,
  });
}

export function useContinueThreadsAfterRestartSetting(): ServerBooleanSettingState {
  return useServerBooleanSetting({
    key: "continueThreadsAfterRestart",
    errorTitle: "settings:couldNotUpdateContinueThreadsAfterRestart",
  });
}
