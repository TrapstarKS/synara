import { Schema } from "effect";

import {
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TurnId,
} from "./baseSchemas";
import { DecisionId } from "./decision";
import {
  EXTERNAL_MCP_MAX_REQUEST_ID_LENGTH,
  ExternalMcpBotBindingId,
  ExternalMcpIntegrationId,
} from "./externalMcp";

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
  // DEC-22: a human decision forwarded to agentes.chat. Carries `decisionId` only; the bot
  // reads the question with `synara_get_decision`, so no decision text enters the envelope.
  "decision-requested",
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
  decisionId: Schema.optional(DecisionId),
  occurredAt: IsoDateTime,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpPushEnvelope = typeof ExternalMcpPushEnvelope.Type;

export const ExternalMcpAckInput = Schema.Struct({
  deliveryIds: Schema.Array(ExternalMcpPushDeliveryId)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(EXTERNAL_MCP_PUSH_MAX_ACK_IDS)),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpAckInput = typeof ExternalMcpAckInput.Type;

// Owner-only push destination management (BOT-37). The webhook URL and the signing secret
// are credentials: they appear only in create/rotate inputs and never in any output.
export const EXTERNAL_MCP_PUSH_MAX_URL_LENGTH = 2048;
export const EXTERNAL_MCP_PUSH_MIN_SECRET_LENGTH = 16;
export const EXTERNAL_MCP_PUSH_MAX_SECRET_LENGTH = 1024;
export const EXTERNAL_MCP_PUSH_MAX_PROJECT_IDS = 200;

export const ExternalMcpPushDestinationId = boundedTrimmedNonEmptyString(256);
export type ExternalMcpPushDestinationId = typeof ExternalMcpPushDestinationId.Type;

export const ExternalMcpPushOriginFilter = Schema.Literal("own-threads");
export type ExternalMcpPushOriginFilter = typeof ExternalMcpPushOriginFilter.Type;

export const ExternalMcpPushDestinationStatus = Schema.Literals(["active", "needs-reconfigure"]);
export type ExternalMcpPushDestinationStatus = typeof ExternalMcpPushDestinationStatus.Type;

export const ExternalMcpPushDestination = Schema.Struct({
  destinationId: ExternalMcpPushDestinationId,
  integrationId: ExternalMcpIntegrationId,
  projectIds: Schema.Array(ProjectId),
  originFilter: ExternalMcpPushOriginFilter,
  status: ExternalMcpPushDestinationStatus,
  bindingId: Schema.NullOr(ExternalMcpBotBindingId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpPushDestination = typeof ExternalMcpPushDestination.Type;

const PushSigningSecret = Schema.String.check(
  Schema.isMinLength(EXTERNAL_MCP_PUSH_MIN_SECRET_LENGTH),
).check(Schema.isMaxLength(EXTERNAL_MCP_PUSH_MAX_SECRET_LENGTH));

export const ExternalMcpListPushDestinationsInput = Schema.Struct({
  integrationId: Schema.optional(ExternalMcpIntegrationId),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpListPushDestinationsInput = typeof ExternalMcpListPushDestinationsInput.Type;

export const ExternalMcpCreatePushDestinationInput = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
  projectIds: Schema.Array(ProjectId)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(EXTERNAL_MCP_PUSH_MAX_PROJECT_IDS)),
  url: Schema.String.check(Schema.isMinLength(1)).check(
    Schema.isMaxLength(EXTERNAL_MCP_PUSH_MAX_URL_LENGTH),
  ),
  secret: PushSigningSecret,
  bindingId: Schema.optional(Schema.NullOr(ExternalMcpBotBindingId)),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpCreatePushDestinationInput =
  typeof ExternalMcpCreatePushDestinationInput.Type;

export const ExternalMcpRotatePushDestinationSecretInput = Schema.Struct({
  destinationId: ExternalMcpPushDestinationId,
  secret: PushSigningSecret,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpRotatePushDestinationSecretInput =
  typeof ExternalMcpRotatePushDestinationSecretInput.Type;

// Routes a destination to a bot binding of its integration, or back to the integration
// fallback with null (BOT-110). The server checks the binding covers a destination project.
export const ExternalMcpSetPushDestinationBindingInput = Schema.Struct({
  destinationId: ExternalMcpPushDestinationId,
  bindingId: Schema.NullOr(ExternalMcpBotBindingId),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpSetPushDestinationBindingInput =
  typeof ExternalMcpSetPushDestinationBindingInput.Type;

export const ExternalMcpPushDestinationRef = Schema.Struct({
  destinationId: ExternalMcpPushDestinationId,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpPushDestinationRef = typeof ExternalMcpPushDestinationRef.Type;

export const ExternalMcpRemovePushDestinationResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type ExternalMcpRemovePushDestinationResult =
  typeof ExternalMcpRemovePushDestinationResult.Type;

/** Outbox rows of one destination, by state. Counts only; never envelopes. */
export const ExternalMcpPushDeliveryCounts = Schema.Struct({
  pending: NonNegativeInt,
  sending: NonNegativeInt,
  received: NonNegativeInt,
  done: NonNegativeInt,
  failed: NonNegativeInt,
  canceled: NonNegativeInt,
  expired: NonNegativeInt,
});
export type ExternalMcpPushDeliveryCounts = typeof ExternalMcpPushDeliveryCounts.Type;

export const ExternalMcpPushDeliveryStatus = Schema.Struct({
  destinationId: ExternalMcpPushDestinationId,
  status: ExternalMcpPushDestinationStatus,
  counts: ExternalMcpPushDeliveryCounts,
  /** Latest time a row reached `received` or `done`. */
  lastDeliveredAt: Schema.NullOr(IsoDateTime),
  /** Creation time of the oldest `pending` row. */
  oldestPendingAt: Schema.NullOr(IsoDateTime),
});
export type ExternalMcpPushDeliveryStatus = typeof ExternalMcpPushDeliveryStatus.Type;
