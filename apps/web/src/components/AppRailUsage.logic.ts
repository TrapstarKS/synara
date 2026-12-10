// FILE: AppRailUsage.logic.ts
// Purpose: Pure selection rules for the provider usage rings at the bottom of the app rail.

import { t } from "~/i18n";
import type { ProviderInstanceId, ProviderKind } from "@synara/contracts";
import type { ResolvedProviderInstance } from "@synara/shared/providerInstances";
import { PROVIDER_USAGE_PROVIDERS, providerUsageDisplayName } from "@synara/shared/providerUsage";

import type { RailUsageWindow } from "~/appSettings";
import { providerAccountQualifiedLabel } from "~/lib/providerInstancePresentation";
import type { ProviderUsageDisplayRow } from "~/lib/providerUsageDisplay";

/** Claude accounts share one choice; other accounts each use one rail selection. */
export const MAX_RAIL_USAGE_SELECTIONS = 2;

export interface RailUsageAccount {
  readonly instance: ResolvedProviderInstance;
  readonly label: string;
  readonly dotted: boolean;
}

export function getRailUsageChoices(
  available: ReadonlyArray<RailUsageAccount>,
): ReadonlyArray<{ id: ProviderInstanceId; account: RailUsageAccount }> {
  const seen = new Set<ProviderInstanceId>();
  return available.flatMap((account) => {
    const id =
      account.instance.driver === "claudeAgent" ? "claudeAgent" : account.instance.instanceId;
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, account }];
  });
}

/** Enabled usage-capable accounts, named consistently in Settings and the rail. */
export function getRailUsageAccounts(
  instances: ReadonlyArray<ResolvedProviderInstance>,
  disabledProviders: ReadonlyArray<ProviderKind> = [],
  translate: typeof t = t,
): ReadonlyArray<RailUsageAccount> {
  const disabledProviderSet = new Set(disabledProviders);
  return PROVIDER_USAGE_PROVIDERS.flatMap((provider) => {
    const accounts = instances.filter(
      (instance) =>
        instance.enabled &&
        instance.driver === provider &&
        !disabledProviderSet.has(instance.driver),
    );
    const providerName = providerUsageDisplayName(provider);
    return accounts.map((instance) => {
      const showAccountName =
        !instance.isDefault || accounts.length > 1 || Boolean(instance.raw.displayName?.trim());
      const accountName =
        instance.isDefault && !instance.raw.displayName?.trim()
          ? translate("settings:defaultProviderAccount")
          : instance.displayName;
      return {
        instance,
        dotted: accounts.length > 1 && !instance.isDefault,
        label: showAccountName
          ? providerAccountQualifiedLabel(providerName, accountName)
          : providerName,
      };
    });
  });
}

/** Cap selected choices, then expand the Claude choice into all of its enabled accounts. */
export function resolveRailUsageAccounts(
  selected: ReadonlyArray<ProviderInstanceId>,
  available: ReadonlyArray<RailUsageAccount>,
): ReadonlyArray<RailUsageAccount> {
  const byId = new Map(available.map((account) => [account.instance.instanceId, account]));
  const choices = new Map(getRailUsageChoices(available).map((choice) => [choice.id, choice]));
  const selectedChoices = selected.map((instanceId) =>
    byId.get(instanceId)?.instance.driver === "claudeAgent" ? "claudeAgent" : instanceId,
  );
  return [...new Set(selectedChoices)]
    .filter((id) => choices.has(id))
    .slice(0, MAX_RAIL_USAGE_SELECTIONS)
    .flatMap((instanceId) => {
      if (instanceId === "claudeAgent") {
        return available.filter((account) => account.instance.driver === "claudeAgent");
      }
      const account = byId.get(instanceId);
      return account ? [account] : [];
    });
}

/** Next selection after a Settings toggle; an account past the cap is ignored. */
export function toggleRailUsageAccount(
  selected: ReadonlyArray<ProviderInstanceId>,
  instanceId: ProviderInstanceId,
  enabled: boolean,
  available: ReadonlyArray<RailUsageAccount>,
): ReadonlyArray<ProviderInstanceId> {
  const current = [...new Set(selected)];
  const claudeIds = new Set([
    "claudeAgent",
    ...available
      .filter((account) => account.instance.driver === "claudeAgent")
      .map((account) => account.instance.instanceId),
  ]);
  const choiceId = claudeIds.has(instanceId) ? "claudeAgent" : instanceId;
  const hasChoice = current.some((id) =>
    choiceId === "claudeAgent" ? claudeIds.has(id) : id === choiceId,
  );
  if (!enabled) {
    return current.filter((id) =>
      choiceId === "claudeAgent" ? !claudeIds.has(id) : id !== choiceId,
    );
  }
  if (
    hasChoice ||
    getRailUsageChoices(resolveRailUsageAccounts(current, available)).length >=
      MAX_RAIL_USAGE_SELECTIONS
  ) {
    return current;
  }
  return [...current, choiceId];
}

/**
 * The rows a rail ring draws, outermost first. Named model/pool sublimits can share the
 * account windows' durations, so the account rows are picked by label. A provider that does
 * not report the chosen window shows its other account window, and one with neither keeps
 * its most constrained row, so a chosen provider never loses its ring.
 */
export function selectRailUsageRows(
  rows: ReadonlyArray<ProviderUsageDisplayRow>,
  primaryRow: ProviderUsageDisplayRow | null,
  window: RailUsageWindow,
): ReadonlyArray<ProviderUsageDisplayRow> {
  const weekly = rows.find((row) => row.label === "Weekly");
  const fiveHour = rows.find((row) => row.label === "5h");
  const preferred =
    window === "both"
      ? [weekly, fiveHour]
      : window === "weekly"
        ? [weekly ?? fiveHour]
        : [fiveHour ?? weekly];
  const selected = preferred.filter((row) => row !== undefined);
  if (selected.length > 0) {
    return selected;
  }
  return primaryRow ? [primaryRow] : [];
}

export type RailUsageRingTone = "healthy" | "fair" | "low" | "critical";

/** Remaining quota → ring colour step; the last two match the usage bars' warning/danger. */
export function railUsageRingTone(remainingPercent: number): RailUsageRingTone {
  if (remainingPercent <= 10) return "critical";
  if (remainingPercent <= 25) return "low";
  if (remainingPercent <= 50) return "fair";
  return "healthy";
}

/**
 * Earliest reset still ahead of `nowMs` among the ring rows, or null. A reset already past
 * yields nothing, so a stale snapshot that keeps an expired `resetsAt` never reschedules.
 */
export function nextRailUsageResetMs(
  rows: ReadonlyArray<Pick<ProviderUsageDisplayRow, "resetsAt">>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const { resetsAt } of rows) {
    const resetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
    if (resetMs > nowMs && (next === null || resetMs < next)) next = resetMs;
  }
  return next;
}
