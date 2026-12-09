import {
  EXTERNAL_MCP_PUSH_EVENT_TYPE,
  type ExternalMcpPushEnvelope,
  type ExternalMcpPushKind,
  type OrchestrationEvent,
  type OrchestrationLatestTurn,
  type ProjectId,
} from "@synara/contracts";

/** Durable thread state the push consumer reads while handling one event. */
export interface ExternalPushThreadProjection {
  readonly projectId: ProjectId;
  readonly latestTurn: Pick<OrchestrationLatestTurn, "turnId" | "state" | "completedAt"> | null;
  /** Request ids still awaiting a response (`isPendingInteractionAwaitingResponse`). */
  readonly awaitingRequestIds: ReadonlySet<string>;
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
/** The only event types that can derive a push. */
export const EXTERNAL_PUSH_EVENT_TYPES = [
  "thread.session-set",
  "thread.activity-appended",
] as const satisfies ReadonlyArray<OrchestrationEvent["type"]>;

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

  return [];
}
