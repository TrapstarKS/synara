import { Schema } from "effect";

import { IsoDateTime, MessageId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas";
import { ProviderKind, RuntimeMode } from "./orchestration";
import { ProviderInstanceId } from "./providerInstance";

export const EXTERNAL_MCP_AUDIENCE = "synara.external-mcp" as const;
export const EXTERNAL_MCP_MAX_PROMPT_CHARS = 100_000;
export const EXTERNAL_MCP_MAX_REQUEST_ID_LENGTH = 256;
export const EXTERNAL_MCP_DEFAULT_WAIT_MS = 30_000;
export const EXTERNAL_MCP_MAX_WAIT_MS = 60_000;
export const EXTERNAL_MCP_CREATE_TIMEOUT_MS = 10 * 60_000;
export const EXTERNAL_MCP_MAX_MESSAGE_CHARS = 10_000;

/**
 * `WsRpcError.code` when owner-only loopback features (external MCP, inbound
 * Bots push) are refused because of how the server is exposed. The code names
 * the reason only; the public URL or host never leaves the server.
 */
export const ExternalMcpLoopbackGateCode = Schema.Literals([
  "external-mcp-public-url",
  "external-mcp-non-loopback",
]);
export type ExternalMcpLoopbackGateCode = typeof ExternalMcpLoopbackGateCode.Type;

export const ExternalMcpCapability = Schema.Literals([
  "projects:read",
  "tasks:create",
  "tasks:wait",
  "tasks:read",
  "tasks:message",
  "tasks:read-project",
  "tasks:write",
  "automations:read",
  "automations:write",
  "runtime:local",
  "runtime:full-access",
  "computer:control",
  "changes:read",
  "activity:read",
  "memory:read",
  "memory:write",
  "library:read",
  "instructions:read",
  "events:ack",
  // Typed decisions through the owner's resolvers (DEC-21), and reading and answering
  // decisions forwarded to agentes.chat (DEC-22). A bound caller also needs the binding's
  // `decisions` grant.
  "decisions:use",
  // Hubs inside the granted projects: list and read a compact config (`hubs:read`); propose a
  // new hub or a hub change for the owner to accept in Synara (`hubs:write`). A bot never
  // applies a hub change itself.
  "hubs:read",
  "hubs:write",
]);
export type ExternalMcpCapability = typeof ExternalMcpCapability.Type;

/** Upper bound for a capability list: room for every capability plus future ones. */
export const EXTERNAL_MCP_MAX_CAPABILITIES = 32;

export const ExternalMcpClientKind = Schema.Literals([
  "codex",
  "claudeCode",
  "claudeDesktop",
  "other",
]);
export type ExternalMcpClientKind = typeof ExternalMcpClientKind.Type;

// all grants every current and future project; the effective project set is recomputed on every request.
export const ExternalMcpProjectScope = Schema.Literals(["all", "selected"]);
export type ExternalMcpProjectScope = typeof ExternalMcpProjectScope.Type;

export const ExternalMcpIntegrationId = TrimmedNonEmptyString;
export type ExternalMcpIntegrationId = typeof ExternalMcpIntegrationId.Type;

export const ExternalMcpProjectGrant = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
});
export type ExternalMcpProjectGrant = typeof ExternalMcpProjectGrant.Type;

export const ExternalMcpStdioConfiguration = Schema.Struct({
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type ExternalMcpStdioConfiguration = typeof ExternalMcpStdioConfiguration.Type;

export const ExternalMcpIntegration = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
  name: TrimmedNonEmptyString,
  audience: Schema.Literal(EXTERNAL_MCP_AUDIENCE),
  capabilities: Schema.Array(ExternalMcpCapability),
  projectScope: Schema.optional(ExternalMcpProjectScope).pipe(
    Schema.withDecodingDefault(() => "selected"),
  ),
  allowedProjects: Schema.Array(ExternalMcpProjectGrant),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  lastUsedAt: Schema.NullOr(IsoDateTime),
  pairedAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
  rateLimitPerMinute: Schema.Int,
  concurrencyLimit: Schema.Int,
  clientKind: ExternalMcpClientKind,
  stdio: ExternalMcpStdioConfiguration,
});
export type ExternalMcpIntegration = typeof ExternalMcpIntegration.Type;

export const ExternalMcpCreateIntegrationInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  projectScope: Schema.optional(ExternalMcpProjectScope),
  projectIds: Schema.optional(Schema.Array(ProjectId).check(Schema.isMaxLength(100))),
  capabilities: Schema.Array(ExternalMcpCapability)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(EXTERNAL_MCP_MAX_CAPABILITIES)),
  expiresInDays: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(365)),
  ),
  clientKind: Schema.optional(ExternalMcpClientKind),
});
export type ExternalMcpCreateIntegrationInput = typeof ExternalMcpCreateIntegrationInput.Type;

