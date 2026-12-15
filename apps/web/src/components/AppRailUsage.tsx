import { rateLimitWindowDisplayLabel } from "~/lib/rateLimits";
// FILE: AppRailUsage.tsx
// Purpose: Provider usage rings at the bottom of the app rail, above Help: the provider glyph inside a
//          remaining-quota ring, a hover card with every limit, click refreshes usage.
// Layer: App shell component
// Depends on: the shared provider-usage menu model and panel content, so the rail reads the
//             same numbers as the chat header chip, the Environment panel, and Settings.

import { DEFAULT_SERVER_SETTINGS_VIEW, type ServerProviderUsageSnapshot } from "@synara/contracts";
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useAppSettings, type RailUsageWindow } from "~/appSettings";
import {
  serverRailUsageQueryOptions,
  serverQueryKeys,
  serverSettingsQueryOptions,
} from "~/lib/serverReactQuery";
import { recordUsageReserve, usageReserveKeyForRow } from "~/lib/usageReserveMemory";
import { cn } from "~/lib/utils";

import { appRailButtonClassName } from "./AppRail";
import {
  railUsageRingTone,
  getRailUsageAccounts,
  hasGroupedRailUsage,
  savedRailUsageChoices,
  nextRailUsageResetMs,
  resolveRailUsageAccounts,
  selectRailUsageRows,
  type RailUsageAccount,
  type RailUsageRingTone,
} from "./AppRailUsage.logic";
import { resolveEnvironmentProviderUsageSummary } from "./chat/environment/EnvironmentUsageSection.logic";
import { ProviderAccountDot } from "./ProviderAccountMark";
import { ProviderIcon } from "./ProviderIcon";
import { useProviderUsageMenuModel } from "./ProviderUsageMenuControl";
import { ProviderUsagePanelContent } from "./ProviderUsagePanelContent";
import {
  SIDEBAR_HOVER_CARD_POPUP_PROPS,
  SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME,
  SIDEBAR_HOVER_CARD_TRIGGER_PROPS,
} from "./sidebarHoverCardStyles";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "./ui/preview-card";
import { StatusChip } from "./ui/status-chip";
import { useTranslation } from "~/i18n";

// Every ring uses the same scale, so its colour alone says how much is left.
const RING_TONE_CLASS_NAME: Record<RailUsageRingTone, { stroke: string; dot: string }> = {
  healthy: { stroke: "stroke-emerald-500", dot: "bg-emerald-500" },
  fair: { stroke: "stroke-yellow-500", dot: "bg-yellow-500" },
  low: { stroke: "stroke-orange-500", dot: "bg-orange-500" },
  critical: { stroke: "stroke-red-500", dot: "bg-red-500" },
};

