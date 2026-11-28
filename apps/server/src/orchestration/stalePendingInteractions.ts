/**
 * stalePendingInteractions - one settlement shape for human requests whose
 * provider callback is provably gone.
 *
 * Approvals and structured user-input requests are answered through an
 * in-memory provider callback. That callback dies with its runtime (turn end,
 * session exit, process exit), while the durable
 * `projection_pending_interactions` row survives. An unsettled row with no
 * live callback is a question the UI keeps showing and no answer can ever
 * reach, so every code path that learns a callback is gone reports the row the
 * same way: a `provider.*.respond.failed` activity carrying the canonical stale
 * detail. The projection recognises that detail and moves the row to
 * terminal `confirmed` with `resolvedAt`, which drops the pending counts and
 * clears the question card even after the failure activity leaves the window.
 *
 * Callers: {@link module:startupTurnReconciliation} (process boundary) and the
 * runtime-event settlement in `Layers/ProviderRuntimeIngestion.ts`
 * (turn/session boundary).
 *
 * @module stalePendingInteractions
 */
import type {
  CommandId,
  OrchestrationCommand,
  OrchestrationThreadActivity,
  ThreadId,
} from "@synara/contracts";
import { EventId } from "@synara/contracts";
import { answerByMessageUserInputRequestIds } from "@synara/shared/pendingInteractions";
import {
  buildStalePendingRequestFailureDetail,
  type PendingThreadRequestKind,
} from "@synara/shared/threadSummary";

import type { ProjectionPendingInteraction } from "../persistence/Services/ProjectionPendingInteractions.ts";

export type ThreadActivityAppendCommand = Extract<
  OrchestrationCommand,
  { readonly type: "thread.activity.append" }
>;

/**
 * True when a durable interaction row still expects an answer.
 *
 * `confirmed` rows are terminal. Everything else, including legacy `uncertain`
 * rows whose callback was invalidated without terminal settlement, still needs
 * to be closed when its runtime is gone.
 */
export function isUnsettledPendingInteraction(
  row: Pick<ProjectionPendingInteraction, "status">,
): boolean {
  return row.status !== "confirmed";
}

export function pendingInteractionRequestKind(
  interactionKind: ProjectionPendingInteraction["interactionKind"],
): PendingThreadRequestKind {
  return interactionKind === "approval" ? "approval" : "user-input";
}

/**
 * Builds the activity command that settles one unanswerable request.
 *
 * `lifecycleGeneration` is optional and scopes the settlement to a single
 * runtime generation of the request. Omit it when nothing about the thread is
 * answerable any more (process restart): a generation-less settlement closes
 * every open instance of the request id in the timeline summary, whereas a
 * mismatched generation would leave the question card up.
 */
export function buildStalePendingRequestSettlementCommand(input: {
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly requestKind: PendingThreadRequestKind;
  readonly requestId: string;
  readonly lifecycleGeneration?: string | null;
  /** The next answer to this question travels as a new user message. */
  readonly answerByMessage?: boolean;
  readonly now: string;
}): ThreadActivityAppendCommand {
  const isApproval = input.requestKind === "approval";
  return {
    type: "thread.activity.append",
    commandId: input.commandId,
    threadId: input.threadId,
    activity: {
      id: EventId.makeUnsafe(input.commandId),
      tone: "error",
      kind: isApproval ? "provider.approval.respond.failed" : "provider.user-input.respond.failed",
      summary: isApproval
        ? "Provider approval response failed"
        : "Provider user input response failed",
      payload: {
        detail: buildStalePendingRequestFailureDetail(input.requestKind, input.requestId),
        requestId: input.requestId,
        ...(input.lifecycleGeneration ? { lifecycleGeneration: input.lifecycleGeneration } : {}),
        ...(input.answerByMessage ? { answerByMessage: true } : {}),
      },
      turnId: null,
      createdAt: input.now,
    },
    createdAt: input.now,
  };
}

/**
 * The user message that answers a question a restart left answerable by
 * message: each answered question followed by its answer. `null` when the
 * request is not answerable by message; an empty string when the user
 * dismissed it without answering.
 */
export function answerByMessageText(
  activities: ReadonlyArray<Pick<OrchestrationThreadActivity, "kind" | "payload" | "createdAt">>,
  requestId: string,
  answers: Readonly<Record<string, unknown>>,
): string | null {
  if (!answerByMessageUserInputRequestIds(activities).has(requestId)) return null;
  const payloadOf = (activity: (typeof activities)[number]) =>
    activity.payload !== null && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  const request = activities.findLast(
    (activity) =>
      activity.kind === "user-input.requested" && payloadOf(activity)?.requestId === requestId,
  );
  const questions = request ? payloadOf(request)?.questions : undefined;
  if (!Array.isArray(questions) || questions.length === 0) return null;
  return questions
    .flatMap((entry: unknown) => {
      const question =
        entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      if (typeof question.question !== "string") return [];
      const values = [question.id, question.customAnswerId]
        .flatMap((key) => (typeof key === "string" ? [answers[key]].flat() : []))
        .flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim()] : []));
      return values.length > 0 ? [`${question.question}\n${values.join(", ")}`] : [];
    })
    .join("\n\n");
}