export const ExternalMcpCreateIntegrationResult = Schema.Struct({
  integration: ExternalMcpIntegration,
  pairingCode: TrimmedNonEmptyString,
  pairingExpiresAt: IsoDateTime,
  setupCommand: TrimmedNonEmptyString,
  stdio: ExternalMcpStdioConfiguration,
});
export type ExternalMcpCreateIntegrationResult = typeof ExternalMcpCreateIntegrationResult.Type;

export const ExternalMcpRevokeIntegrationInput = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
  // Recreation (BOT-05/BOT-115): move bindings, caller identity and its secret to this
  // active, paired integration before revoking the old one.
  replacedByIntegrationId: Schema.optional(ExternalMcpIntegrationId),
});
export type ExternalMcpRevokeIntegrationInput = typeof ExternalMcpRevokeIntegrationInput.Type;

// What the desktop's "Connect Synara" may request beyond D1 (BOT-115): the union of the
// integration's binding capabilities, used only when the caller identity is required.
export const ExternalMcpBotCapabilities = Schema.Struct({
  callerRequired: Schema.Boolean,
  unionCapabilities: Schema.Array(ExternalMcpCapability),
});
export type ExternalMcpBotCapabilities = typeof ExternalMcpBotCapabilities.Type;

export const ExternalMcpRefreshPairingInput = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
});
export type ExternalMcpRefreshPairingInput = typeof ExternalMcpRefreshPairingInput.Type;

export const ExternalMcpPairInput = Schema.Struct({
  pairingCode: TrimmedNonEmptyString,
  credential: TrimmedNonEmptyString,
});
export type ExternalMcpPairInput = typeof ExternalMcpPairInput.Type;

export const ExternalMcpPairResult = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
  name: TrimmedNonEmptyString,
  credential: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type ExternalMcpPairResult = typeof ExternalMcpPairResult.Type;

// D-117: a write that asks the bound agent to publish live. Requires the binding's `publish` grant
// and a verified requester on its allowlist; the server then prefixes its own authorization header.
export const ExternalMcpTaskIntent = Schema.Literals(["publish-live"]);
export type ExternalMcpTaskIntent = typeof ExternalMcpTaskIntent.Type;

export const ExternalMcpCreateTaskInput = Schema.Struct({
  requestId: TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_MCP_MAX_REQUEST_ID_LENGTH)),
  // BOT-98: projectId, provider and model may be omitted when the caller's bot binding (or the
  // project's default model) supplies them; the server refuses with project_required or
  // model_required otherwise.
  projectId: Schema.optional(ProjectId),
  provider: Schema.optional(ProviderKind),
  instanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_MCP_MAX_PROMPT_CHARS)),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  environment: Schema.optional(Schema.Literals(["local", "worktree"])),
  runtimeMode: Schema.optional(RuntimeMode),
  baseRef: Schema.optional(TrimmedNonEmptyString),
  enableComputerControl: Schema.optional(Schema.Boolean),
  intent: Schema.optional(ExternalMcpTaskIntent),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpCreateTaskInput = typeof ExternalMcpCreateTaskInput.Type;

export const EXTERNAL_MCP_MAX_THREAD_KEY_LENGTH = 40;

const isLineBreakOrControl = (char: string) => {
  const code = char.codePointAt(0)!;
  return code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029;
};

// BOT-99: the key names one thread of a bot binding (for example a release date). It is
// rendered into the binding's threadTitleTemplate, so it must stay on a single line.
export const ExternalMcpFindOrCreateThreadInput = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_MCP_MAX_THREAD_KEY_LENGTH)).check(
    Schema.makeFilter((key) => ![...key].some(isLineBreakOrControl), {
      message: "key must be a single line without control characters.",
    }),
  ),
  prompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_MCP_MAX_PROMPT_CHARS)),
  ),
  projectId: Schema.optional(ProjectId),
  // Only applies when the thread is created; the first message then goes through the same
  // publish-live authorization as synara_create_task (BOT-116).
  intent: Schema.optional(ExternalMcpTaskIntent),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpFindOrCreateThreadInput = typeof ExternalMcpFindOrCreateThreadInput.Type;

export const ExternalMcpSendMessageInput = Schema.Struct({
  threadId: ThreadId,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_MCP_MAX_PROMPT_CHARS)),
  requestId: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_MCP_MAX_REQUEST_ID_LENGTH)),
  ),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpSendMessageInput = typeof ExternalMcpSendMessageInput.Type;

