import type { ThreadCoordinationTarget, ThreadCoordinationWait } from "@synara/contracts";

const FINISHED_STATES: ReadonlySet<ThreadCoordinationTarget["state"]> = new Set([
  "completed",
  "error",
  "interrupted",
  "unavailable",
]);

/** A waited-on thread that reached an outcome the caller can read. */
export const isCoordinationTargetFinished = (target: Pick<ThreadCoordinationTarget, "state">) =>
  FINISHED_STATES.has(target.state);

/**
 * A thread appears once per wait. Re-delegations, follow-ups and requeues to the same
 * thread add newer pins; the latest one speaks for the thread. A frozen wait keeps the
 * newest pin that already has an outcome, because that outcome is what it resumes with.
 */
export function collapseCoordinationTargets(
  targets: ReadonlyArray<ThreadCoordinationTarget>,
  waitState: ThreadCoordinationWait["state"],
): ThreadCoordinationTarget[] {
  const chosen = new Map<string, number>();
  targets.forEach((target, index) => {
    const current = chosen.get(target.threadId);
    if (
      current === undefined ||
      waitState === "waiting" ||
      isCoordinationTargetFinished(target) ||
      !isCoordinationTargetFinished(targets[current]!)
    ) {
      chosen.set(target.threadId, index);
    }
  });
  const kept = new Set(chosen.values());
  return targets.filter((_, index) => kept.has(index));
}

const isNewer = (left: ThreadCoordinationWait, right: ThreadCoordinationWait) =>
  left.createdAt !== right.createdAt
    ? left.createdAt > right.createdAt
    : left.waitId > right.waitId;

/**
 * What one caller thread shows: each target thread once per wait, and a thread that is
 * still unfinished appears only on the wait that is still waiting for it (the newest
 * waiting one, or any waiting one for a frozen wait that is already resuming). Waits
 * left without targets by that are hidden; they still settle on their own.
 */
export function dedupeCoordinationWaits(
  waits: ReadonlyArray<ThreadCoordinationWait>,
): ThreadCoordinationWait[] {
  const collapsed = waits.map((wait) => ({
    ...wait,
    targets: collapseCoordinationTargets(wait.targets, wait.state),
  }));
  return collapsed.flatMap((wait) => {
    const covering = collapsed.filter(
      (other) =>
        other !== wait &&
        other.threadId === wait.threadId &&
        other.state === "waiting" &&
        (wait.state !== "waiting" || isNewer(other, wait)),
    );
    if (covering.length === 0) return [wait];
    const covered = new Set(covering.flatMap((other) => other.targets.map((t) => t.threadId)));
    const targets = wait.targets.filter(
      (target) => isCoordinationTargetFinished(target) || !covered.has(target.threadId),
    );
    return targets.length === 0 ? [] : [{ ...wait, targets }];
  });
}

const WAIT_RESULT_MESSAGE_ID = /^gateway-await:[0-9a-f]+:message$/u;

/**
 * The message a thread wait delivers to its caller: the "Synara child thread update" or
 * "Results from the threads you were waiting on" turn. Its id is derived from the wait id,
 * so clients can recognize it without reading its text.
 */
export const waitResultMessageId = (waitId: string) => `${waitId}:message`;

/** True for a message {@link waitResultMessageId} built from a gateway wait id. */
export const isWaitResultMessageId = (messageId: string) => WAIT_RESULT_MESSAGE_ID.test(messageId);
