// FILE: externalMcpBotBindingsReactQuery.ts
// Purpose: The one react-query definition of the owner's bot bindings (BOT-96 RPCs), shared by
//   the Bots screen sections that list, create and remove them so every change refreshes all.
// Layer: Web data access
// Exports: EXTERNAL_MCP_BOT_BINDINGS_QUERY_KEY, externalMcpBotBindingsQueryOptions

import { queryOptions } from "@tanstack/react-query";

import { ensureNativeApi } from "~/nativeApi";

export const EXTERNAL_MCP_BOT_BINDINGS_QUERY_KEY = ["server", "externalMcpBotBindings"] as const;

export function externalMcpBotBindingsQueryOptions() {
  return queryOptions({
    queryKey: EXTERNAL_MCP_BOT_BINDINGS_QUERY_KEY,
    queryFn: () => ensureNativeApi().server.listExternalMcpBotBindings({}),
    staleTime: 5_000,
    // Owner-only RPC: a refusal is definitive, retrying only repeats it.
    retry: false,
  });
}
