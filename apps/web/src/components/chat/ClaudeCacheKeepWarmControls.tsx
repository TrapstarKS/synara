import type { ClaudeCacheKeepWarmResult } from "@synara/contracts";
import { useState } from "react";
import { useTranslation } from "~/i18n";
import { Input } from "../ui/input";
import { Button } from "../ui/button";

const REASON_KEYS: Readonly<Record<string, string>> = {
  expired: "chat:claudeCacheKeepWarm_expired",
  unsupported: "chat:claudeCacheKeepWarm_unsupported",
  "needs-warm-cache": "chat:claudeCacheKeepWarm_needsWarmCache",
  "session-changed": "chat:claudeCacheKeepWarm_sessionChanged",
  "usage-limit": "chat:claudeCacheKeepWarm_usageLimit",
  "cache-miss": "chat:claudeCacheKeepWarm_cacheMiss",
  "refresh-failed": "chat:claudeCacheKeepWarm_refreshFailed",
  "subscription-required": "chat:claudeCacheKeepWarm_subscriptionRequired",
};

export function ClaudeCacheKeepWarmControls(props: {
  status: ClaudeCacheKeepWarmResult | null;
  nowMs: number;
  isLoading: boolean;
  isSubmitting: boolean;
  requestFailed: boolean;
  disabled?: boolean;
  canEnable?: boolean;
  onEnable: (hours: number) => void;
  onOff: () => void;
}) {
  const { t, formatLocale } = useTranslation();
  const [hours, setHours] = useState("2");
  const status = props.status;
  const nowMs = props.nowMs;
  const untilMs = status?.until ? Date.parse(status.until) : NaN;
  const isActive = Number.isFinite(untilMs) && untilMs > nowMs;
  const hasExpired = status?.until !== null && status?.until !== undefined && !isActive;
  const parsedHours = Number(hours);
  const validHours = /^\d{1,2}$/.test(hours) && parsedHours >= 1 && parsedHours <= 12;
  const disabled = props.disabled === true || props.isSubmitting;
  const enableDisabled = disabled || props.isLoading || props.canEnable === false || !validHours;
  const formatTime = (timestamp: number) =>
    new Intl.DateTimeFormat(formatLocale, { hour: "numeric", minute: "2-digit" }).format(
      new Date(timestamp),
    );
  const reasonKey = status?.reason ? REASON_KEYS[status.reason] : undefined;
  const statusText = props.requestFailed
    ? t("chat:claudeCacheKeepWarm_requestFailed")
    : props.isLoading
      ? t("chat:claudeCacheKeepWarm_checking")
      : isActive
        ? t("chat:claudeCacheKeepWarm_activeUntil", { time: formatTime(untilMs) })
        : status?.reason
          ? t(reasonKey ?? "chat:claudeCacheKeepWarm_unknown")
          : hasExpired
            ? t("chat:claudeCacheKeepWarm_expired")
            : t("chat:claudeCacheKeepWarm_offStatus");

  return (
    <section
      className="max-w-72 space-y-2 border-t border-border/50 pt-2"
      aria-label={t("chat:claudeCacheKeepWarm_label")}
    >
      <div className="font-medium text-ui text-foreground">
        {t("chat:claudeCacheKeepWarm_label")}
      </div>
      <p className="text-ui leading-relaxed text-muted-foreground">
        {t("chat:claudeCacheKeepWarm_description")}
      </p>
      <div className="flex items-end gap-2">
        <label className="min-w-0 flex-1 space-y-1">
          <span className="block text-ui-sm text-muted-foreground">
            {t("chat:claudeCacheKeepWarm_duration")}
          </span>
          <Input
            type="number"
            min={1}
            max={12}
            step={1}
            value={hours}
            aria-label={t("chat:claudeCacheKeepWarm_duration")}
            disabled={disabled}
            onChange={(event) => setHours(event.currentTarget.value)}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={enableDisabled}
          onClick={() => props.onEnable(parsedHours)}
        >
          {t("chat:claudeCacheKeepWarm_enable")}
        </Button>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled || status?.until == null}
        onClick={props.onOff}
      >
        {t("chat:claudeCacheKeepWarm_off")}
      </Button>
      <div
        className={`text-ui-sm leading-snug ${props.requestFailed || (status?.reason && !isActive) ? "text-destructive" : "text-muted-foreground"}`}
        role="status"
        aria-live="polite"
      >
        {statusText}
      </div>
      {status?.lastRefreshAt ? (
        <div className="text-ui-sm leading-snug text-muted-foreground">
          {t("chat:claudeCacheKeepWarm_lastRefresh", {
            time: formatTime(Date.parse(status.lastRefreshAt)),
          })}
        </div>
      ) : null}
    </section>
  );
}