// Geometry in px inside the rail's 36px button. Two tracks take a larger box, thinner
// strokes and a smaller glyph, so the tracks keep a 2.25px gap and the glyph clears the
// inner one.
const SINGLE_RING = { size: 28, stroke: 2.5, svgClassName: "size-7", iconClassName: "size-3.5" };
const DOUBLE_RING = { size: 34, stroke: 2.25, svgClassName: "size-8.5", iconClassName: "size-3" };
const RING_SPACING = 4.5;
// Refetch a little after a window resets so the server has the new window.
const RESET_REFETCH_DELAY_MS = 5_000;
// setTimeout overflows past ~24.8 days; longer windows wait for the regular refetch.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function AppRailUsageRing({
  account,
  window,
  index,
  deferUsage,
}: {
  account: RailUsageAccount;
  window: RailUsageWindow;
  index: number;
  deferUsage: boolean;
}) {
  const { t } = useTranslation();
  const { instance, label } = account;
  const { driver: provider, instanceId } = instance;
  const queryClient = useQueryClient();
  const [cardOpen, setCardOpen] = useState(false);
  const input = { provider, instanceId, index, enabled: !deferUsage };
  const scope = provider === "antigravity" ? "antigravity" : "other";
  const cached = queryClient.getQueryState<readonly ServerProviderUsageSnapshot[]>(
    serverQueryKeys.scopedProviderUsage(scope),
  );
  const usage = useQuery({
    ...serverRailUsageQueryOptions(input),
    initialData: () =>
      cached?.data?.find(
        (entry) =>
          entry.provider === provider && (entry.instanceId ?? entry.provider) === instanceId,
      ),
    initialDataUpdatedAt: cached?.dataUpdatedAt ?? 0,
  });
  const refresh = useMutation({
    mutationFn: () =>
      queryClient.fetchQuery(serverRailUsageQueryOptions({ ...input, forceRefresh: true })),
  });
  const refreshing = refresh.isPending;
  const snapshot = usage.data ?? undefined;
  // Archive totals are only available for default accounts and only needed in the hover card.
  const details = useQuery(
    serverRailUsageQueryOptions({
      ...input,
      details: true,
      enabled:
        !deferUsage &&
        cardOpen &&
        instance.isDefault &&
        hasGroupedRailUsage(provider) &&
        snapshot !== undefined &&
        (snapshot.status ?? "ok") === "ok",
    }),
  );
  const model = useProviderUsageMenuModel(provider, {
    instanceId: instance.instanceId,
    providerSnapshot:
      snapshot &&
      details.data?.updatedAt === snapshot.updatedAt &&
      details.data.usageLines.length > snapshot.usageLines.length
        ? { ...snapshot, usageLines: details.data.usageLines }
        : (snapshot ?? null),
  });
  const ringRows = selectRailUsageRows(model.rows, model.primaryRow, window);
  const resetsKey = ringRows.map((row) => row.resetsAt ?? "").join("|");

  // When a ring window resets, ask for a fresh snapshot instead of showing expired numbers until
  // the next poll. Only future resets schedule, so a snapshot that still carries the expired
  // resetsAt (server last-good after a 429) gets one attempt and no loop.
  useEffect(() => {
    const resetMs = nextRailUsageResetMs(
      resetsKey.split("|").map((resetsAt) => ({ resetsAt })),
      Date.now(),
    );
    if (resetMs === null) return;
    const delay = resetMs - Date.now() + RESET_REFETCH_DELAY_MS;
    if (delay > MAX_TIMER_DELAY_MS) return;
    const timer = setTimeout(() => {
      void queryClient.invalidateQueries(
        { queryKey: serverQueryKeys.railUsage(provider, instanceId) },
        { cancelRefetch: false },
      );
    }, delay);
    return () => clearTimeout(timer);
  }, [queryClient, resetsKey, provider, instanceId]);

  // The ring stays mounted, so it keeps each window's peak reserve current even while
  // no usage card is open; the cards then read it back when the window is in deficit.
  const reserveSamples = model.rows
    .map((row) => {
      const key = usageReserveKeyForRow(instance.instanceId, row);
      return key && row.pace ? `${key}\t${row.pace.deltaPercent}` : null;
    })
    .filter((sample) => sample !== null)
    .join("\n");
  useEffect(() => {
    for (const sample of reserveSamples ? reserveSamples.split("\n") : []) {
      const [key = "", delta = ""] = sample.split("\t");
      recordUsageReserve(key, Number(delta));
    }
  }, [reserveSamples]);

  // Every selected Codex and Claude account stays visible while its usage is missing or unavailable.
  // Empty tracks carry the existing status details without inventing remaining quota.
  const unavailable = snapshot?.status === "error";
  if (
    !hasGroupedRailUsage(provider) &&
    !unavailable &&
    model.rows.length === 0 &&
    model.usageLines.length === 0
  ) {
    return null;
  }

  const summary = resolveEnvironmentProviderUsageSummary(
    {
      providerName: label,
      rows: model.rows,
      snapshot,
      hasUsageLines: model.usageLines.length > 0,
    },
    t,
  );
  const rings = ringRows.map((row) => ({
    row,
    tone: RING_TONE_CLASS_NAME[railUsageRingTone(row.remainingPercent)],
  }));
  const ring = rings.length > 1 ? DOUBLE_RING : SINGLE_RING;
  const outerRadius = (ring.size - ring.stroke) / 2;

  return (
    <PreviewCard onOpenChange={setCardOpen}>
      <PreviewCardTrigger
        {...SIDEBAR_HOVER_CARD_TRIGGER_PROPS}
        render={
          <button
            type="button"
            aria-label={`${summary.ariaLabel}. ${refreshing ? "Refreshing usage" : "Refresh usage"}`}
            aria-busy={refreshing}
            className={cn(
              appRailButtonClassName(false),
              "relative flex shrink-0 items-center justify-center",
            )}
            onClick={refreshing ? undefined : () => refresh.mutate()}
          />
        }
      >
        <svg
          viewBox={`0 0 ${ring.size} ${ring.size}`}
          className={cn(
            "-rotate-90",
            ring.svgClassName,
            refreshing && "animate-pulse motion-reduce:animate-none",
          )}
          fill="none"
          aria-hidden
        >
          {rings.length === 0 ? (
            <circle
              cx={ring.size / 2}
              cy={ring.size / 2}
              r={outerRadius}
              strokeWidth={ring.stroke}
              className="stroke-current opacity-15"
            />
          ) : null}
          {rings.map(({ row, tone }, index) => (
            <g key={row.id}>
              <circle
                cx={ring.size / 2}
                cy={ring.size / 2}
                r={outerRadius - index * RING_SPACING}
                strokeWidth={ring.stroke}
                className="stroke-current opacity-15"
              />
              {row.remainingPercent > 0 ? (
                <circle
                  cx={ring.size / 2}
                  cy={ring.size / 2}
                  r={outerRadius - index * RING_SPACING}
                  strokeWidth={ring.stroke}
                  strokeLinecap="round"
                  pathLength={100}
                  strokeDasharray={`${row.remainingPercent} 100`}
                  className={cn(
                    "transition-[stroke-dasharray] duration-500 motion-reduce:transition-none",
                    tone.stroke,
                  )}
                />
              ) : null}
            </g>
          ))}
        </svg>
        <span className={cn("absolute flex", ring.iconClassName)}>
          <ProviderIcon
            provider={provider}
            className={cn("size-full", unavailable && "opacity-50")}
          />
          <ProviderAccountDot
            accentColor={instance.raw.accentColor}
            always={account.dotted}
            className="absolute -top-0.5 -right-1 size-1.5 ring-0"
          />
        </span>
      </PreviewCardTrigger>
      <PreviewCardPopup
        {...SIDEBAR_HOVER_CARD_POPUP_PROPS}
        // The rings sit at the rail's foot, so the card grows upward from them.
        align="end"
        sideOffset={6}
        className={SIDEBAR_HOVER_CARD_SURFACE_CLASS_NAME}
      >
        <div className="space-y-2 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-ui font-medium text-foreground">{label}</span>
            {snapshot?.planName ? (
              <span className="shrink-0 text-ui-sm text-muted-foreground">{snapshot.planName}</span>
            ) : null}
          </div>
          {rings.length > 1 ? (
            <div className="flex items-center gap-3 text-muted-foreground">
              {rings.map(({ row, tone }, index) => (
                <StatusChip key={row.id} dotClassName={tone.dot}>
                  {rateLimitWindowDisplayLabel(row.label, t)} ·{" "}
                  {index === 0 ? t("common:outer") : t("common:inner")}
                </StatusChip>
              ))}
            </div>
          ) : null}
          <ProviderUsagePanelContent
            provider={provider}
            instanceId={instance.instanceId}
            rateLimits={model.rateLimits}
            usageLines={model.usageLines}
            notice={model.notice}
            emptyMessage={model.emptyMessage}
            isLoading={model.isLoading}
            resetCredits={model.resetCredits}
            resetCreditsSurface="popover"
            showTitle={false}
          />
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}

/** Sits above Help: a ring per selected account, with the windows chosen in Settings → Usage. */
export function AppRailUsage({ deferUsage = false }: { deferUsage?: boolean } = {}) {
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const settingsQuery = useQuery(serverSettingsQueryOptions());
  const instances = deriveProviderInstances(settingsQuery.data ?? DEFAULT_SERVER_SETTINGS_VIEW);
  const accounts = resolveRailUsageAccounts(
    savedRailUsageChoices(
      settings.railUsageInstanceIds ?? settings.railUsageProviders,
      new Map(instances.map((instance) => [instance.instanceId, instance])),
    ),
    getRailUsageAccounts(instances, settings.disabledProviders, t),
  );
  return (
    <>
      {accounts.map((account, index) => (
        <AppRailUsageRing
          key={account.instance.instanceId}
          account={account}
          window={settings.railUsageWindow}
          index={index}
          deferUsage={deferUsage}
        />
      ))}
    </>
  );
}