export const ExternalMcpReadTaskInput = Schema.Struct({
  threadId: ThreadId,
  cursor: Schema.optional(Schema.String),
  messageLimit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(100)),
  ),
  maxMessageChars: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(50)).check(
      Schema.isLessThanOrEqualTo(EXTERNAL_MCP_MAX_MESSAGE_CHARS),
    ),
  ),
  messageIndex: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  messageOffsetChars: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  messageId: Schema.optional(MessageId),
  messageVersion: Schema.optional(TrimmedNonEmptyString),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpReadTaskInput = typeof ExternalMcpReadTaskInput.Type;

export const ExternalMcpWaitTaskInput = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  messageId: Schema.optional(MessageId),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(
      Schema.isLessThanOrEqualTo(EXTERNAL_MCP_MAX_WAIT_MS),
    ),
  ),
})
  .check(
    Schema.makeFilter((input) => input.runId === undefined || input.messageId === undefined, {
      message: "Pass either messageId or runId.",
    }),
  )
  .annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpWaitTaskInput = typeof ExternalMcpWaitTaskInput.Type;

// Signed `chat.agentes/caller` statement (ADR 0181, addendum of 2026-11-16).
// Extra claims are accepted on purpose: newer agentes.chat builds may add
// fields, and rejecting them would refuse every real statement.
export const ExternalMcpCallerClaims = Schema.Struct({
  iss: TrimmedNonEmptyString,
  aud: TrimmedNonEmptyString,
  org: TrimmedNonEmptyString,
  agent: TrimmedNonEmptyString,
  run: Schema.optional(TrimmedNonEmptyString),
  conn: TrimmedNonEmptyString,
  user: Schema.optional(TrimmedNonEmptyString),
  iat: Schema.Int,
  exp: Schema.Int,
  jti: TrimmedNonEmptyString,
  brain: Schema.optional(TrimmedNonEmptyString),
  provider: Schema.optional(TrimmedNonEmptyString),
  channel: Schema.optional(TrimmedNonEmptyString),
  thread: Schema.optional(TrimmedNonEmptyString),
});
export type ExternalMcpCallerClaims = typeof ExternalMcpCallerClaims.Type;

