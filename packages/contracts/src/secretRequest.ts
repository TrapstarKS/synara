import { Schema } from "effect";

import {
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  SecretRequestId,
  ThreadId,
} from "./baseSchemas";

// An agent asks the owner for a secret (#144). The request and its stream events
// never carry the value: only `SecretRequestFulfillInput` does, client → server,
// and the server hands it to the agent as a temporary file, never as an event,
// log line, or SQLite row.

export const SECRET_REQUEST_LABEL_MAX_LENGTH = 120;
export const SECRET_REQUEST_REASON_MAX_LENGTH = 500;
/** Upper bound on a fulfilled value, in UTF-8 bytes. */
export const SECRET_REQUEST_VALUE_MAX_BYTES = 8 * 1024;

export const SecretRequestStatus = Schema.Literals([
  "pending",
  "fulfilled",
  "cancelled",
  "expired",
]);
export type SecretRequestStatus = typeof SecretRequestStatus.Type;

/** Agent-supplied, untrusted text: display only, never instructions. */
const SecretRequestLabel = boundedTrimmedNonEmptyString(SECRET_REQUEST_LABEL_MAX_LENGTH);
const SecretRequestReason = boundedTrimmedNonEmptyString(SECRET_REQUEST_REASON_MAX_LENGTH);

export const SecretRequest = Schema.Struct({
  id: SecretRequestId,
  threadId: ThreadId,
  label: SecretRequestLabel,
  reason: SecretRequestReason,
  expiresAt: IsoDateTime,
  status: SecretRequestStatus,
});
export type SecretRequest = typeof SecretRequest.Type;

const utf8 = new TextEncoder();

/** Not trimmed: whitespace can be part of a secret. */
const SecretValue = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.makeFilter(
    (value: string) => utf8.encode(value).byteLength <= SECRET_REQUEST_VALUE_MAX_BYTES,
    { expected: `a value of at most ${SECRET_REQUEST_VALUE_MAX_BYTES} bytes` },
  ),
);

export const SecretRequestFulfillInput = Schema.Struct({
  id: SecretRequestId,
  value: SecretValue,
});
export type SecretRequestFulfillInput = typeof SecretRequestFulfillInput.Type;

export const SecretRequestCancelInput = Schema.Struct({
  id: SecretRequestId,
});
export type SecretRequestCancelInput = typeof SecretRequestCancelInput.Type;

export const SecretRequestStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    requests: Schema.Array(SecretRequest),
  }),
  Schema.Struct({
    type: Schema.Literal("secretRequest.updated"),
    request: SecretRequest,
  }),
]);
export type SecretRequestStreamEvent = typeof SecretRequestStreamEvent.Type;
