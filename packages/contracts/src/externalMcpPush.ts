import { Schema } from "effect";

import {
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  ProjectId,
  ThreadId,
  TurnId,
} from "./baseSchemas";
import { EXTERNAL_MCP_MAX_REQUEST_ID_LENGTH } from "./externalMcp";

// The push envelope is metadata only. It leaves the machine, so it never carries
// titles, message text, paths, stop reasons or anything else derived from chat
// content: unknown fields are rejected instead of silently stripped.
export const EXTERNAL_MCP_PUSH_EVENT_TYPE = "synara.event.v1" as const;
export const EXTERNAL_MCP_PUSH_MAX_DELIVERY_ID_LENGTH = 256;
export const EXTERNAL_MCP_PUSH_MAX_ACK_IDS = 100;

export const ExternalMcpPushKind = Schema.Literals([
  "turn-completed",
  "turn-failed",
  "turn-interrupted",
  "blocked",
  // BOT-108: the owner messaged, stopped or answered directly in a bot-created thread.
  "owner-intervened",
]);
export type ExternalMcpPushKind = typeof ExternalMcpPushKind.Type;

export const ExternalMcpPushDeliveryId = boundedTrimmedNonEmptyString(
  EXTERNAL_MCP_PUSH_MAX_DELIVERY_ID_LENGTH,
);
export type ExternalMcpPushDeliveryId = typeof ExternalMcpPushDeliveryId.Type;

export const ExternalMcpPushEnvelope = Schema.Struct({
  type: Schema.Literal(EXTERNAL_MCP_PUSH_EVENT_TYPE),
  deliveryId: ExternalMcpPushDeliveryId,
  kind: ExternalMcpPushKind,
  threadId: ThreadId,
  projectId: ProjectId,
  turnId: Schema.optional(TurnId),
  requestId: Schema.optional(boundedTrimmedNonEmptyString(EXTERNAL_MCP_MAX_REQUEST_ID_LENGTH)),
  occurredAt: IsoDateTime,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpPushEnvelope = typeof ExternalMcpPushEnvelope.Type;

export const ExternalMcpAckInput = Schema.Struct({
  deliveryIds: Schema.Array(ExternalMcpPushDeliveryId)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(EXTERNAL_MCP_PUSH_MAX_ACK_IDS)),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpAckInput = typeof ExternalMcpAckInput.Type;
