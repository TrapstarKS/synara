import {
  ExternalMcpLoopbackGateCode,
  type DesktopHostedSynaraConnectionState,
  type HostedBotsOverview,
  type McpConnectorStatus,
} from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { Schema } from "effect";
import { useState } from "react";
import { SettingsEmptyState } from "~/components/settings/SettingsPanelPrimitives";
import { Button } from "~/components/ui/button";
import { useTranslation } from "~/i18n";
import { ArrowUpRightIcon } from "~/lib/icons";
import { openHostedWorkspace } from "~/lib/openHostedWorkspace";
import { ensureNativeApi } from "~/nativeApi";

/** States that replace the Bots overview: nothing useful can be shown instead. */
export type HostedBotsScreenState =
  | "noConnector"
  | "oauthExpired"
  | "connectorUnreachable"
  | "connectorsUnavailable"
  | "readTimeout"
  | "readError"
  | "empty";

/** States shown above the overview: reads still work, inbound work does not. */
export type HostedBotsNotice = "gatePublicUrl" | "gateNonLoopback" | "integrationExpired";

/** Every state, in render order; fixtures and tests iterate this. */
export const HOSTED_BOTS_STATES = [
  "noConnector",
  "oauthExpired",
  "connectorUnreachable",
  "connectorsUnavailable",
  "readTimeout",
  "readError",
  "empty",
  "gatePublicUrl",
  "gateNonLoopback",
  "integrationExpired",
] as const satisfies readonly (HostedBotsScreenState | HostedBotsNotice)[];

type HostedBotsAction = "settings" | "reconnect" | "retry" | "openWorkspace" | null;

const STATE_COPY: Record<
  HostedBotsScreenState | HostedBotsNotice,
  { message: string; action: HostedBotsAction; alert: boolean }
> = {
  noConnector: { message: "bots:hostedBotsNoConnector", action: "settings", alert: false },
  oauthExpired: { message: "bots:hostedBotsOauthExpired", action: "reconnect", alert: true },
  connectorUnreachable: {
    message: "bots:hostedBotsConnectorUnreachable",
    action: "settings",
    alert: true,
  },
  connectorsUnavailable: {
    message: "bots:hostedBotsConnectorsUnavailable",
    action: null,
    alert: true,
  },
  readTimeout: { message: "bots:hostedBotsReadTimeout", action: "retry", alert: true },
  readError: { message: "bots:hostedOverviewFailed", action: "retry", alert: true },
  empty: { message: "bots:hostedBotsEmpty", action: "openWorkspace", alert: false },
  gatePublicUrl: { message: "bots:hostedBotsGatePublicUrl", action: null, alert: false },
  gateNonLoopback: { message: "bots:hostedBotsGateNonLoopback", action: null, alert: false },
  integrationExpired: {
    message: "bots:hostedBotsIntegrationExpired",
    action: "reconnect",
    alert: true,
  },
};

const ACTION_LABEL: Record<Exclude<HostedBotsAction, null>, string> = {
  settings: "bots:hostedBotsOpenSettings",
  reconnect: "bots:hostedBotsReconnect",
  retry: "bots:hostedWorkspaceReload",
  openWorkspace: "bots:hostedBotsOpenWorkspace",
};

/** The `WsRpcError.code` a failed RPC carried, if any. */
function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * The state that replaces the overview, or null when the overview renders.
 * Connector problems win over read problems: a read cannot succeed without it.
 */
export function resolveHostedBotsScreenState(input: {
  connectorId: string | null;
  connectorStatus: McpConnectorStatus | null;
  connectorsError: unknown;
  overviewError: unknown;
  overview: HostedBotsOverview | undefined;
}): HostedBotsScreenState | null {
  if (!input.connectorId) {
    if (errorCode(input.connectorsError) === "mcp-connectors-unavailable") {
      return "connectorsUnavailable";
    }
    if (input.connectorStatus === "needs-auth") return "oauthExpired";
    if (input.connectorStatus === "unreachable") return "connectorUnreachable";
    return "noConnector";
  }
  if (input.overviewError) {
    const code = errorCode(input.overviewError);
    if (code === "mcp-connectors-unavailable") return "connectorsUnavailable";
    if (code === "hosted_read_timeout") return "readTimeout";
    return "readError";
  }
  const overview = input.overview;
  if (
    overview &&
    overview.agents.length === 0 &&
    overview.channels.length === 0 &&
    overview.tasks.length === 0
  ) {
    return "empty";
  }
  return null;
}

