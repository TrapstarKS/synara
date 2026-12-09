import {
  PROVIDER_DISPLAY_NAMES,
  type ThreadCoordinationListResult,
  type ThreadCoordinationTarget,
  type ThreadCoordinationWait,
} from "@synara/contracts";

import { t } from "~/i18n";

export const coordinationTargetLabels: Record<ThreadCoordinationTarget["state"], string> = {
  pending: "Preparing or saving result",
  queued: "Queued",
  running: "Working",
  approval: "Needs approval",
  input: "Needs an answer",
  question: "Waiting for coordinator",
  completed: "Completed",
  error: "Failed",
  interrupted: "Interrupted",
  unavailable: "Unavailable",
};

export function coordinationFinishedCount(wait: ThreadCoordinationWait): number {
  return wait.targets.filter((target) =>
    ["completed", "error", "interrupted", "unavailable"].includes(target.state),
  ).length;
}

/** True when a waited-on thread is stopped on the user (pending approval or answer). */
export function coordinationTargetBlocked(target: ThreadCoordinationTarget): boolean {
  return target.state === "approval" || target.state === "input";
}

/** The first waited-on thread of an active wait that is blocked on the user, if any. */
export function coordinationBlockedTarget(
  wait: ThreadCoordinationWait,
): ThreadCoordinationTarget | null {
  if (wait.state !== "waiting") return null;
  return wait.targets.find(coordinationTargetBlocked) ?? null;
}

export function coordinationWaitLabel(
  wait: ThreadCoordinationWait,
  translate: typeof t = t,
): string {
  if (wait.state !== "waiting") return "Continuing with thread results";
  const blocked = coordinationBlockedTarget(wait);
  if (blocked) {
    return translate(
      blocked.state === "approval"
        ? "chat:coordinationChildNeedsApproval"
        : "chat:coordinationChildNeedsAnswer",
      { title: blocked.title },
    );
  }
  const unfinished = wait.targets.filter(
    (target) => !["completed", "error", "interrupted", "unavailable"].includes(target.state),
  );
  const provider = unfinished.length === 1 ? unfinished[0]?.provider : null;
  if (provider) return `Waiting for ${PROVIDER_DISPLAY_NAMES[provider]}`;
  return "Waiting for thread results";
}

export interface ThreadCoordinationBadge {
  readonly label: string;
  readonly needsInput: boolean;
}

export function coordinationBadges(
  data: ThreadCoordinationListResult | undefined,
  translate: typeof t = t,
): Map<string, ThreadCoordinationBadge> {
  const badges = new Map<string, ThreadCoordinationBadge>();
  if (!data) return badges;
  for (const wait of data.waits) {
    if (coordinationBlockedTarget(wait) && !badges.get(wait.threadId)?.needsInput) {
      badges.set(wait.threadId, {
        label: translate("chat:coordinationChildBlockedBadge"),
        needsInput: true,
      });
    } else if (!badges.has(wait.threadId)) {
      badges.set(wait.threadId, {
        label:
          wait.targets.length > 1
            ? `Waiting · ${coordinationFinishedCount(wait)}/${wait.targets.length}`
            : coordinationWaitLabel(wait, translate),
        needsInput: false,
      });
    }
  }
  for (const question of data.questions) {
    if (question.state === "human") {
      badges.set(question.coordinatorThreadId, { label: "Needs your answer", needsInput: true });
    } else if (
      (question.state === "asked" || question.state === "notified") &&
      !badges.get(question.coordinatorThreadId)?.needsInput
    ) {
      badges.set(question.coordinatorThreadId, {
        label: "Executor has a question",
        needsInput: false,
      });
    }
    if (
      question.state !== "answered" &&
      question.state !== "cancelled" &&
      !badges.has(question.executorThreadId)
    ) {
      badges.set(question.executorThreadId, {
        label: "Waiting for coordinator",
        needsInput: false,
      });
    }
  }
  return badges;
}
