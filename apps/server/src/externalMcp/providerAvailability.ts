// Live provider availability (settings + health) for the external MCP surface. Shared by the
// gateway (catalog, overview, create_task) and the service (bot binding defaults).
import type { ProviderKind, ServerProviderStatus } from "@synara/contracts";
import { deriveProviderInstances, isProviderKind } from "@synara/shared/providerInstances";
import { Effect } from "effect";

import { PROVIDER_KINDS } from "../agentGateway/toolInput.ts";
import {
  listDriverAccounts,
  pickDriverStatus,
  type AgentGatewayProviderAvailability,
  type AgentGatewayProviderInstanceAvailability,
} from "../agentGateway/targetResolver.ts";
import { ProviderHealth } from "../provider/Services/ProviderHealth.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const providerInstanceAvailability = (
  instance: ReturnType<typeof deriveProviderInstances>[number],
  status: ServerProviderStatus | undefined,
): AgentGatewayProviderInstanceAvailability => {
  const result = {
    instanceId: instance.instanceId,
    displayName: instance.displayName,
    isDefault: instance.isDefault,
    enabled: instance.enabled,
  };
  return status === undefined
    ? result
    : {
        ...result,
        available: status.available,
        authStatus: status.authStatus,
      };
};

export const makeExternalMcpProviderAvailabilityLoader = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const providerHealth = yield* ProviderHealth;
  return Effect.gen(function* () {
    const [serverSettings, statuses] = yield* Effect.all([
      settings.getSettings,
      providerHealth.getStatuses,
    ]);
    const statusByInstance = new Map<string, ServerProviderStatus>();
    for (const status of statuses) {
      if (isProviderKind(status.driver)) {
        const instanceId = status.instanceId ?? status.provider;
        statusByInstance.set(`${status.driver}\u0000${instanceId}`, status);
      }
    }
    const instances = deriveProviderInstances(serverSettings);
    return new Map<ProviderKind, AgentGatewayProviderAvailability>(
      PROVIDER_KINDS.map((provider) => {
        const status = pickDriverStatus(statuses, provider);
        const accounts = listDriverAccounts(instances, statuses, provider);
        const providerInstances = instances.filter((instance) => instance.driver === provider);
        return [
          provider,
          {
            enabled: serverSettings.providers[provider].enabled,
            ...(accounts.length > 0 ? { accounts } : {}),
            instances: providerInstances.map((instance) =>
              providerInstanceAvailability(
                instance,
                statusByInstance.get(`${instance.driver}\u0000${instance.instanceId}`),
              ),
            ),
            ...(status
              ? {
                  available: status.available,
                  authStatus: status.authStatus,
                  ...(status.message ? { message: status.message } : {}),
                }
              : {}),
          },
        ];
      }),
    );
  });
});
