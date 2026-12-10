import {
  type ContextWindowSnapshot,
  deriveContextWindowMeterDisplay,
  formatContextWindowSelectionLabel,
  formatContextWindowTokens,
  inferContextWindowSelectionValue,
  formatCostUsd,
} from "~/lib/contextWindow";
import type { ClaudeCacheKeepWarmResult, ThreadId } from "@synara/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNowMs } from "~/hooks/useNowMs";
import { ensureNativeApi } from "~/nativeApi";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ClaudeCacheDetails } from "./ClaudeCacheDetails";
import { ClaudeCacheKeepWarmControls } from "./ClaudeCacheKeepWarmControls";
import { CodexCacheDetails } from "./CodexCacheDetails";
import { Button } from "../ui/button";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";

const CONTEXT_WINDOW_RING_TONE = {
  none: "text-primary dark:text-[var(--color-text-foreground)]",
  70: "text-warning",
  85: "text-destructive/80",
  95: "text-destructive",
} as const;

const CLAUDE_CACHE_KEEP_WARM_STATUS_REFRESH_MS = 30_000;

type ClaudeCacheKeepWarmTarget = { threadId: ThreadId; disabled?: boolean; canEnable?: boolean };

function useClaudeCacheKeepWarmControls(
  target: ClaudeCacheKeepWarmTarget | undefined,
  open: boolean,
  nowMs: number,
) {
  const threadId = target?.threadId;
  const [statusForThread, setStatusForThread] = useState<{
    threadId: ThreadId;
    status: ClaudeCacheKeepWarmResult;
  } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const readGeneration = useRef(0);
  const mutationGeneration = useRef(0);
  const mutationInFlight = useRef(false);
  const statusReadInFlight = useRef(false);
  const status =
    statusForThread && statusForThread.threadId === threadId ? statusForThread.status : null;
  const untilMs = status?.until ? Date.parse(status.until) : NaN;
  const isActive = Number.isFinite(untilMs) && untilMs > nowMs;

  const readStatus = useCallback(async () => {
    if (!threadId || mutationInFlight.current || statusReadInFlight.current) return;
    statusReadInFlight.current = true;
    const requestId = ++readGeneration.current;
    setIsLoading(true);
    setRequestFailed(false);
    try {
      const nextStatus = await Promise.resolve().then(() =>
        ensureNativeApi().provider.claudeCacheKeepWarm({ threadId }),
      );
      if (readGeneration.current === requestId && !mutationInFlight.current)
        setStatusForThread({ threadId, status: nextStatus });
    } catch {
      if (readGeneration.current === requestId && !mutationInFlight.current) setRequestFailed(true);
    } finally {
      if (readGeneration.current === requestId) {
        statusReadInFlight.current = false;
        if (!mutationInFlight.current) setIsLoading(false);
      }
    }
  }, [threadId]);

  useEffect(() => {
    readGeneration.current++;
    mutationGeneration.current++;
    mutationInFlight.current = false;
    statusReadInFlight.current = false;
    setIsLoading(false);
    setIsSubmitting(false);
    setRequestFailed(false);
  }, [threadId]);

  useEffect(() => {
    if (open && threadId) void readStatus();
  }, [open, readStatus, threadId]);

  useEffect(() => {
    if (!open || !threadId || target?.disabled || !isActive || isSubmitting || isLoading) return;
    const timer = window.setInterval(
      () => void readStatus(),
      CLAUDE_CACHE_KEEP_WARM_STATUS_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [isActive, isLoading, isSubmitting, open, readStatus, target?.disabled, threadId]);

  const configure = useCallback(
    async (hours: number) => {
      if (!threadId || mutationInFlight.current) return;
      mutationInFlight.current = true;
      statusReadInFlight.current = false;
      readGeneration.current++;
      const requestId = ++mutationGeneration.current;
      setIsLoading(false);
      setIsSubmitting(true);
      setRequestFailed(false);
      try {
        const nextStatus = await Promise.resolve().then(() =>
          ensureNativeApi().provider.claudeCacheKeepWarm({ threadId, hours }),
        );
        if (mutationGeneration.current === requestId)
          setStatusForThread({ threadId, status: nextStatus });
      } catch {
        if (mutationGeneration.current === requestId) setRequestFailed(true);
      } finally {
        if (mutationGeneration.current === requestId) {
          mutationInFlight.current = false;
          setIsSubmitting(false);
        }
      }
    },
    [threadId],
  );

  return {
    status,
    isLoading,
    isSubmitting,
    requestFailed,
    onEnable: (hours: number) => void configure(hours),
    onOff: () => void configure(0),
  };
}

export function ContextWindowMeter(props: {
  usage: ContextWindowSnapshot;
  cumulativeCostUsd?: number | null | undefined;
  activeWindowLabel?: string | null | undefined;
  pendingWindowLabel?: string | null | undefined;
  showClaudeCache?: boolean;
  claudeCacheKeepWarm?: ClaudeCacheKeepWarmTarget;
  showCodexCache?: boolean;
  onOpenChange?: (open: boolean) => void;
  compactAction?: {
    disabledReason: string | null;
    isSubmitting: boolean;
    onCompact: () => Promise<boolean>;
  };
}) {
  const { t } = useTranslation();

  const { usage, cumulativeCostUsd, activeWindowLabel, pendingWindowLabel } = props;
  const [open, setOpen] = useState(false);
  const [openedAtMs, setOpenedAtMs] = useState(0);
  const nowMs = useNowMs(
    open &&
      (usage.claudeCache != null ||
        props.claudeCacheKeepWarm !== undefined ||
        (props.showCodexCache === true && usage.codexCacheObservation != null)),
    10_000,
  );
  const display = deriveContextWindowMeterDisplay(usage);
  const visibleNowMs = Math.max(nowMs, openedAtMs);
  const claudeKeepWarm = useClaudeCacheKeepWarmControls(
    props.claudeCacheKeepWarm,
    open,
    visibleNowMs,
  );
  // Auto reads as the window it resolved to ("400k" for a 367k threshold), not "Auto".
  const autoCompactTargetLabel =
    activeWindowLabel === "Auto"
      ? (formatContextWindowSelectionLabel(inferContextWindowSelectionValue(usage.maxTokens)) ??
        activeWindowLabel)
      : activeWindowLabel;
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (display.normalizedPercentage / 100) * circumference;

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) setOpenedAtMs(Date.now());
        props.onOpenChange?.(nextOpen);
      }}
    >
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={0}
        render={
          <button
            type="button"
            className="group inline-flex shrink-0 items-center justify-center rounded-full p-0.5 transition-opacity hover:opacity-80"
            aria-label={display.ariaLabel}
          >
            <span className="relative flex h-4 w-4 items-center justify-center">
              <svg
                viewBox="0 0 16 16"
                className="-rotate-90 absolute inset-0 h-full w-full transform-gpu"
                aria-hidden="true"
              >
                <circle
                  cx="8"
                  cy="8"
                  r={radius}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-[var(--color-text-foreground-tertiary)] dark:text-[var(--color-text-foreground-tertiary)]"
                />
                <circle
                  cx="8"
                  cy="8"
                  r={radius}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                  className={cn(
                    "transition-[stroke-dashoffset] duration-500 ease-out motion-reduce:transition-none",
                    CONTEXT_WINDOW_RING_TONE[display.warningLevel ?? "none"],
                  )}
                />
              </svg>
            </span>
          </button>
        }
      />
      <PopoverPopup tooltipStyle side="top" align="end" className="w-max max-w-none px-3 py-2">
        <div className="space-y-1.5 leading-tight">
          <div className="text-ui-sm font-medium text-muted-foreground">
            {t("chat:sessionStatus_contextWindow")}
          </div>
          {pendingWindowLabel ? (
            <div className="text-ui leading-snug text-muted-foreground">
              {t("chat:sessionStatus_currentSessionLabel")}{" "}
              {activeWindowLabel ?? t("common:common_unknown")}
            </div>
          ) : null}
          {display.usedPercentageLabel ? (
            <div className="whitespace-nowrap text-ui leading-snug font-medium text-foreground">
              <span>{display.usedPercentageLabel}</span>
              {display.hasReliableTokenRatio ? (
                <>
                  <span className="mx-1">⋅</span>
                  <span>{display.tokenUsageLabel}</span>
                  <span>/</span>
                  <span>
                    {formatContextWindowTokens(usage.maxTokens)} {t("chat:contextUsed")}
                  </span>
                </>
              ) : (
                <span className="ml-1">{t("chat:contextUsed")}</span>
              )}
            </div>
          ) : (
            <div className="text-ui leading-snug text-foreground">
              {display.tokenUsageLabel} {t("chat:tokensUsedSoFar")}
            </div>
          )}
          {display.warningLevel !== null ? (
            <div
              className={cn(
                "max-w-72 text-ui leading-snug",
                display.warningLevel >= 85 ? "text-destructive" : "text-warning",
              )}
            >
              {usage.compactsAutomatically && display.warningLevel !== 85
                ? t(`chat:contextWindowWarning${display.warningLevel}AutoCompact`, {
                    limit: formatContextWindowTokens(usage.maxTokens),
                  })
                : t(`chat:contextWindowWarning${display.warningLevel}`)}
            </div>
          ) : null}
          {/* Fork (BUG-20): always name the limit, as "Auto-compacts at X" when the
              session compacts automatically; upstream hid it next to a reliable ratio. */}
          {usage.maxTokens !== null ? (
            <div className="text-ui leading-snug text-muted-foreground">
              {usage.compactsAutomatically
                ? t("chat:autoCompactsAt")
                : t("chat:activeContextLimit")}{" "}
              {formatContextWindowTokens(usage.maxTokens)} {t("chat:tokens")}
            </div>
          ) : null}
          {props.showClaudeCache && activeWindowLabel ? (
            <div className="text-ui leading-snug text-muted-foreground">
              {t("chat:autoCompactTarget")} {autoCompactTargetLabel}
            </div>
          ) : null}
          {pendingWindowLabel ? (
            <div className="text-ui leading-snug text-muted-foreground">
              {t("chat:sessionStatus_nextTurn")} {pendingWindowLabel}
            </div>
          ) : null}
          {(usage.totalProcessedTokens ?? null) !== null &&
          (usage.totalProcessedTokens ?? 0) > usage.usedTokens ? (
            <div className="text-ui leading-snug text-muted-foreground">
              {usage.tokenAccountingVersion === 1
                ? t("chat:estimatedTotalProcessed")
                : t("chat:totalProcessed")}
              : {formatContextWindowTokens(usage.totalProcessedTokens ?? null)} {t("chat:tokens")}
            </div>
          ) : null}
          {usage.compactsAutomatically ? (
            <div className="text-ui leading-snug text-muted-foreground">
              {t("chat:automaticallyCompactsItsContextWhenNeeded")}
            </div>
          ) : null}
          {cumulativeCostUsd !== null && cumulativeCostUsd !== undefined ? (
            <div className="text-ui leading-snug text-muted-foreground">
              {t("chat:sessionCost")} {formatCostUsd(cumulativeCostUsd)}
            </div>
          ) : null}
          {usage.claudeCache || props.showClaudeCache ? (
            <ClaudeCacheDetails observation={usage.claudeCache ?? undefined} nowMs={visibleNowMs} />
          ) : null}
          {props.claudeCacheKeepWarm ? (
            <ClaudeCacheKeepWarmControls
              key={props.claudeCacheKeepWarm.threadId}
              status={claudeKeepWarm.status}
              nowMs={visibleNowMs}
              isLoading={claudeKeepWarm.isLoading}
              isSubmitting={claudeKeepWarm.isSubmitting}
              requestFailed={claudeKeepWarm.requestFailed}
              onEnable={claudeKeepWarm.onEnable}
              onOff={claudeKeepWarm.onOff}
              {...(props.claudeCacheKeepWarm.disabled !== undefined
                ? { disabled: props.claudeCacheKeepWarm.disabled }
                : {})}
              {...(props.claudeCacheKeepWarm.canEnable !== undefined
                ? { canEnable: props.claudeCacheKeepWarm.canEnable }
                : {})}
            />
          ) : null}
          {props.showCodexCache ? <CodexCacheDetails usage={usage} nowMs={visibleNowMs} /> : null}
          {props.compactAction ? (
            <div className="max-w-72 space-y-1.5 border-t border-[color:var(--color-border-light)] pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={
                  props.compactAction.disabledReason !== null || props.compactAction.isSubmitting
                }
                onClick={() => {
                  void props.compactAction?.onCompact();
                }}
              >
                {props.compactAction.isSubmitting
                  ? t("chat:startingCompaction")
                  : t("chat:compactNow")}
              </Button>
              <p className="text-ui leading-relaxed text-muted-foreground">
                {props.compactAction.disabledReason ??
                  t("chat:compactionProcessesThisConversationAndConsumesUsageLaterTurns")}
              </p>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
