// FILE: EnvironmentUsageSection.tsx
// Purpose: "Usage" section of the Environment panel — a compact menu per account of the active provider.

import {
  DEFAULT_SERVER_SETTINGS_VIEW,
  type ProviderKind,
  type ServerProviderUsageSnapshot,
} from "@synara/contracts";
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { providerUsageDisplayName } from "@synara/shared/providerUsage";
import { useQuery } from "@tanstack/react-query";

import {
  ProviderUsageMenuPopup,
  useProviderUsageMenuModel,
} from "~/components/ProviderUsageMenuControl";
import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { usePeerProviderUsage } from "~/lib/peers/peerProviderUsage";
import { formatRateLimitMessage, type RateLimitStatus } from "~/lib/rateLimitStatus";
import { ProviderIcon } from "~/components/ProviderIcon";
import { MenuTrigger } from "~/components/ui/menu";
import {
  serverAllProviderUsageQueryOptions,
  serverSettingsQueryOptions,
} from "~/lib/serverReactQuery";

import {
  resolveEnvironmentProviderUsageSummary,
  resolveEnvironmentUsageAccounts,
  type EnvironmentUsageAccount,
  type EnvironmentUsageInstance,
} from "./EnvironmentUsageSection.logic";
import {
  ENVIRONMENT_ROW_CLASS_NAME,
  ENVIRONMENT_ROW_ICON_CLASS_NAME,
  EnvironmentLabeledSection,
  EnvironmentRowBody,
  EnvironmentRowChevron,
} from "./EnvironmentRow";
import { useTranslation } from "~/i18n";

function EnvironmentUsageAccountRow({
  instance,
  snapshot,
  label,
  rateLimitStatus,
  remote = false,
}: {
  instance: EnvironmentUsageInstance;
  snapshot: ServerProviderUsageSnapshot | undefined;
  label: string;
  rateLimitStatus: RateLimitStatus | null;
  /** The account belongs to another computer: never fall back to this computer's usage reads. */
  remote?: boolean;
}) {
  const { t, formatLocale } = useTranslation();
  const provider = instance.driver;
  const model = useProviderUsageMenuModel(provider, {
    instanceId: instance.instanceId,
    // `null` is an authoritative "no data": without it the model would match this computer's
    // own account of the same name and show it as the other computer's.
    providerSnapshot: remote ? (snapshot ?? null) : snapshot,
  });
  const summary = resolveEnvironmentProviderUsageSummary(
    {
      providerName: label,
      rows: model.rows,
      snapshot,
      hasUsageLines: model.usageLines.length > 0,
    },
    t,
  );

  const warning = rateLimitStatus ? formatRateLimitMessage(rateLimitStatus, t, formatLocale) : null;

  return (
    <ProviderUsageMenuPopup provider={provider} model={model} align="start" showUsageLines={true}>
      <MenuTrigger
        render={
          <button
            type="button"
            className={ENVIRONMENT_ROW_CLASS_NAME}
            aria-label={
              warning
                ? t("settings:usageProviderSummary", { provider: label, summary: warning })
                : summary.ariaLabel
            }
          />
        }
      >
        <EnvironmentRowBody
          icon={
            <ProviderIcon
              provider={provider}
              tone="header"
              className={ENVIRONMENT_ROW_ICON_CLASS_NAME}
            />
          }
          label={
            warning ? (
              <span className="flex flex-col gap-0.5">
                <span>{label}</span>
                <span className="whitespace-normal text-ui-xs text-warning">{warning}</span>
              </span>
            ) : (
              label
            )
          }
          trailing={
            <span className="flex items-center gap-1.5">
              {summary.rows.length > 0 ? (
                <span className="flex flex-col items-end gap-0.5 text-ui-xs leading-none">
                  {summary.rows.map((row) => (
                    <span key={row.id} className="flex items-baseline gap-1.5">
                      <span className="text-muted-foreground">{row.label}</span>
                      <span className="min-w-7 text-right text-[var(--color-text-foreground)]">
                        {row.remainingLabel}
                      </span>
                    </span>
                  ))}
                </span>
              ) : warning ? null : (
                <span className="text-ui-xs text-muted-foreground">{summary.statusLabel}</span>
              )}
              <EnvironmentRowChevron />
            </span>
          }
        />
      </MenuTrigger>
    </ProviderUsageMenuPopup>
  );
}

