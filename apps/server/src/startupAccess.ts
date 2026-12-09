import type { ExternalMcpLoopbackGateCode } from "@synara/contracts";

export const isWildcardHost = (host: string | undefined): boolean =>
  host === "0.0.0.0" || host === "::" || host === "[::]";

export const isLoopbackHost = (host: string | undefined): boolean => {
  if (!host) return true;
  const normalized = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
};

/**
 * Why loopback-only owner features (external MCP, inbound Bots push) are off,
 * or null when they are on. `publicUrl` wins because it exposes the server even
 * on a loopback host. Only the reason leaves the server, never the URL or host.
 */
export const externalMcpLoopbackGateCode = (config: {
  readonly host: string | undefined;
  readonly publicUrl: URL | string | undefined;
}): ExternalMcpLoopbackGateCode | null => {
  if (config.publicUrl !== undefined) return "external-mcp-public-url";
  if (!isLoopbackHost(config.host)) return "external-mcp-non-loopback";
  return null;
};

export const formatHostForUrl = (host: string): string =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

export const resolveListeningPort = (address: unknown, fallbackPort: number): number => {
  if (
    typeof address === "object" &&
    address !== null &&
    "port" in address &&
    typeof address.port === "number"
  ) {
    return address.port;
  }
  return fallbackPort;
};
