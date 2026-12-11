// FILE: UpdateFleetProgress.tsx
// Purpose: Progress capsule for a running fleet update (UPD-29): "X of N", the slowest machine
//          past 3 min with its elapsed time, "N failed" with Retry, and this app's 5 s restart
//          countdown with "Later".
// Layer: Presentation only. State comes from `selectFleetProgress`; the caller owns the run.

import type { FleetProgress } from "~/lib/updateFleet/progress";
import { fleetElapsedMinutes } from "~/lib/updateFleet/progress";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";

import { Button } from "./ui/button";
import { StatusChip } from "./ui/status-chip";

export function UpdateFleetProgress({
  progress,
  machineLabel,
  onRetry,
  onLater,
  onInstallNow,
  className,
}: {
  progress: FleetProgress;
  /** Display name for a machine id (the plan row's label). */
  machineLabel: (machineId: string) => string;
  /** Rebuilds the run for the failed machines (UPD-25). */
  onRetry?: () => void;
  /** Stops this app's countdown; the download stays. */
  onLater?: () => void;
  /** Stops waiting for running threads: restart now and resume them. */
  onInstallNow?: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const failedCount = progress.failed.length;
  const slowest = progress.slow[0] ?? null;
  const running = !progress.settled;
  const waiting = progress.countdown ? null : progress.waitingForThreads;
  const action =
    progress.countdown && onLater
      ? { label: t("workspace:updateFleet_later"), onClick: onLater }
      : waiting && onInstallNow
        ? { label: t("workspace:updateFleet_updateNow"), onClick: onInstallNow }
        : failedCount > 0 && progress.settled && onRetry
          ? { label: t("common:common_retry"), onClick: onRetry }
          : null;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={t("workspace:updateFleet_progressLabel")}
      className={cn(
        "inline-flex max-w-full items-center gap-2 rounded-full border border-[color:var(--color-border)] bg-[var(--color-background-elevated-primary-opaque)] py-1 pl-3 text-ui-sm",
        action ? "pr-1" : "pr-3",
        className,
      )}
    >
      {progress.countdown ? (
        <span className="tabular-nums">
          {t("workspace:updateFleet_progressCountdown", {
            count: progress.countdown.remainingSeconds,
          })}
        </span>
      ) : (
        <StatusChip dotClassName={running ? "bg-[var(--info)]" : "bg-current"} pulse={running}>
          <span className="tabular-nums">
            {t(
              running
                ? "workspace:updateFleet_progressCount"
                : "workspace:updateFleet_progressFinished",
              { finished: progress.finished, total: progress.total },
            )}
          </span>
        </StatusChip>
      )}
      {waiting ? (
        <span className="min-w-0 truncate text-ui-xs text-muted-foreground">
          {waiting.count === null
            ? t("workspace:updateFleet_progressWaitingUnknown")
            : t("workspace:updateFleet_progressWaiting", { count: waiting.count })}
        </span>
      ) : null}
      {slowest && !progress.countdown && !waiting ? (
        <span className="min-w-0 truncate text-ui-xs text-muted-foreground">
          {t("workspace:updateFleet_progressSlow", {
            machine: machineLabel(slowest.machineId),
            minutes: fleetElapsedMinutes(slowest.elapsedMs),
          })}
        </span>
      ) : null}
      {failedCount > 0 ? (
        <span className="shrink-0 text-ui-xs text-destructive">
          {t("workspace:updateFleet_progressFailed", { count: failedCount })}
        </span>
      ) : null}
      {action ? (
        <Button size="xs" variant="outline" shape="capsule" onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}
