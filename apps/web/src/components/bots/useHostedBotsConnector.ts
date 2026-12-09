import { useQuery } from "@tanstack/react-query";
import { useAppSettings } from "~/appSettings";
import { mcpConnectorsQueryOptions } from "~/lib/mcpConnectorsReactQuery";
import { normalizeHostedWorkspaceUrl } from "~/lib/hostedWorkspaceUrl";

type ConnectorEntry = {
  connectorId: string;
  transport?: string | undefined;
  url?: string | null | undefined;
  status: string;
};

/**
 * The connected MCP connector of the saved hosted workspace. Paired clients see
 * connector URLs cut to their origin, so the origin also matches.
 */
export function findHostedWorkspaceConnector<C extends ConnectorEntry>(
  connectors: readonly C[] | undefined,
  savedUrl: string | null,
  { connectedOnly = true }: { connectedOnly?: boolean } = {},
): C | undefined {
  if (!savedUrl) return undefined;
  const mcpUrl = new URL("/mcp", savedUrl).href;
  const origin = new URL(savedUrl).origin;
  const matches = connectors?.filter(
    (entry) => entry.transport !== "stdio" && (entry.url === mcpUrl || entry.url === origin),
  );
  const connected = matches?.find((entry) => entry.status === "connected");
  return connectedOnly ? connected : (connected ?? matches?.[0]);
}

export function useHostedBotsConnector() {
  const { settings } = useAppSettings();
  const savedUrl = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const connectors = useQuery(mcpConnectorsQueryOptions());
  // A matching connector that is not connected tells the screen why (e.g. sign-in expired).
  const match = findHostedWorkspaceConnector(connectors.data, savedUrl, { connectedOnly: false });
  return {
    savedUrl,
    connectorId: match?.status === "connected" ? match.connectorId : null,
    connectorStatus: match?.status ?? null,
    connectorsPending: connectors.isPending,
    connectorsError: connectors.error,
  };
}
