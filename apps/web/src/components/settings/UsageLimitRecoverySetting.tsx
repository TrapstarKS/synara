// FILE: UsageLimitRecoverySetting.tsx
// Purpose: Server-owned recovery toggles: resume after usage limits and continue threads after a
//          server restart. Both change this computer's policy, never another computer's.

import {
  type ServerBooleanSettingState,
  useContinueThreadsAfterRestartSetting,
  useUsageLimitRecoverySetting,
} from "~/hooks/useUsageLimitRecoverySetting";
import { useTranslation } from "~/i18n";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsPanelPrimitives";

function ServerBooleanSettingRow(props: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly setting: ServerBooleanSettingState;
}) {
  const { t } = useTranslation();
  const { setting } = props;
  if (!setting.supported) return null;

  return (
    <SettingsRow
      id={props.id}
      title={props.title}
      description={props.description}
      control={
        <Switch
          checked={setting.enabled}
          disabled={!setting.ready}
          onCheckedChange={(checked) => void setting.setEnabled(Boolean(checked))}
          aria-label={t(props.title)}
        />
      }
    />
  );
}

export function UsageLimitRecoverySetting() {
  return (
    <ServerBooleanSettingRow
      id="setting-resume-after-usage-limits"
      title="settings:resumeAfterUsageLimits"
      description="settings:resumeAfterUsageLimitsDescription"
      setting={useUsageLimitRecoverySetting()}
    />
  );
}

export function ContinueThreadsAfterRestartSetting() {
  return (
    <ServerBooleanSettingRow
      id="setting-continue-threads-after-restart"
      title="settings:continueThreadsAfterRestart"
      description="settings:continueThreadsAfterRestartDescription"
      setting={useContinueThreadsAfterRestartSetting()}
    />
  );
}
