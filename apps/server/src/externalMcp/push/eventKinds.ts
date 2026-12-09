import {
  EXTERNAL_MCP_PUSH_EVENT_TYPE,
  type ExternalMcpPushEnvelope,
  type ExternalMcpPushKind,
  type OrchestrationEvent,
  type OrchestrationLatestTurn,
  type ProjectId,
  type ThreadId,
  type TurnId,
} from "@synara/contracts";

import { isOwnerMessage } from "../../agentGateway/threadDigest";

/** Durable thread state the push consumer reads while handling one event. */
export interface ExternalPushThreadProjection {
  readonly projectId: ProjectId;
  readonly latestTurn: Pick<OrchestrationLatestTurn, "turnId" | "state" | "completedAt"> | null;
  /** Request ids still awaiting a response (`isPendingInteractionAwaitingResponse`). */
  readonly awaitingRequestIds: ReadonlySet<string>;
  /** The thread was created by a bot (`external_mcp_tasks.caller_agent_id` is set). */
  readonly createdByAgent: boolean;
}

/** The outbox assigns `deliveryId`; `dedupeKey` makes one push per fact, replay included. */
export interface ExternalPushDerivedEvent {
  readonly dedupeKey: string;
  readonly envelope: Omit<ExternalMcpPushEnvelope, "deliveryId">;
}

const TURN_KIND = {
  completed: "turn-completed",
  error: "turn-failed",
  interrupted: "turn-interrupted",
} as const satisfies Record<string, ExternalMcpPushKind>;

/** Activity kinds that raise `blocked`; the consumer filters its event reads with them. */
export const EXTERNAL_PUSH_BLOCKING_ACTIVITY_KINDS = [
  "approval.requested",
  "user-input.requested",
] as const;
/** Owner actions that raise `owner-intervened` (BOT-108). */
const OWNER_INTERVENTION_EVENT_TYPES = [
  "thread.message-sent",
  "thread.turn-interrupt-requested",
  "thread.approval-response-requested",
  "thread.user-input-response-requested",
] as const satisfies ReadonlyArray<OrchestrationEvent["type"]>;
/** The only event types that can derive a push. */
export const EXTERNAL_PUSH_EVENT_TYPES = [
  "thread.session-set",
  "thread.activity-appended",
  ...OWNER_INTERVENTION_EVENT_TYPES,
] as const satisfies ReadonlyArray<OrchestrationEvent["type"]>;
export type ExternalPushEvent = Extract<
  OrchestrationEvent,
  { readonly type: (typeof EXTERNAL_PUSH_EVENT_TYPES)[number] }
>;

const BLOCKING_ACTIVITY_KINDS: ReadonlySet<string> = new Set(EXTERNAL_PUSH_BLOCKING_ACTIVITY_KINDS);

/**
 * Pure: maps one orchestration event plus durable state to content-free push events.
 *
 * Turns: the session is the lifecycle authority (projector `settleLatestTurnForSessionStatus`),
 * so only `thread.session-set` can settle a live turn, and a settled turn never changes state.
 * Checkpoint diffs and reverts only enrich or rebuild history and never push.
 * Blocked: same signal as BOT-12 (pending approval or user input), keyed per request, and
 * skipped once the request is answered so a lagging consumer does not push stale blocks.
 */
export function deriveExternalPushKinds(
  event: OrchestrationEvent,
  projection: ExternalPushThreadProjection,
): ReadonlyArray<ExternalPushDerivedEvent> {
  if (event.type === "thread.session-set") {
    const turn = projection.latestTurn;
    if (turn === null || turn.state === "running") return [];
    const kind = TURN_KIND[turn.state];
    const threadId = event.payload.threadId;
    // ponytail: a consumer catching up reads the current latestTurn, so a turn that settled
    // and was superseded before catch-up is not pushed; read projection_turns if that matters.
    return [
      {
        dedupeKey: `${threadId}:${turn.turnId}:${kind}`,
        envelope: {
          type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
          kind,
          threadId,
          projectId: projection.projectId,
          turnId: turn.turnId,
          occurredAt: turn.completedAt ?? event.occurredAt,
        },
      },
    ];
  }

  if (event.type === "thread.activity-appended") {
    const { threadId, activity } = event.payload;
    if (!BLOCKING_ACTIVITY_KINDS.has(activity.kind)) return [];
    // Same request id resolution as the pending-interactions projection.
    const payloadRequestId = (activity.payload as { readonly requestId?: unknown } | null)
      ?.requestId;
    const requestId =
      typeof payloadRequestId === "string" ? payloadRequestId : event.metadata.requestId;
    if (requestId === undefined || !projection.awaitingRequestIds.has(requestId)) return [];
    return [
      {
        dedupeKey: `${threadId}:${requestId}:blocked`,
        envelope: {
          type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
          kind: "blocked",
          threadId,
          projectId: projection.projectId,
          ...(activity.turnId === null ? {} : { turnId: activity.turnId }),
          requestId,
          occurredAt: event.occurredAt,
        },
      },
    ];
  }

  if (!projection.createdByAgent) return [];
  const intervention = ownerIntervention(event);
  if (intervention === null) return [];
  return [
    {
      // One push per owner action: the message id, the answered request or the stop event.
      dedupeKey: `${intervention.threadId}:${intervention.key}:owner-intervened`,
      envelope: {
        type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
        kind: "owner-intervened",
        threadId: intervention.threadId,
        projectId: projection.projectId,
        ...(intervention.turnId == null ? {} : { turnId: intervention.turnId }),
        ...(intervention.requestId === undefined ? {} : { requestId: intervention.requestId }),
        occurredAt: event.occurredAt,
      },
    },
  ];
}

// Integration and gateway commands carry `external:` / `agent:` ids (see `isOwnerMessage`).
const isIntegrationCommand = (event: OrchestrationEvent) =>
  event.commandId !== null &&
  (event.commandId.startsWith("external:") || event.commandId.startsWith("agent:"));

/**
 * The owner's direct action in the thread, or null. Same authorship rule as the digest's
 * `ownerInterventions` (BOT-105): user messages the integration did not send, Stops the
 * user requested, and approval or user-input answers given in Synara.
 */
function ownerIntervention(event: OrchestrationEvent): {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly turnId?: TurnId | null | undefined;
  readonly requestId?: string;
} | null {
  if (isIntegrationCommand(event)) return null;
  switch (event.type) {
    case "thread.message-sent": {
      const { payload } = event;
      return isOwnerMessage({ ...payload, id: payload.messageId })
        ? { threadId: payload.threadId, key: payload.messageId, turnId: payload.turnId }
        : null;
    }
    case "thread.turn-interrupt-requested":
      return event.payload.requestedBy === "user"
        ? { threadId: event.payload.threadId, key: event.eventId, turnId: event.payload.turnId }
        : null;
    case "thread.approval-response-requested":
    case "thread.user-input-response-requested":
      return {
        threadId: event.payload.threadId,
        key: event.payload.requestId,
        requestId: event.payload.requestId,
      };
    default:
      return null;
  }
}
