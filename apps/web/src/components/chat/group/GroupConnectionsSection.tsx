// FILE: GroupConnectionsSection.tsx
// Purpose: Shared, computer-wide MCP connections inside bot settings and the Bots dashboard.
// Layer: Group settings UI
// Exports: GroupConnectionsSection

import { McpConnectorsSettingsPanel } from "~/components/settings/McpConnectorsSettingsPanel";
import { useTranslation } from "~/i18n";

export function GroupConnectionsSection(props: { readonly showHeading?: boolean } = {}) {
  const { t } = useTranslation();

  return (
    <div className="space-y-5">
      {props.showHeading !== false ? (
        <h2 className="text-ui-lg font-semibold text-foreground">{t("bots:connections")}</h2>
      ) : null}
      <p className="rounded-xl border border-border/70 bg-muted/25 px-4 py-3 text-ui-sm leading-relaxed text-muted-foreground">
        {t("bots:connectionsScopeNote")}
      </p>
      <McpConnectorsSettingsPanel active />
    </div>
  );
}
