import {
  CommandId,
  DECISION_CARD_CONTEXT_MAX_CHARS,
  DECISION_REQUESTED_ACTIVITY_KIND,
  DECISION_SETTLED_ACTIVITY_KIND,
  EventId,
  ThreadId,
  type DecisionRequestedActivityPayload,
  type DecisionSettledActivityPayload,
  type OrchestrationCommand,
} from "@synara/contracts";
import type { Schema } from "effect";

import { RECOMMENDATION_MODEL } from "./resolution.ts";
import type { DecisionRequestRecord } from "./Services/DecisionRepository.ts";

// The transcript card of a human decision (DEC-19) is two thread activities:
// `decision.requested` when a person must answer, `decision.settled` when the
// request is answered or expires. Ids and command ids are deterministic, so a
// retried append never shows a second card.

const SUMMARY_MAX_CHARS = 120;

const shorten = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

type ActivityAppend = Extract<OrchestrationCommand, { type: "thread.activity.append" }>;

// The payloads are built without undefined members; the cast only drops the
// optional-property markers that `Json` cannot express.
const asJson = (payload: object) => payload as typeof Schema.Json.Type;

/** The card that asks a person; null when the request has no caller thread. */
export const decisionRequestedCommand = (
  record: DecisionRequestRecord,
  detail: { readonly context?: string | undefined; readonly why?: string | undefined },
): ActivityAppend | null => {
  if (record.callerThreadId === null) return null;
  const payload: DecisionRequestedActivityPayload = {
    decisionId: record.decisionId as DecisionRequestedActivityPayload["decisionId"],
    question: record.question,
    spec: record.spec,
    ...(detail.context
      ? { context: shorten(detail.context, DECISION_CARD_CONTEXT_MAX_CHARS) }
      : {}),
    ...(record.recommendation === null ? {} : { recommendation: record.recommendation }),
    ...(detail.why ? { why: shorten(detail.why, 2_000) } : {}),
    deadlineAt: record.deadlineAt,
    ...(record.callerKind === "bot" && record.callerAgentId
      ? { requestedByBot: record.callerAgentId }
      : {}),
  };
  return {
    type: "thread.activity.append",
    commandId: CommandId.makeUnsafe(`decision:${record.decisionId}:requested`),
    threadId: ThreadId.makeUnsafe(record.callerThreadId),
    activity: {
      id: EventId.makeUnsafe(`decision-requested:${record.decisionId}`),
      kind: DECISION_REQUESTED_ACTIVITY_KIND,
      tone: "info",
      summary: `Decision needed: ${shorten(record.question, SUMMARY_MAX_CHARS)}`,
      createdAt: record.createdAt,
      turnId: null,
      payload: asJson(payload),
    },
    // Fixed per request so a retried append matches its receipt.
    createdAt: record.createdAt,
  };
};

/** Closes the card; null for a request with no thread or still pending. */
export const decisionSettledCommand = (
  record: DecisionRequestRecord,
  at: string,
): ActivityAppend | null => {
  if (record.callerThreadId === null || record.status === "pending") return null;
  const payload: DecisionSettledActivityPayload = {
    decisionId: record.decisionId as DecisionSettledActivityPayload["decisionId"],
    status: record.status,
    ...(record.value === null ? {} : { value: record.value }),
    ...(record.resolvedBy === null ? {} : { resolvedByKind: record.resolvedBy.kind }),
    ...(record.resolvedBy?.model === RECOMMENDATION_MODEL ? { fromRecommendation: true } : {}),
  };
  return {
    type: "thread.activity.append",
    commandId: CommandId.makeUnsafe(`decision:${record.decisionId}:settled:${record.status}`),
    threadId: ThreadId.makeUnsafe(record.callerThreadId),
    activity: {
      id: EventId.makeUnsafe(`decision-settled:${record.decisionId}:${record.status}`),
      kind: DECISION_SETTLED_ACTIVITY_KIND,
      tone: "info",
      summary: `Decision ${record.status}: ${shorten(record.question, SUMMARY_MAX_CHARS)}`,
      createdAt: record.resolvedAt ?? at,
      turnId: null,
      payload: asJson(payload),
    },
    createdAt: record.resolvedAt ?? at,
  };
};