export const ExternalMcpCallerIdentityConfig = Schema.Struct({
  required: Schema.Boolean,
  issuer: TrimmedNonEmptyString,
  audience: TrimmedNonEmptyString,
  // The agentes.chat workspace (`orgId` saved by the desktop on connect).
  org: TrimmedNonEmptyString,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpCallerIdentityConfig = typeof ExternalMcpCallerIdentityConfig.Type;

export const ExternalMcpBotWriteGrant = Schema.Struct({
  state: Schema.Literals(["off", "on"]),
  expiresAt: Schema.NullOr(IsoDateTime),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpBotWriteGrant = typeof ExternalMcpBotWriteGrant.Type;

export const EXTERNAL_MCP_PUBLISH_ALLOWLIST_MAX = 20;

// D-117: `publish` gates `intent: "publish-live"`. Only agentes.chat users listed here (the
// verified `user` claim, ADR 0181) may ask a bound agent to publish live. Optional so bindings
// stored before BOT-116 keep decoding; absent means off.
export const ExternalMcpBotPublishGrant = Schema.Struct({
  ...ExternalMcpBotWriteGrant.fields,
  requesterAllowlist: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
    Schema.isMaxLength(EXTERNAL_MCP_PUBLISH_ALLOWLIST_MAX),
  ),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpBotPublishGrant = typeof ExternalMcpBotPublishGrant.Type;

export const ExternalMcpBotWriteGrants = Schema.Struct({
  tasks: ExternalMcpBotWriteGrant,
  interrupt: ExternalMcpBotWriteGrant,
  automations: ExternalMcpBotWriteGrant,
  memory: ExternalMcpBotWriteGrant,
  publish: Schema.optional(ExternalMcpBotPublishGrant),
  // Asking decisions in the bound project (DEC-21) and answering forwarded ones (DEC-22).
  // Optional so bindings stored before it keep decoding; absent means off.
  decisions: Schema.optional(ExternalMcpBotWriteGrant),
  // Creating and editing hubs with hubs:write. Optional so bindings stored before it keep
  // decoding; absent means off.
  hubs: Schema.optional(ExternalMcpBotWriteGrant),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpBotWriteGrants = typeof ExternalMcpBotWriteGrants.Type;

export const ExternalMcpBotBindingId = TrimmedNonEmptyString;
export type ExternalMcpBotBindingId = typeof ExternalMcpBotBindingId.Type;

export const ExternalMcpBotBindingDefaults = Schema.Struct({
  provider: Schema.optional(ProviderKind),
  instanceId: Schema.optional(ProviderInstanceId),
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  environment: Schema.optional(Schema.Literals(["local", "worktree"])),
  runtimeMode: Schema.optional(RuntimeMode),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpBotBindingDefaults = typeof ExternalMcpBotBindingDefaults.Type;

const ThreadTitleTemplate = TrimmedNonEmptyString.check(Schema.isMaxLength(120)).check(
  Schema.makeFilter((template) => template.includes("{key}"), {
    message: "threadTitleTemplate must contain {key}.",
  }),
);

// Fields an owner edits; the stored binding adds ids and timestamps.
const botBindingEditableFields = {
  integrationId: ExternalMcpIntegrationId,
  callerOrg: TrimmedNonEmptyString,
  callerAgentId: TrimmedNonEmptyString,
  agentLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  projectId: ProjectId,
  capabilities: Schema.Array(ExternalMcpCapability).check(
    Schema.isMaxLength(EXTERNAL_MCP_MAX_CAPABILITIES),
  ),
  writeGrants: ExternalMcpBotWriteGrants,
  runtimeCeiling: RuntimeMode,
  envCeiling: Schema.Literals(["local", "worktree"]),
  defaults: ExternalMcpBotBindingDefaults,
  threadTitleTemplate: ThreadTitleTemplate,
  docPaths: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(240))).check(
    Schema.isMaxLength(20),
  ),
  ownerNotes: Schema.String.check(Schema.isMaxLength(4096)),
};

export const ExternalMcpBotBinding = Schema.Struct({
  bindingId: ExternalMcpBotBindingId,
  ...botBindingEditableFields,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ExternalMcpBotBinding = typeof ExternalMcpBotBinding.Type;

// Without bindingId the server creates a binding; with it, it replaces that one.
export const ExternalMcpUpsertBotBindingInput = Schema.Struct({
  bindingId: Schema.optional(ExternalMcpBotBindingId),
  ...botBindingEditableFields,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpUpsertBotBindingInput = typeof ExternalMcpUpsertBotBindingInput.Type;

export const ExternalMcpRemoveBotBindingInput = Schema.Struct({
  bindingId: ExternalMcpBotBindingId,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpRemoveBotBindingInput = typeof ExternalMcpRemoveBotBindingInput.Type;

export const ExternalMcpListBotBindingsInput = Schema.Struct({
  integrationId: Schema.optional(ExternalMcpIntegrationId),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpListBotBindingsInput = typeof ExternalMcpListBotBindingsInput.Type;

export const ExternalMcpRemoveBotBindingResult = Schema.Struct({ removed: Schema.Boolean });
export type ExternalMcpRemoveBotBindingResult = typeof ExternalMcpRemoveBotBindingResult.Type;

// The caller secret is checked by the server (length, no commas or whitespace) and is never
// trimmed here: the HMAC key is the exact UTF-8 string the agentes.chat host holds.
const CallerSecretInput = Schema.String.check(Schema.isMaxLength(512));

export const ExternalMcpSetCallerIdentityInput = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
  required: Schema.Boolean,
  issuer: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  audience: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  org: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  // The secret already in the host's MCP_CALLER_IDENTITY; omit to have the server generate one.
  secret: Schema.optional(CallerSecretInput),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpSetCallerIdentityInput = typeof ExternalMcpSetCallerIdentityInput.Type;

// `generatedSecret` is present only when the server generated the secret, and only in this
// one response; nothing else returns it again.
export const ExternalMcpSetCallerIdentityResult = Schema.Struct({
  config: ExternalMcpCallerIdentityConfig,
  generatedSecret: Schema.optional(Schema.String),
});
export type ExternalMcpSetCallerIdentityResult = typeof ExternalMcpSetCallerIdentityResult.Type;

export const ExternalMcpRotateCallerSecretInput = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
  secret: Schema.optional(CallerSecretInput),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpRotateCallerSecretInput = typeof ExternalMcpRotateCallerSecretInput.Type;

export const ExternalMcpRotateCallerSecretResult = Schema.Struct({
  generatedSecret: Schema.optional(Schema.String),
});
export type ExternalMcpRotateCallerSecretResult = typeof ExternalMcpRotateCallerSecretResult.Type;

export const ExternalMcpDisableCallerIdentityInput = Schema.Struct({
  integrationId: ExternalMcpIntegrationId,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type ExternalMcpDisableCallerIdentityInput =
  typeof ExternalMcpDisableCallerIdentityInput.Type;

export const ExternalMcpDisableCallerIdentityResult = Schema.Struct({
  disabled: Schema.Boolean,
});
export type ExternalMcpDisableCallerIdentityResult =
  typeof ExternalMcpDisableCallerIdentityResult.Type;
