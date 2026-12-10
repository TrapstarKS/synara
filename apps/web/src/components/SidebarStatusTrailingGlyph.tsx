// FILE: SidebarStatusTrailingGlyph.tsx
// Purpose: Keep thread status and draft glyphs identical across classic and Activity sidebar rows.
// Layer: Sidebar UI primitive

import { StatusDot } from "~/components/ui/status-chip";
import { ClockIcon, LinkIcon, PencilIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import type { ThreadId } from "@synara/contracts";
import {
  describeWaitingOnThreadStatus,
  THREAD_STATUS_LABEL_KEYS,
  type ThreadStatusPill,
} from "./Sidebar.logic";
import { ThreadBackgroundWorkSpinner, ThreadRunningSpinner } from "./ThreadRunningSpinner";
import { useTranslation } from "~/i18n";
import { useAppSettings } from "~/appSettings";
import { formatShortTimestamp } from "~/timestampFormat";
import { peerConnectionStateLabel } from "~/lib/peers/peerConnectionStateLabel";
import { useStore } from "../store";

/** The blue unread dot; `label` names it where the unread thing is not a completion. */
export function SidebarUnreadCompletionGlyph({
  className,
  label,
}: {
  className?: string;
  label?: string;
}) {
  const { t } = useTranslation();

  return (
    <span
      role="img"
      aria-label={label ?? t("workspace:unreadCompletion")}
      className={cn("size-[7px] shrink-0 rounded-full bg-[var(--color-text-accent)]", className)}
    />
  );
}

/** Quiet marker for a chat whose composer holds a message the user has not sent yet. */
export function SidebarDraftGlyph({ className }: { className?: string }) {
  const { t } = useTranslation();

  return (
    <span
      role="img"
      aria-label={t("workspace:unsentDraft")}
      title={t("workspace:unsentDraft")}
      className={cn("inline-flex shrink-0 text-orange-500/85 dark:text-orange-300/85", className)}
    >
      <PencilIcon className="size-3" aria-hidden />
    </span>
  );
}

export function SidebarStatusTrailingGlyph({ status }: { status: ThreadStatusPill }) {
  const { t } = useTranslation();

  if (status.label === "Completed") {
    return <SidebarUnreadCompletionGlyph />;
  }
  if (status.label === "Reminder") {
    return (
      <span
        role="img"
        aria-label={t("workspace:snoozeReminder")}
        className="inline-flex shrink-0 text-info"
      >
        <ClockIcon className="size-3" aria-hidden />
      </span>
    );
  }
  if (status.peerState !== undefined) {
    // A paired computer that is not online: name its exact link state on hover.
    const label = peerConnectionStateLabel(status.peerState);
    return status.pulse ? (
      <span role="img" aria-label={label} title={label} className="inline-flex shrink-0">
        <ThreadRunningSpinner />
      </span>
    ) : (
      <StatusDot role="img" aria-label={label} title={label} className={status.dotClass} />
    );
  }
  if (status.label === "Usage Limit") {
    return <SidebarUsageLimitGlyph resetAt={status.resetAt} />;
  }
  if (status.label === "Waiting on Thread") {
    return <SidebarWaitingOnThreadGlyph waitingOnThreadIds={status.waitingOnThreadIds ?? []} />;
  }
  if (status.label === "In Background") {
    const count = status.backgroundTaskCount ?? 0;
    const title =
      count > 0
        ? t("workspace:inBackground2", {
            value0: count,
            value1: count === 1 ? t("workspace:task") : t("common:view_tasks"),
          })
        : t("workspace:inBackground");
    return (
      <span role="img" aria-label={title} title={title} className="inline-flex shrink-0">
        <ThreadBackgroundWorkSpinner />
      </span>
    );
  }
  if (status.working) {
    return (
      <span
        role="img"
        aria-label={`${status.label} · Working`}
        className="relative inline-flex shrink-0 items-center justify-center"
      >
        <ThreadRunningSpinner />
        <span className={cn("absolute size-1.5 rounded-full", status.dotClass)} />
      </span>
    );
  }
  if (status.pulse) {
    return (
      <span
        role="img"
        aria-label={t(THREAD_STATUS_LABEL_KEYS[status.label])}
        className="inline-flex shrink-0"
      >
        <ThreadRunningSpinner />
      </span>
    );
  }
  return (
    <StatusDot
      role="img"
      aria-label={t(THREAD_STATUS_LABEL_KEYS[status.label])}
      className={status.dotClass}
    />
  );
}

/** A thread paused at a usage limit; the label names when it resumes. */
function SidebarUsageLimitGlyph({ resetAt }: { resetAt: string | undefined }) {
  const { t, formatLocale } = useTranslation();
  const { settings } = useAppSettings();
  const label = resetAt
    ? t("chat:usageLimitResumeAt", {
        time: formatShortTimestamp(resetAt, settings.timestampFormat, formatLocale),
      })
    : t("workspace:threadStatusUsageLimit");
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex shrink-0 text-amber-600 dark:text-amber-300/90"
    >
      <ClockIcon className="size-3" aria-hidden />
    </span>
  );
}

const NO_WAITED_ON_TITLE = "";

/** A thread whose gateway wait still waits on other threads; the label names the first one. */
function SidebarWaitingOnThreadGlyph({
  waitingOnThreadIds,
}: {
  waitingOnThreadIds: ReadonlyArray<ThreadId>;
}) {
  const { t } = useTranslation();
  const firstId = waitingOnThreadIds[0];
  const firstTitle = useStore((state) =>
    firstId === undefined
      ? NO_WAITED_ON_TITLE
      : (state.sidebarThreadSummaryById[firstId]?.title ?? NO_WAITED_ON_TITLE),
  );
  const description = describeWaitingOnThreadStatus(waitingOnThreadIds, () => firstTitle);
  const label =
    "values" in description ? t(description.key, description.values) : t(description.key);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex shrink-0 text-teal-600 dark:text-teal-300/90"
    >
      <LinkIcon className="size-3" aria-hidden />
    </span>
  );
}
