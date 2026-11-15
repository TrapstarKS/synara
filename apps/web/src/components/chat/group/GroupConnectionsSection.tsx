// FILE: GroupConnectionsSection.tsx
// Purpose: Shared MCP connection management and optional per-bot connector access.
// Layer: Group settings UI
// Exports: GroupConnectionsSection

import type { McpConnector } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";

import { SegmentedPicker } from "~/components/SegmentedPicker";
import { Switch } from "~/components/ui/switch";
import { useTranslation } from "~/i18n";
import { mcpConnectorsQueryOptions } from "~/lib/mcpConnectorsReactQuery";

import { McpConnectorsSettingsPanel } from "~/components/settings/McpConnectorsSettingsPanel";
import { McpConnectorGlyph } from "~/components/settings/McpConnectorGlyph";

function BotConnectorAccessSettings(props: {
  readonly connectorIds: null | ReadonlyArray<string>;
  readonly onChange: (connectorIds: null | string[]) => void;
}) {
  const { t } = useTranslation();
  const connectorsQuery = useQuery(mcpConnectorsQueryOptions());
  const connectors = connectorsQuery.data ?? [];
  const mode = props.connectorIds === null ? "all" : "selected";
  const selectedIds = new Set(props.connectorIds ?? []);

  const toggleConnector = (connectorId: string, checked: boolean) => {
    const nextIds = new Set(props.connectorIds ?? []);
    if (checked) nextIds.add(connectorId);
    else nextIds.delete(connectorId);
    props.onChange([...nextIds]);
  };

  return (
    <section className="space-y-3 rounded-xl border border-border/70 bg-muted/15 p-4">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">{t("bots:botConnectorAccess")}</h3>
        <p className="text-ui-sm leading-relaxed text-muted-foreground">
          {t("bots:botConnectorAccessDescription")}
        </p>
      </div>
      <SegmentedPicker
        value={mode}
        ariaLabel={t("bots:connectorAccessMode")}
        options={[
          { value: "all", label: t("bots:allConnectors") },
          {
            value: "selected",
            label: t("bots:selectedConnectors"),
            disabled: connectorsQuery.isPending || connectorsQuery.isError,
          },
        ]}
        onValueChange={(nextMode) => {
          if (nextMode === "all") {
            props.onChange(null);
          } else {
            props.onChange(connectors.map((connector) => connector.connectorId));
          }
        }}
      />
      {mode === "all" ? (
        <p className="text-ui-sm text-muted-foreground">{t("bots:allConnectorsSummary")}</p>
      ) : connectorsQuery.isPending ? (
        <p className="text-ui-sm text-muted-foreground" role="status">
          {t("bots:loadingConnectors")}
        </p>
      ) : connectorsQuery.isError ? (
        <p className="text-ui-sm text-destructive" role="alert">
          {connectorsQuery.error instanceof Error
            ? connectorsQuery.error.message
            : t("settings:connectorsLoadFailed")}
        </p>
      ) : (
        <div className="space-y-2">
          {props.connectorIds?.length === 0 ? (
            <p className="text-ui-sm text-muted-foreground" role="status">
              {t("bots:noConnectorsSelected")}
            </p>
          ) : null}
          {connectors.length === 0 ? (
            <p className="text-ui-sm text-muted-foreground" role="status">
              {t("bots:noSavedConnectors")}
            </p>
          ) : (
            <ul className="divide-y divide-border/50 rounded-lg border border-border/60">
              {connectors.map((connector) => (
                <ConnectorAccessRow
                  key={connector.connectorId}
                  connector={connector}
                  checked={selectedIds.has(connector.connectorId)}
                  onCheckedChange={(checked) => toggleConnector(connector.connectorId, checked)}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function ConnectorAccessRow(props: {
  readonly connector: McpConnector;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  const { connector } = props;
  const status =
    connector.status === "needs-auth"
      ? t("bots:connectorNeedsAuth")
      : connector.status === "unreachable"
        ? t("bots:connectorNotRunning")
        : t("bots:connectorConnected");

  return (
    <li className="flex min-w-0 items-center gap-3 px-3 py-2.5">
      <McpConnectorGlyph
        name={connector.name}
        url={connector.transport === "stdio" ? undefined : connector.url}
        className="size-9"
        iconClassName="size-4"
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-ui font-medium text-foreground">{connector.name}</p>
        <p className="text-ui-sm text-muted-foreground">{status}</p>
      </div>
      <Switch
        checked={props.checked}
        onCheckedChange={(checked) => props.onCheckedChange(Boolean(checked))}
        aria-label={t("bots:allowConnector", { name: connector.name })}
      />
    </li>
  );
}

export function GroupConnectionsSection(
  props: {
    readonly showHeading?: boolean;
    readonly connectorIds?: null | ReadonlyArray<string> | undefined;
    readonly onConnectorIdsChange?: ((connectorIds: null | string[]) => void) | undefined;
  } = {},
) {
  const { t } = useTranslation();
  const hasBotControls =
    props.connectorIds !== undefined && props.onConnectorIdsChange !== undefined;

  return (
    <div className="space-y-5">
      {props.showHeading !== false ? (
        <h2 className="text-ui-lg font-semibold text-foreground">{t("bots:connections")}</h2>
      ) : null}
      <p className="rounded-xl border border-border/70 bg-muted/25 px-4 py-3 text-ui-sm leading-relaxed text-muted-foreground">
        {t("bots:connectionsScopeNote")}
      </p>
      {hasBotControls ? (
        <BotConnectorAccessSettings
          connectorIds={props.connectorIds!}
          onChange={props.onConnectorIdsChange!}
        />
      ) : null}
      <McpConnectorsSettingsPanel active />
    </div>
  );
}
