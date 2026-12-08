// FILE: usagePace.ts
// Purpose: Derive OpenUsage-style quota pace indicators from percent-used windows.
// Used by Settings usage meters to show reserve/deficit and projected run-out timing.

import { t } from "~/i18n";
export type UsagePaceStatus = "ahead" | "on-track" | "behind";

export interface UsagePaceSummary {
  status: UsagePaceStatus;
  expectedRemainingPercent: number;
  /** Used minus expected percent: positive is a deficit, negative a reserve. */
  deltaPercent: number;
  reserveText: string | null;
  deficitText: string | null;
  /** The deficit or reserve text, whichever applies; kept for existing callers. */
  amountText: string | null;
  etaText: string | null;
}

const MIN_PROJECTION_ELAPSED_FRACTION = 0.05;

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function compactDuration(deltaMs: number, translate: typeof t): string | null {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
    return null;
  }
  const totalMinutes = Math.floor(deltaMs / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return translate("settings:usageDurationDaysHours", { days, hours });
  }
  if (hours > 0) {
    return translate("settings:usageDurationHoursMinutes", { hours, minutes });
  }
  if (minutes > 0) {
    return translate("settings:usageDurationMinutes", { minutes });
  }
  return translate("settings:usageDurationUnderMinute");
}

function paceStatus(usedPercent: number, projectedUsedPercent: number): UsagePaceStatus {
  if (usedPercent >= 100) {
    return "behind";
  }
  if (usedPercent === 0 || projectedUsedPercent <= 80) {
    return "ahead";
  }
  if (projectedUsedPercent <= 100) {
    return "on-track";
  }
  return "behind";
}

function roundedPaceAmount(deltaPercent: number): number {
  return Math.round(Math.abs(deltaPercent) * 10) / 10;
}

export function deriveUsagePace(
  input: {
    nowMs?: number | undefined;
    remainingPercent: number;
    resetsAt?: string | undefined;
    windowDurationMins?: number | undefined;
  },
  translate: typeof t = t,
): UsagePaceSummary | null {
  if (!input.resetsAt || input.windowDurationMins === undefined) {
    return null;
  }
  const resetMs = Date.parse(input.resetsAt);
  const durationMs = input.windowDurationMins * 60_000;
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(resetMs) || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }

  const periodStartMs = resetMs - durationMs;
  const elapsedMs = nowMs - periodStartMs;
  if (elapsedMs <= 0 || nowMs >= resetMs) {
    return null;
  }

  const usedPercent = clampPercent(100 - input.remainingPercent);
  const rawElapsedFraction = elapsedMs / durationMs;
  // The floor only damps the run-out projection; the expected pace uses the real
  // elapsed time, or a fresh window would claim the floor as reserve.
  const elapsedFraction = Math.max(rawElapsedFraction, MIN_PROJECTION_ELAPSED_FRACTION);

  const expectedUsedPercent = clampPercent(rawElapsedFraction * 100);
  const expectedRemainingPercent = clampPercent(100 - expectedUsedPercent);
  const projectedUsedPercent = usedPercent === 0 ? 0 : usedPercent / elapsedFraction;
  const status = paceStatus(usedPercent, projectedUsedPercent);
  const deltaPercent = usedPercent - expectedUsedPercent;
  const amountPercent = roundedPaceAmount(deltaPercent);
  const deficitText =
    deltaPercent > 0 && amountPercent > 0
      ? translate("settings:usageDeficit", { percent: amountPercent })
      : null;
  const reserveText =
    deltaPercent < 0 && amountPercent > 0
      ? translate("settings:usageReserve", { percent: amountPercent })
      : null;

  let etaText = status === "behind" ? null : translate("settings:usageLastsUntilReset");
  if (status === "behind") {
    const ratePercentPerMs = projectedUsedPercent / durationMs;
    const etaMs = ratePercentPerMs > 0 ? (100 - usedPercent) / ratePercentPerMs : 0;
    const remainingMs = resetMs - nowMs;
    const durationText =
      etaMs > 0 && etaMs < remainingMs ? compactDuration(etaMs, translate) : null;
    etaText =
      usedPercent >= 100
        ? translate("settings:usageLimitReached")
        : durationText
          ? translate("settings:usageRunsOut", { duration: durationText })
          : null;
  }

  return {
    status,
    expectedRemainingPercent,
    deltaPercent,
    reserveText,
    deficitText,
    amountText: deficitText ?? reserveText,
    etaText,
  };
}
