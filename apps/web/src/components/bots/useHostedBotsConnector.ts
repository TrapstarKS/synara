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
): C | undefined {
  if (!savedUrl) return undefined;
  const mcpUrl = new URL("/mcp", savedUrl).href;
  const origin = new URL(savedUrl).origin;
  return connectors?.find(
    (entry) =>
      entry.transport !== "stdio" &&
      (entry.url === mcpUrl || entry.url === origin) &&
      entry.status === "connected",
  );
}

export function useHostedBotsConnector() {
  const { settings } = useAppSettings();
  const savedUrl = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const connectors = useQuery(mcpConnectorsQueryOptions());
  const connector = findHostedWorkspaceConnector(connectors.data, savedUrl);
  return {
    savedUrl,
    connectorId: connector?.connectorId ?? null,
    connectorsPending: connectors.isPending,
  };
}
