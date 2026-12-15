// FILE: composerCatalog.ts
// Purpose: Builds `server.getComposerCatalog`, the provider accounts a paired computer's composer
//          needs to offer this computer's models, efforts and Orchestra worker like a local one.
// Layer: Server RPC projection
// Depends on: provider statuses (ProviderHealth) and the settings' provider instance map.

import type {
  ProviderInstanceConfigMap,
  ServerComposerCatalogProvider,
  ServerGetComposerCatalogResult,
  ServerProviderStatus,
} from "@synara/contracts";

/**
 * Copies only the fields the pickers read. Account email and organization, auth labels, binary
 * paths, version advisories and update output stay on this computer.
 */
export function buildComposerCatalog(input: {
  readonly providers: ReadonlyArray<ServerProviderStatus>;
  readonly providerInstances: ProviderInstanceConfigMap;
  readonly orchestraMode: boolean;
  readonly supportsComposerPredictions: boolean;
}): ServerGetComposerCatalogResult {
  const providers = input.providers.map((status): ServerComposerCatalogProvider => {
    const accentColor = input.providerInstances[status.instanceId]?.accentColor;
    return {
      instanceId: status.instanceId,
      driver: status.driver,
      ...(status.displayName ? { displayName: status.displayName } : {}),
      ...(accentColor ? { accentColor } : {}),
      enabled: status.enabled !== false,
      status: status.status,
      available: status.available,
      authStatus: status.authStatus,
      ...(status.autoAvailable !== undefined ? { autoAvailable: status.autoAvailable } : {}),
      checkedAt: status.checkedAt,
    };
  });
  return {
    providers,
    orchestraMode: input.orchestraMode,
    supportsAccountHandoff: true,
    supportsComposerPredictions: input.supportsComposerPredictions,
  };
}
