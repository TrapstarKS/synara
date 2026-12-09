// FILE: PrivacySettingsView.tsx
// Purpose: Settings › Privacy: what Synara shares (product analytics) and what it may read
//          on this computer (Safari sign-ins for the in-app browser, other CLIs' sessions).
// Layer: Settings view
// Exports: PrivacySettingsView

import type { AppSettingsBinding } from "~/appSettings";
import { SafariAccessSetupButton } from "~/components/SafariAccessOnboarding";
import { BooleanSettingRow } from "~/components/settings/BooleanSettingRow";
import { ProductAnalyticsSettingsPanel } from "~/components/settings/ProductAnalyticsSettingsPanel";
import { SettingsSection } from "~/components/settings/SettingsPanelPrimitives";

export function PrivacySettingsView(binding: AppSettingsBinding) {
  return (
    <div className="space-y-6">
      <SafariAccessSetupButton />
      <ProductAnalyticsSettingsPanel />
      <SettingsSection title="settings:onThisComputer">
        <BooleanSettingRow
          {...binding}
          id="setting-external-cli-sessions"
          settingKey="externalCliSessionsEnabled"
          title="settings:externalCliSessions"
          description="settings:externalCliSessionsDescription"
          resetLabel="settings:externalCliSessions2"
          ariaLabel="settings:showExternalCliSessions"
        />
      </SettingsSection>
    </div>
  );
}