const isGateCode = Schema.is(ExternalMcpLoopbackGateCode);

/**
 * Notices for the overview. The gate comes from the server's own refusal code
 * (never its URL); the integration from the desktop bridge's saved connection.
 */
export function resolveHostedBotsNotices(input: {
  gateError: unknown;
  integration: DesktopHostedSynaraConnectionState | null | undefined;
  workspaceOrigin: string | null;
  nowMs: number;
}): HostedBotsNotice[] {
  const notices: HostedBotsNotice[] = [];
  const code = errorCode(input.gateError);
  if (isGateCode(code)) {
    notices.push(code === "external-mcp-public-url" ? "gatePublicUrl" : "gateNonLoopback");
  }
  const integration = input.integration;
  if (
    integration &&
    integration.origin !== null &&
    integration.origin === input.workspaceOrigin &&
    (integration.status === "expired" ||
      (integration.status === "connected" &&
        integration.expiresAt !== null &&
        Date.parse(integration.expiresAt) <= input.nowMs))
  ) {
    notices.push("integrationExpired");
  }
  return notices;
}

/** Shares the settings panel's query key: same RPC, same data. */
const EXTERNAL_MCP_INTEGRATIONS_QUERY_KEY = ["server", "externalMcpIntegrations"] as const;
const HOSTED_SYNARA_CONNECTION_QUERY_KEY = ["desktop", "hostedSynaraConnection"] as const;

/** Reads the inbound gate and the desktop integration for {@link resolveHostedBotsNotices}. */
export function useHostedBotsNotices(savedUrl: string | null): HostedBotsNotice[] {
  const connection = window.desktopBridge?.hostedWorkspace?.synaraConnection;
  const gate = useQuery({
    queryKey: EXTERNAL_MCP_INTEGRATIONS_QUERY_KEY,
    queryFn: () => ensureNativeApi().server.listExternalMcpIntegrations(),
    enabled: savedUrl !== null,
    staleTime: 30_000,
    retry: false,
  });
  const integration = useQuery({
    queryKey: HOSTED_SYNARA_CONNECTION_QUERY_KEY,
    queryFn: () => connection!.getState(),
    enabled: savedUrl !== null && Boolean(connection),
    staleTime: 30_000,
    retry: false,
  });
  return resolveHostedBotsNotices({
    gateError: gate.error,
    integration: integration.data,
    workspaceOrigin: savedUrl ? new URL(savedUrl).origin : null,
    nowMs: Date.now(),
  });
}

/**
 * One Bots screen state: an i18n message and at most one action. Never renders
 * the workspace URL, connector URL or any token.
 */
export function HostedBotsState(props: {
  state: HostedBotsScreenState | HostedBotsNotice;
  workspaceUrl: string | null;
  retrying?: boolean;
  onOpenSettings: () => void;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const [openFailed, setOpenFailed] = useState(false);
  const [opening, setOpening] = useState(false);
  const copy = STATE_COPY[props.state];
  const action = copy.action === "retry" && !props.onRetry ? null : copy.action;

  const runAction = async () => {
    if (action === "retry") {
      props.onRetry?.();
      return;
    }
    if (action === "openWorkspace") {
      if (!props.workspaceUrl || opening) return;
      setOpening(true);
      setOpenFailed(false);
      try {
        await openHostedWorkspace(props.workspaceUrl);
      } catch {
        setOpenFailed(true);
      } finally {
        setOpening(false);
      }
      return;
    }
    props.onOpenSettings();
  };

  return (
    <SettingsEmptyState
      layout="status"
      tone={copy.alert ? "destructive" : "muted"}
      className="flex flex-col items-start gap-3"
    >
      <div data-slot="hosted-bots-state" data-state={props.state} className="contents">
        <p role={copy.alert ? "alert" : "status"}>{t(copy.message)}</p>
        {action ? (
          <Button
            size="sm"
            variant="outline"
            disabled={
              (action === "retry" && props.retrying) ||
              (action === "openWorkspace" && (!props.workspaceUrl || opening))
            }
            onClick={() => void runAction()}
          >
            {t(ACTION_LABEL[action])}
            {action === "openWorkspace" ? <ArrowUpRightIcon className="size-3.5" /> : null}
          </Button>
        ) : null}
        {openFailed ? <p role="alert">{t("bots:hostedWorkspaceOpenFailed")}</p> : null}
      </div>
    </SettingsEmptyState>
  );
}