function EnvironmentRemoteUsageWarning({
  provider,
  rateLimitStatus,
}: {
  provider: ProviderKind;
  rateLimitStatus: RateLimitStatus;
}) {
  const { t, formatLocale } = useTranslation();
  const providerName = providerUsageDisplayName(provider);
  return (
    <EnvironmentLabeledSection label={t("chat:general_usage")}>
      <div
        className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-ui text-[var(--color-text-foreground)]"
        data-testid="environment-remote-usage-row"
      >
        <EnvironmentRowBody
          icon={
            <ProviderIcon
              provider={provider}
              tone="header"
              className={ENVIRONMENT_ROW_ICON_CLASS_NAME}
            />
          }
          label={
            <span className="flex flex-col gap-0.5">
              <span>{providerName}</span>
              <span className="whitespace-normal text-ui-xs text-warning">
                {formatRateLimitMessage(rateLimitStatus, t, formatLocale)}
              </span>
            </span>
          }
        />
      </div>
    </EnvironmentLabeledSection>
  );
}

/**
 * A chat on another computer. Its provider accounts and limits belong to that computer, so
 * they are read from it (identity-free) and listed like local ones; this window's own accounts
 * are never listed as the thread's. Until the owner answers, or when it reports no account,
 * only the thread's own rate-limit warning (from its activities) shows.
 */
function EnvironmentRemoteUsageSection({
  provider,
  activeInstanceId,
  rateLimitStatus,
}: {
  provider: ProviderKind;
  activeInstanceId?: string | undefined;
  rateLimitStatus: RateLimitStatus | null;
}) {
  const { t } = useTranslation();
  const environmentApi = useEnvironmentApi();
  const { instances, snapshots } = usePeerProviderUsage(
    environmentApi.environmentId,
    provider,
    () => environmentApi.request,
  );
  const accounts = resolveEnvironmentUsageAccounts(
    { provider, instances, snapshots, activeInstanceId, rateLimitStatus },
    t,
  );
  if (accounts.length === 0) {
    return rateLimitStatus ? (
      <EnvironmentRemoteUsageWarning provider={provider} rateLimitStatus={rateLimitStatus} />
    ) : null;
  }
  return <EnvironmentUsageAccountList accounts={accounts} remote />;
}

function EnvironmentUsageAccountList({
  accounts,
  remote = false,
}: {
  accounts: ReadonlyArray<EnvironmentUsageAccount>;
  remote?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <EnvironmentLabeledSection label={t("chat:general_usage")}>
      {accounts.map(({ instance, snapshot, label, accountRateLimitStatus }) => (
        <EnvironmentUsageAccountRow
          key={instance.instanceId}
          instance={instance}
          snapshot={snapshot}
          label={label}
          rateLimitStatus={accountRateLimitStatus}
          remote={remote}
        />
      ))}
    </EnvironmentLabeledSection>
  );
}

export function EnvironmentUsageSection({
  remote = false,
  ...props
}: {
  provider: ProviderKind;
  activeInstanceId?: string | undefined;
  rateLimitStatus?: RateLimitStatus | null | undefined;
  /** The chat belongs to another paired computer; its accounts are read from that computer. */
  remote?: boolean | undefined;
}) {
  return remote ? (
    <EnvironmentRemoteUsageSection
      provider={props.provider}
      activeInstanceId={props.activeInstanceId}
      rateLimitStatus={props.rateLimitStatus ?? null}
    />
  ) : (
    <EnvironmentLocalUsageSection {...props} />
  );
}

function EnvironmentLocalUsageSection({
  provider,
  activeInstanceId,
  rateLimitStatus = null,
}: {
  provider: ProviderKind;
  activeInstanceId?: string | undefined;
  rateLimitStatus?: RateLimitStatus | null | undefined;
}) {
  const { t } = useTranslation();

  const usageQuery = useQuery(serverAllProviderUsageQueryOptions());
  const settingsQuery = useQuery(serverSettingsQueryOptions());
  const instances = deriveProviderInstances(settingsQuery.data ?? DEFAULT_SERVER_SETTINGS_VIEW)
    .filter((instance) => instance.enabled && instance.driver === provider)
    .map(
      (instance): EnvironmentUsageInstance => ({
        instanceId: instance.instanceId,
        driver: instance.driver,
        displayName: instance.displayName,
        isDefault: instance.isDefault,
        hasCustomName: Boolean(instance.raw.displayName),
      }),
    );
  const accounts = resolveEnvironmentUsageAccounts(
    { provider, instances, snapshots: usageQuery.data, activeInstanceId, rateLimitStatus },
    t,
  );

  if (accounts.length === 0) return null;

  return <EnvironmentUsageAccountList accounts={accounts} />;
}
