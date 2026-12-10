import { rateLimitWindowDisplayLabel } from "~/lib/rateLimits";
// FILE: ProviderUsageLimitRows.tsx
// Purpose: Shared provider usage limit-row renderer for Settings and compact
// popovers. Keeps labels, progress tracks, pace details, and tones consistent.

import {
  providerUsagePaceDetails,
  providerUsageProgressTrackProps,
  type ProviderUsageDisplayRow,
} from "~/lib/providerUsageDisplay";
import { StatusDot } from "~/components/ui/status-chip";
import { usageReserveKeyForRow, useUsageReserveMemory } from "~/lib/usageReserveMemory";

import { UsageProgressTrack } from "./UsageProgressTrack";
import { useTranslation } from "~/i18n";

export type ProviderUsageLimitRowsSurface = "settings" | "popover";

/** Deficit plus the window's peak reserve (D-130 = B), or the current reserve alone. */
function usePaceValueParts(row: ProviderUsageDisplayRow, instanceId: string | undefined) {
  const { t } = useTranslation();
  const paceDetails = providerUsagePaceDetails(row);
  const peakReserve = useUsageReserveMemory(
    usageReserveKeyForRow(instanceId, row),
    paceDetails?.deltaPercent ?? null,
  );
  if (!paceDetails) return null;
  const parts: string[] = [];
  if (paceDetails.deficitText) {
    parts.push(paceDetails.deficitText);
    const peak = peakReserve === null ? 0 : Math.round(peakReserve * 10) / 10;
    if (peak > 0) parts.push(t("settings:usagePeakReserve", { percent: peak }));
  } else if (paceDetails.reserveText) {
    parts.push(paceDetails.reserveText);
  }
  return { parts, etaText: paceDetails.etaText };
}

function ProviderUsagePaceLine({
  row,
  surface,
  instanceId,
}: {
  row: ProviderUsageDisplayRow;
  surface: ProviderUsageLimitRowsSurface;
  instanceId: string | undefined;
}) {
  const pace = usePaceValueParts(row, instanceId);
  if (!pace) return null;

  // The value wraps between its parts instead of truncating; on the narrow popover
  // the ETA is the column that gives way.
  const value = (
    <div className="flex min-w-0 flex-wrap gap-x-1 tabular-nums" data-usage-pace-value>
      {pace.parts.map((part, index) => (
        <span key={part} className="whitespace-nowrap">
          {index > 0 ? "· " : null}
          {part}
        </span>
      ))}
    </div>
  );

  if (surface === "popover") {
    return (
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 text-muted-foreground">
        {value}
        {pace.etaText ? (
          <div className="min-w-0 truncate text-right tabular-nums text-[var(--color-text-foreground-tertiary)]">
            {pace.etaText}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex items-baseline justify-between gap-x-3 text-ui-sm tabular-nums text-muted-foreground">
      {value}
      {pace.etaText ? <span className="shrink-0">{pace.etaText}</span> : null}
    </div>
  );
}

function ProviderUsageTrack({
  row,
  surface,
}: {
  row: ProviderUsageDisplayRow;
  surface: ProviderUsageLimitRowsSurface;
}) {
  const trackProps = providerUsageProgressTrackProps(row);

  return (
    <UsageProgressTrack
      {...trackProps}
      className={surface === "popover" ? "h-1.5 bg-muted/80" : undefined}
      markerGapClassName={surface === "popover" ? "bg-popover" : undefined}
    />
  );
}

function SettingsUsageLimitRow({
  row,
  instanceId,
}: {
  row: ProviderUsageDisplayRow;
  instanceId: string | undefined;
}) {
  const { t } = useTranslation();

  const trackProps = providerUsageProgressTrackProps(row);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5">
        <span className="text-ui leading-snug font-medium text-foreground">
          {rateLimitWindowDisplayLabel(row.label, t)}
        </span>
        <StatusDot
          className={trackProps.markerClassName}
          title={row.pace ? t("common:usagePace", { value0: row.pace.status }) : undefined}
          aria-hidden
        />
      </div>
      <ProviderUsageTrack row={row} surface="settings" />
      <div className="flex items-center justify-between text-ui-sm tabular-nums text-muted-foreground">
        <span>{row.leftText}</span>
        {row.resetText ? <span>{row.resetText}</span> : null}
      </div>
      <ProviderUsagePaceLine row={row} surface="settings" instanceId={instanceId} />
    </div>
  );
}

function PopoverUsageLimitRow({
  row,
  instanceId,
}: {
  row: ProviderUsageDisplayRow;
  instanceId: string | undefined;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1 text-chat-meta leading-tight">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-baseline gap-x-3">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 text-ui-sm font-medium text-foreground">
            {rateLimitWindowDisplayLabel(row.label, t)}
          </span>
          <span className="min-w-0 truncate tabular-nums text-foreground">{row.leftText}</span>
        </div>
        <div className="min-w-0 text-right text-muted-foreground">
          {row.resetText ? <div className="truncate tabular-nums">{row.resetText}</div> : null}
        </div>
      </div>
      <ProviderUsageTrack row={row} surface="popover" />
      <ProviderUsagePaceLine row={row} surface="popover" instanceId={instanceId} />
    </div>
  );
}

export function ProviderUsageLimitRows({
  rows,
  surface,
  instanceId,
}: {
  rows: ReadonlyArray<ProviderUsageDisplayRow>;
  surface: ProviderUsageLimitRowsSurface;
  /** Account the rows belong to; scopes the remembered peak reserve per window. */
  instanceId?: string | undefined;
}) {
  if (rows.length === 0) return null;

  return (
    <div className={surface === "settings" ? "space-y-3" : "space-y-1.5"}>
      {rows.map((row) =>
        surface === "settings" ? (
          <SettingsUsageLimitRow key={row.id} row={row} instanceId={instanceId} />
        ) : (
          <PopoverUsageLimitRow key={row.id} row={row} instanceId={instanceId} />
        ),
      )}
    </div>
  );
}
