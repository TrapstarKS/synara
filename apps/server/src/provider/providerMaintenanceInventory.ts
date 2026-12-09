// Purpose: Turns one machine's provider statuses into fleet-update candidates, one per driver.
// Layer: Pure server helper; the update itself stays in ProviderHealth/providerMaintenance.
import type { MaintenanceInventoryProvider, ServerProviderStatus } from "@synara/contracts";

import { PACKAGE_MANAGED_PROVIDER_UPDATES } from "./Layers/ProviderHealth.ts";
import { compareSemverVersions } from "./providerMaintenance.ts";

export const PROVIDER_MANUAL_REASON_UNSUPPORTED =
  "Synara cannot update this provider. Update it manually.";
export const PROVIDER_MANUAL_REASON_NO_COMMAND =
  "Synara found no supported update command for this install. Update it manually.";
export const PROVIDER_MANUAL_REASON_DIVERGENT =
  "Instances of this provider use different update commands. Update them manually.";

// Matches the contract's Version bound; longer CLI output is reported as unknown.
const MAX_VERSION_LENGTH = 128;

function boundedVersion(version: string | null | undefined): string | null {
  return version && version.length <= MAX_VERSION_LENGTH ? version : null;
}

function hasSynaraUpdatePath(driver: ServerProviderStatus["driver"]): boolean {
  if (!Object.hasOwn(PACKAGE_MANAGED_PROVIDER_UPDATES, driver)) return false;
  const definition =
    PACKAGE_MANAGED_PROVIDER_UPDATES[driver as keyof typeof PACKAGE_MANAGED_PROVIDER_UPDATES];
  return Boolean(
    definition && (definition.npmPackageName || definition.homebrew || definition.nativeUpdate),
  );
}

/**
 * Enabled instances behind a known latest version, deduplicated by driver. A driver
 * is one-click only when every behind instance can update and shares one command.
 */
export function buildProviderMaintenanceCandidates(
  statuses: ReadonlyArray<ServerProviderStatus>,
): MaintenanceInventoryProvider[] {
  const byDriver = new Map<ServerProviderStatus["driver"], ServerProviderStatus[]>();
  for (const status of statuses) {
    const advisory = status.versionAdvisory;
    if (status.enabled === false || advisory?.status !== "behind_latest") continue;
    if (!boundedVersion(advisory.latestVersion)) continue;
    const group = byDriver.get(status.driver);
    if (group) group.push(status);
    else byDriver.set(status.driver, [status]);
  }

  return [...byDriver].map(([driver, group]) => {
    const advisories = group.map((status) => status.versionAdvisory!);
    const latestVersion = advisories
      .map((advisory) => advisory.latestVersion!)
      .reduce((max, version) => (compareSemverVersions(version, max) > 0 ? version : max));
    const currentVersions = advisories
      .map((advisory) => boundedVersion(advisory.currentVersion))
      .filter((version): version is string => version !== null);
    const currentVersion =
      currentVersions.length === 0
        ? null
        : currentVersions.reduce((min, version) =>
            compareSemverVersions(version, min) < 0 ? version : min,
          );
    const commands = new Set(advisories.map((advisory) => advisory.updateCommand));

    let manualReason: string | undefined;
    if (!hasSynaraUpdatePath(driver)) manualReason = PROVIDER_MANUAL_REASON_UNSUPPORTED;
    else if (advisories.some((advisory) => !advisory.canUpdate || !advisory.updateCommand))
      manualReason = PROVIDER_MANUAL_REASON_NO_COMMAND;
    else if (commands.size > 1) manualReason = PROVIDER_MANUAL_REASON_DIVERGENT;

    const candidate: MaintenanceInventoryProvider = {
      provider: driver,
      instanceId: group[0]!.instanceId,
      currentVersion,
      latestVersion,
      oneClick: manualReason === undefined,
    };
    return manualReason ? { ...candidate, manualReason } : candidate;
  });
}
