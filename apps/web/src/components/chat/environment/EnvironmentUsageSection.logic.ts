// FILE: EnvironmentUsageSection.logic.ts
// Purpose: Pure compact-summary decisions for provider rows in the Environment panel.

import type {
  ProviderInstanceId,
  ProviderKind,
  ServerProviderUsageSnapshot,
} from "@synara/contracts";
import { providerUsageDisplayName } from "@synara/shared/providerUsage";
import { t } from "~/i18n";
import { type RateLimitStatus } from "~/lib/rateLimitStatus";
import { rateLimitWindowDisplayLabel } from "~/lib/rateLimits";
import type { ProviderUsageDisplayRow } from "~/lib/providerUsageDisplay";

export interface EnvironmentProviderUsageSummary {
  readonly rows: ReadonlyArray<ProviderUsageDisplayRow>;
  readonly statusLabel: string;
  readonly ariaLabel: string;
}

function providerUsageStatusLabel(
  snapshot: ServerProviderUsageSnapshot | undefined,
  hasUsageLines: boolean,
  translate: typeof t,
): string {
  switch (snapshot?.status) {
    case "needs-auth":
      return translate("chat:providerModelPicker_signIn");
    case "unsupported":
      return translate("chat:providerUsage_unsupported");
    case "error":
      return translate("chat:providerModelPicker_unavailable");
    default:
      return hasUsageLines ? translate("chat:connected") : translate("settings:usageNoData");
  }
}

export function resolveEnvironmentProviderUsageSummary(
  input: {
    readonly providerName: string;
    readonly rows: ReadonlyArray<ProviderUsageDisplayRow>;
    /** Live batch snapshot when available; the row renders without one (local/thread fallbacks). */
    readonly snapshot: ServerProviderUsageSnapshot | undefined;
    readonly hasUsageLines: boolean;
  },
  translate: typeof t = t,
): EnvironmentProviderUsageSummary {
  const statusLabel = providerUsageStatusLabel(input.snapshot, input.hasUsageLines, translate);
  const rowSummary = input.rows
    .map((row) =>
      translate("settings:usageWindowRemaining", {
        window: rateLimitWindowDisplayLabel(row.label, translate),
        amount: row.remainingLabel,
      }),
    )
    .join(", ");

  return {
    rows: input.rows,
    statusLabel,
    ariaLabel: translate("settings:usageProviderSummary", {
      provider: input.providerName,
      summary: rowSummary || statusLabel,
    }),
  };
}

/** The account facts the Usage section needs, for this computer's own accounts and a peer's. */
export interface EnvironmentUsageInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderKind;
  readonly displayName: string;
  readonly isDefault: boolean;
  /** The account carries a name the user chose, so it is never hidden as an unused default. */
  readonly hasCustomName: boolean;
}

export interface EnvironmentUsageAccount {
  readonly instance: EnvironmentUsageInstance;
  readonly snapshot: ServerProviderUsageSnapshot | undefined;
  readonly accountRateLimitStatus: RateLimitStatus | null;
  readonly label: string;
}

/**
 * The accounts of `provider` the Usage section lists: each with its usage snapshot and, for the
 * thread's own account, the thread's live rate-limit warning. Unused default accounts stay out
 * of the way; extra accounts stay visible so an expired login or a failed check is clear.
 */
export function resolveEnvironmentUsageAccounts(
  input: {
    readonly provider: ProviderKind;
    readonly instances: ReadonlyArray<EnvironmentUsageInstance>;
    readonly snapshots: ReadonlyArray<ServerProviderUsageSnapshot> | undefined;
    readonly activeInstanceId?: string | undefined;
    readonly rateLimitStatus: RateLimitStatus | null;
  },
  translate: typeof t = t,
): EnvironmentUsageAccount[] {
  const { provider, instances } = input;
  return instances.flatMap((instance) => {
    const snapshot = input.snapshots?.find(
      (entry) =>
        entry.provider === provider && (entry.instanceId ?? entry.provider) === instance.instanceId,
    );
    const accountRateLimitStatus =
      instance.instanceId === (input.activeInstanceId ?? provider) ? input.rateLimitStatus : null;
    if (!snapshot && !accountRateLimitStatus) return [];
    const hasUsage =
      (snapshot?.limits.length ?? 0) > 0 ||
      (snapshot?.usageLines.length ?? 0) > 0 ||
      (snapshot?.resetCredits?.availableCount ?? 0) > 0;
    if (
      instance.isDefault &&
      instances.length === 1 &&
      !instance.hasCustomName &&
      !hasUsage &&
      !accountRateLimitStatus &&
      (snapshot?.status === "needs-auth" || (snapshot?.status ?? "ok") === "ok")
    )
      return [];
    const providerName = providerUsageDisplayName(provider);
    const showAccountName =
      !instance.isDefault || instances.length > 1 || instance.displayName !== providerName;
    const accountName =
      instance.isDefault && instance.displayName === providerName
        ? "Default"
        : instance.displayName;
    return [
      {
        instance,
        snapshot,
        accountRateLimitStatus,
        label: showAccountName
          ? translate("common:symbol9", { value0: providerName, value1: accountName })
          : providerName,
      },
    ];
  });
}
