// FILE: peerCatalogQueries.ts
// Purpose: The query that reads a paired computer's provider accounts (`server.getComposerCatalog`),
//          shared by the composer's pickers and the Environment panel's Usage section so both
//          read one cache entry. Kept free of settings and UI imports.
// Layer: Peer data (renderer, no React)

import {
  WS_METHODS,
  type EnvironmentId,
  type ServerGetComposerCatalogResult,
} from "@synara/contracts";
import { queryOptions } from "@tanstack/react-query";

import type { PeerRequest } from "./peerThreadCreate";

/** The peer's provider accounts; shared by the composer's pickers and the Usage section. */
export function peerComposerCatalogQueryOptions(
  environmentId: EnvironmentId | null,
  online: boolean,
  readRequest: (environmentId: EnvironmentId) => PeerRequest,
) {
  return queryOptions({
    queryKey: ["peer-composer-catalog", environmentId],
    enabled: Boolean(environmentId && online),
    retry: 1,
    staleTime: 60_000,
    queryFn: () =>
      readRequest(environmentId!)<ServerGetComposerCatalogResult>(
        WS_METHODS.serverGetComposerCatalog,
        {},
      ),
  });
}
