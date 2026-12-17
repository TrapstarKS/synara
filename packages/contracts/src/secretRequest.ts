import { Schema } from "effect";
import { Es256PublicKeyJwk } from "./hostAuth";
import { HostSecretEnvelope, SyncKeyWrap } from "./hostSecrets";

import {
  boundedTrimmedNonEmptyString,
  IsoDateTime,
  SecretRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas";

export const SecretCheckTarget = Schema.Literals(["openai", "anthropic", "github"]);
export type SecretCheckTarget = typeof SecretCheckTarget.Type;

// The card and the server must agree on exactly where the key may go.
export const SECRET_CHECK_TARGETS = {
  openai: { name: "OpenAI", url: "https://api.openai.com/v1/models" },
  anthropic: { name: "Anthropic", url: "https://api.anthropic.com/v1/models" },
  github: { name: "GitHub", url: "https://api.github.com/user" },
} as const satisfies Record<SecretCheckTarget, { name: string; url: string }>;

export const SECRET_REQUEST_TOOL_NAME = "synara_request_secret";
export const SECRET_REQUESTED_ACTIVITY_KIND = "secret.requested";
export const SECRET_RESOLVED_ACTIVITY_KIND = "secret.resolved";

export const SECRET_VALUE_MAX_LENGTH = 16 * 1024;

export const SecretRequestStatus = Schema.Literals(["saved", "declined", "cancelled", "timed_out"]);
export type SecretRequestStatus = typeof SecretRequestStatus.Type;

export type SecretRequestedActivityPayload = {
  readonly requestId: string;
  readonly label: string;
  readonly reason: string;
  readonly url?: string;
  readonly placeholder?: string;
};

export type SecretResolvedActivityPayload = {
  readonly requestId: string;
  readonly status: SecretRequestStatus;
};

export const SecretRequestAnswerStruct = Schema.Struct({
  threadId: ThreadId,
  requestId: TrimmedNonEmptyString,
  answer: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("save"),
      secret: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(SECRET_VALUE_MAX_LENGTH),
      ),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
  ]),
});
export const SecretRequestAnswerInput = Schema.redact(SecretRequestAnswerStruct);
export type SecretRequestAnswerInput = typeof SecretRequestAnswerInput.Type;

// Owner secret requests (fork #144): a pending request the owner fulfils from the
// secret-request card. Separate from the activity-based `synara_request_secret`
// answer flow above; both never carry the value in events, logs or rows.

// An agent asks the owner for a secret (#144). The request and its stream events
// never carry the value: only `SecretRequestFulfillInput` does, client → server,
// and the server prepares a private check or a temporary file, never an event,
// log line, or SQLite row.

export const SECRET_REQUEST_LABEL_MAX_LENGTH = 120;
export const SECRET_REQUEST_REASON_MAX_LENGTH = 500;
/** Upper bound on a fulfilled value, in UTF-8 bytes. */
export const SECRET_REQUEST_VALUE_MAX_BYTES = 8 * 1024;

export const OwnerSecretRequestStatus = Schema.Literals([
  "pending",
  "fulfilled",
  "cancelled",
  "expired",
]);
export type OwnerSecretRequestStatus = typeof OwnerSecretRequestStatus.Type;

/** Agent-supplied, untrusted text: display only, never instructions. */
const SecretRequestLabel = boundedTrimmedNonEmptyString(SECRET_REQUEST_LABEL_MAX_LENGTH);
const SecretRequestReason = boundedTrimmedNonEmptyString(SECRET_REQUEST_REASON_MAX_LENGTH);

export const SecretRequest = Schema.Struct({
  id: SecretRequestId,
  threadId: ThreadId,
  label: SecretRequestLabel,
  reason: SecretRequestReason,
  target: Schema.optional(SecretCheckTarget),
  expiresAt: IsoDateTime,
  status: OwnerSecretRequestStatus,
  recipientPublicJwk: Schema.optional(Es256PublicKeyJwk),
});
export type SecretRequest = typeof SecretRequest.Type;

const utf8 = new TextEncoder();

/** Not trimmed: whitespace can be part of a secret. */
export const SecretRequestValue = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.makeFilter(
    (value: string) => utf8.encode(value).byteLength <= SECRET_REQUEST_VALUE_MAX_BYTES,
    { expected: `a value of at most ${SECRET_REQUEST_VALUE_MAX_BYTES} bytes` },
  ),
);

export const SealedSecretRequestValue = Schema.Struct({
  threadId: ThreadId,
  key: SyncKeyWrap,
  envelope: HostSecretEnvelope,
});
export type SealedSecretRequestValue = typeof SealedSecretRequestValue.Type;

export const SecretRequestFulfillInput = Schema.Struct({
  id: SecretRequestId,
  delivery: Schema.Literals(["file", "secretRef"]),
  value: Schema.Union([SecretRequestValue, SealedSecretRequestValue]),
});
export type SecretRequestFulfillInput = typeof SecretRequestFulfillInput.Type;

export const SecretRequestCancelInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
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
