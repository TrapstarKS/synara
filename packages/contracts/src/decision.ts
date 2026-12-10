import { Schema } from "effect";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  boundedTrimmedNonEmptyString,
} from "./baseSchemas";
import { utf8ByteLength } from "./browserAutomationBounds";

// Typed decisions an agent can delegate to a registered resolver. Resolver
// answers are untrusted data: every field here is decoded before it reaches an
// agent, and nothing in a decision grants a permission. No schema in this file
// carries a secret; resolver credentials live only in the server secret store.

const closed = { parseOptions: { onExcessProperty: "error" } } as const;

const unique = (values: ReadonlyArray<string>) => new Set(values).size === values.length;

export const DecisionId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("DecisionId"),
);
export type DecisionId = typeof DecisionId.Type;
export const DecisionResolverId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("DecisionResolverId"),
);
export type DecisionResolverId = typeof DecisionResolverId.Type;

export const DecisionOptionId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/),
  Schema.isMaxLength(64),
);
export type DecisionOptionId = typeof DecisionOptionId.Type;

export const DecisionOption = Schema.Struct({
  id: DecisionOptionId,
  label: boundedTrimmedNonEmptyString(200),
  description: Schema.optional(boundedTrimmedNonEmptyString(1_000)),
  // The sentence a calibrated judge (Jev) uses to score this option.
  criteria: Schema.optional(boundedTrimmedNonEmptyString(1_000)),
}).annotate(closed);
export type DecisionOption = typeof DecisionOption.Type;

const decisionOptions = (max: number) =>
  Schema.Array(DecisionOption).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(max),
    Schema.makeFilter((options: ReadonlyArray<DecisionOption>) =>
      unique(options.map((option) => option.id)),
    ),
  );

export const DecisionType = Schema.Literals([
  "single_choice",
  "multi_choice",
  "boolean",
  "scale",
  "percent",
  "weighted_split",
  "ranking",
  "number",
  "structured",
]);
export type DecisionType = typeof DecisionType.Type;

// --- Restricted JSON Schema for `structured` decisions ---------------------

const STRUCTURED_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);
const STRUCTURED_KEYWORDS = new Set([
  "type",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
]);
export const DECISION_STRUCTURED_MAX_DEPTH = 5;
export const DECISION_STRUCTURED_MAX_BYTES = 8_192;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Accepts the JSON Schema subset every adapter can enforce: object, array,
 * string, number, integer, boolean and enum, nested at most five levels.
 * Unknown keywords (`$ref`, `oneOf`, `pattern`, ...) are rejected rather than
 * ignored, so a schema never promises a constraint no adapter checks.
 */
export const isDecisionStructuredSchema = (value: unknown, depth = 1): boolean => {
  if (!isPlainObject(value) || depth > DECISION_STRUCTURED_MAX_DEPTH) return false;
  if (!Object.keys(value).every((key) => STRUCTURED_KEYWORDS.has(key))) return false;
  if ("description" in value && typeof value.description !== "string") return false;
  if ("enum" in value) {
    const values = value.enum;
    return (
      Array.isArray(values) &&
      values.length > 0 &&
      values.every((item) => ["string", "number", "boolean"].includes(typeof item)) &&
      (value.type === undefined || STRUCTURED_TYPES.has(value.type as string))
    );
  }
  if (typeof value.type !== "string" || !STRUCTURED_TYPES.has(value.type)) return false;
  for (const key of ["minimum", "maximum"] as const) {
    if (key in value && !Number.isFinite(value[key])) return false;
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (key in value && !(Number.isInteger(value[key]) && (value[key] as number) >= 0)) {
      return false;
    }
  }
  switch (value.type) {
    case "object": {
      const properties = value.properties ?? {};
      if (!isPlainObject(properties)) return false;
      if ("additionalProperties" in value && value.additionalProperties !== false) return false;
      const required = value.required ?? [];
      if (
        !Array.isArray(required) ||
        !required.every((key) => typeof key === "string" && key in properties)
      ) {
        return false;
      }
      return Object.values(properties).every((child) =>
        isDecisionStructuredSchema(child, depth + 1),
      );
    }
    case "array":
      return isDecisionStructuredSchema(value.items, depth + 1);
    default:
      return !("properties" in value || "items" in value || "required" in value);
  }
};

export const DecisionStructuredSchema = Schema.Json.check(
  Schema.makeFilter(
    (value: Schema.Json) =>
      utf8ByteLength(JSON.stringify(value)) <= DECISION_STRUCTURED_MAX_BYTES &&
      isDecisionStructuredSchema(value),
  ),
);
export type DecisionStructuredSchema = typeof DecisionStructuredSchema.Type;

// --- Specs -----------------------------------------------------------------

export const DECISION_NUMBER_MAX_STEPS = 10_000;

export const DecisionSpec = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("single_choice"),
    options: decisionOptions(20),
    allowOther: Schema.optional(Schema.Boolean),
  }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("multi_choice"),
    options: decisionOptions(20),
    min: Schema.optional(NonNegativeInt),
    max: Schema.optional(NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1))),
  })
    .check(
      Schema.makeFilter(
        ({ options, min = 0, max = options.length }) => min <= max && max <= options.length,
      ),
    )
    .annotate(closed),
  Schema.Struct({
    type: Schema.Literal("boolean"),
    trueCriteria: boundedTrimmedNonEmptyString(1_000),
    falseCriteria: boundedTrimmedNonEmptyString(1_000),
  }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("scale"),
    levels: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 11 })),
  }).annotate(closed),
  Schema.Struct({ type: Schema.Literal("percent") }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("weighted_split"),
    options: decisionOptions(12),
  }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("ranking"),
    options: decisionOptions(12),
  }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("number"),
    min: Schema.Finite,
    max: Schema.Finite,
    step: Schema.Finite.check(Schema.isGreaterThan(0)),
    unit: Schema.optional(boundedTrimmedNonEmptyString(32)),
  })
    .check(
      Schema.makeFilter(
        ({ min, max, step }) => min < max && (max - min) / step <= DECISION_NUMBER_MAX_STEPS,
      ),
    )
    .annotate(closed),
  Schema.Struct({
    type: Schema.Literal("structured"),
    jsonSchema: DecisionStructuredSchema,
  }).annotate(closed),
]);
export type DecisionSpec = typeof DecisionSpec.Type;

// --- Values ----------------------------------------------------------------
// A value is checked here in isolation; matching it against its spec (option
// ids, level range, step, structured schema) is `normalizeAnswer` in
// `@synara/shared/decisions`.

export const DecisionValue = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("single_choice"),
    optionId: Schema.optional(DecisionOptionId),
    other: Schema.optional(boundedTrimmedNonEmptyString(1_000)),
  })
    .check(
      Schema.makeFilter(
        ({ optionId, other }) => (optionId === undefined) !== (other === undefined),
      ),
    )
    .annotate(closed),
  Schema.Struct({
    type: Schema.Literal("multi_choice"),
    optionIds: Schema.Array(DecisionOptionId).check(
      Schema.isMaxLength(20),
      Schema.makeFilter(unique),
    ),
  }).annotate(closed),
  Schema.Struct({ type: Schema.Literal("boolean"), value: Schema.Boolean }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("scale"),
    level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 11 })),
  }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("percent"),
    value: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("weighted_split"),
    weights: Schema.Record(
      DecisionOptionId,
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    ).check(
      Schema.isMinProperties(2),
      Schema.isMaxProperties(12),
      Schema.makeFilter(
        (weights: Readonly<Record<string, number>>) =>
          Object.values(weights).reduce((sum, weight) => sum + weight, 0) === 100,
      ),
    ),
  }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("ranking"),
    order: Schema.Array(DecisionOptionId).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(12),
      Schema.makeFilter(unique),
    ),
  }).annotate(closed),
  Schema.Struct({ type: Schema.Literal("number"), value: Schema.Finite }).annotate(closed),
  Schema.Struct({
    type: Schema.Literal("structured"),
    value: Schema.Json.check(
      Schema.makeFilter(
        (value: Schema.Json) =>
          utf8ByteLength(JSON.stringify(value)) <= DECISION_STRUCTURED_MAX_BYTES,
      ),
    ),
  }).annotate(closed),
]);
export type DecisionValue = typeof DecisionValue.Type;

// --- Request ---------------------------------------------------------------

export const DECISION_CONTEXT_MAX_CHARS = 8_000;

export const DecisionContext = Schema.Union([
  Schema.String.check(Schema.isMaxLength(DECISION_CONTEXT_MAX_CHARS)),
  Schema.Record(Schema.String, Schema.Json).check(
    Schema.makeFilter(
      (value: Readonly<Record<string, Schema.Json>>) =>
        JSON.stringify(value).length <= DECISION_CONTEXT_MAX_CHARS,
    ),
  ),
]);
export type DecisionContext = typeof DecisionContext.Type;

export const DecisionOnTimeout = Schema.Literals(["fallback", "recommendation", "fail"]);
export type DecisionOnTimeout = typeof DecisionOnTimeout.Type;

export const DecisionConfidence = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const DecisionRequestInput = Schema.Struct({
  question: boundedTrimmedNonEmptyString(2_000),
  context: Schema.optional(DecisionContext),
  spec: DecisionSpec,
  resolverId: Schema.optional(Schema.Union([Schema.Literal("auto"), DecisionResolverId])),
  recommendation: Schema.optional(DecisionValue),
  why: Schema.optional(boundedTrimmedNonEmptyString(2_000)),
  minConfidence: Schema.optional(DecisionConfidence),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 60_000 })),
  ),
  // Absent means "fallback"; the resolution engine applies the default.
  onTimeout: Schema.optional(DecisionOnTimeout),
  idempotencyKey: Schema.optional(boundedTrimmedNonEmptyString(128)),
})
  .check(
    Schema.makeFilter(
      ({ spec, recommendation, onTimeout }) =>
        (recommendation === undefined || recommendation.type === spec.type) &&
        (onTimeout !== "recommendation" || recommendation !== undefined),
    ),
  )
  .annotate(closed);
export type DecisionRequestInput = typeof DecisionRequestInput.Type;

// --- Resolvers -------------------------------------------------------------

export const DecisionResolverKind = Schema.Literals([
  "jev",
  "openai",
  "custom-http",
  "rule",
  "human",
]);
export type DecisionResolverKind = typeof DecisionResolverKind.Type;

export const DecisionErrorCode = Schema.Literals([
  "no_resolver",
  "not_granted",
  "unsupported_type",
  "invalid_answer",
  "budget_exceeded",
  "rate_limited",
  "timeout",
  "resolver_down",
]);
export type DecisionErrorCode = typeof DecisionErrorCode.Type;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const httpUrl = (allowLoopbackHttp: boolean) =>
  Schema.String.check(
    Schema.isMaxLength(2_048),
    Schema.makeFilter((value: string) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      if (url.username || url.password) return false;
      return (
        url.protocol === "https:" ||
        (allowLoopbackHttp && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
      );
    }),
  );

export const DECISION_FORWARD_AGENTES_CHAT = "agentes-chat" as const;

/**
 * DEC-21: the project thread where the owner answers the human card of a decision a bound
 * bot asked. A bot has no thread; without an entry for its project nobody sees a card and
 * `onTimeout` settles the decision.
 */
export const DecisionBotCardThread = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
}).annotate(closed);
export type DecisionBotCardThread = typeof DecisionBotCardThread.Type;

const UsdPerMillionTokens = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const DecisionResolverConfig = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("jev"),
    // `experiential` is Experiential Labs' gateway (`/v1/systemone`), which serves Jev and Clef.
    via: Schema.Literals(["typesafe", "openrouter", "experiential"]),
    model: boundedTrimmedNonEmptyString(128),
  }).annotate(closed),
  Schema.Struct({
    kind: Schema.Literal("openai"),
    // Which OpenAI API answers. `decisions` is `POST /v1/decisions`; absent means `responses`
    // (the Responses API with a JSON Schema), which is what resolvers saved earlier use.
    api: Schema.optional(Schema.Literals(["decisions", "responses"])),
    model: boundedTrimmedNonEmptyString(128),
    pricePerMInput: UsdPerMillionTokens,
    pricePerMOutput: UsdPerMillionTokens,
    // Defaults to https://api.openai.com/v1.
    baseUrl: Schema.optional(httpUrl(false)),
  }).annotate(closed),
  Schema.Struct({
    kind: Schema.Literal("custom-http"),
    // Plain http only for loopback; anything off-host must be https.
    url: httpUrl(true),
  }).annotate(closed),
  Schema.Struct({
    kind: Schema.Literal("rule"),
    // "random": a fresh seed per decision. "fixed": `seed` makes results reproducible.
    seedMode: Schema.Literals(["random", "fixed"]),
    seed: Schema.optional(boundedTrimmedNonEmptyString(128)),
  })
    .check(Schema.makeFilter(({ seedMode, seed }) => seedMode === "random" || seed !== undefined))
    .annotate(closed),
  Schema.Struct({
    kind: Schema.Literal("human"),
    // DEC-22: also notify the bound agentes.chat bots of the project (push destination of a
    // binding with the `decisions` grant). The first answer, here or there, wins.
    forward: Schema.optional(Schema.Literal(DECISION_FORWARD_AGENTES_CHAT)),
    // DEC-21: per project, the thread that shows the card of a bot's decision.
    botCardThreads: Schema.optional(
      Schema.Array(DecisionBotCardThread).check(
        Schema.isMaxLength(200),
        Schema.makeFilter((entries) => unique(entries.map((entry) => entry.projectId))),
      ),
    ),
  }).annotate(closed),
]);
export type DecisionResolverConfig = typeof DecisionResolverConfig.Type;

/** The owner-chosen card thread for bot decisions in `projectId`, if any (DEC-21). */
export const decisionBotCardThreadOf = (
  config: DecisionResolverConfig,
  projectId: string,
): string | null =>
  config.kind === "human"
    ? (config.botCardThreads?.find((entry) => entry.projectId === projectId)?.threadId ?? null)
    : null;

export const DecisionResolverRole = Schema.Literals(["coordinator", "worker", "solo"]);
export type DecisionResolverRole = typeof DecisionResolverRole.Type;

// A resolver serves every project. `projectIds` is a legacy field: rows and clients from
// before that change may still carry it, and the server ignores it.
const LegacyDecisionResolverProjectIds = Schema.optional(
  Schema.Array(ProjectId).check(Schema.isMaxLength(200), Schema.makeFilter(unique)),
);

export const DecisionResolverGrant = Schema.Struct({
  projectIds: LegacyDecisionResolverProjectIds,
  roles: Schema.Array(DecisionResolverRole).check(Schema.isMinLength(1), Schema.makeFilter(unique)),
  bots: Schema.Literals(["none", "bound"]),
}).annotate(closed);
export type DecisionResolverGrant = typeof DecisionResolverGrant.Type;

export const DecisionResolverState = Schema.Literals(["unchecked", "ready", "invalid"]);
export type DecisionResolverState = typeof DecisionResolverState.Type;

export const DecisionResolver = Schema.Struct({
  resolverId: DecisionResolverId,
  name: boundedTrimmedNonEmptyString(80),
  kind: DecisionResolverKind,
  config: DecisionResolverConfig,
  grant: DecisionResolverGrant,
  enabled: Schema.Boolean,
  monthlyCapUsd: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  // Last four characters of the stored secret, for display only.
  secretHint: Schema.optional(Schema.String.check(Schema.isLengthBetween(4, 4))),
  state: DecisionResolverState,
})
  .check(Schema.makeFilter(({ kind, config }) => kind === config.kind))
  .annotate(closed);
export type DecisionResolver = typeof DecisionResolver.Type;

// --- Result and audit ------------------------------------------------------

export const DecisionStatus = Schema.Literals([
  "resolved",
  "pending",
  "provisional",
  "failed",
  "expired",
]);
export type DecisionStatus = typeof DecisionStatus.Type;

export const DecisionResolvedBy = Schema.Struct({
  kind: DecisionResolverKind,
  resolverId: DecisionResolverId,
  model: Schema.optional(boundedTrimmedNonEmptyString(128)),
});
export type DecisionResolvedBy = typeof DecisionResolvedBy.Type;

export const DecisionResult = Schema.Struct({
  decisionId: DecisionId,
  status: DecisionStatus,
  value: Schema.optional(DecisionValue),
  // Keyed by option id, "true"/"false", or scale level, as the resolver reports it.
  probabilities: Schema.optional(
    Schema.Record(Schema.String.check(Schema.isMaxLength(64)), DecisionConfidence).check(
      Schema.isMaxProperties(32),
    ),
  ),
  confidence: Schema.optional(DecisionConfidence),
  resolvedBy: DecisionResolvedBy,
  rationale: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
  error: Schema.optional(Schema.Struct({ code: DecisionErrorCode })),
})
  .check(
    Schema.makeFilter(
      ({ status, value, error }) =>
        (status !== "resolved" && status !== "provisional") ||
        (value !== undefined && error === undefined),
    ),
    Schema.makeFilter(({ status, error }) => status !== "failed" || error !== undefined),
  )
  .annotate(closed);
export type DecisionResult = typeof DecisionResult.Type;

export const DecisionCallerKind = Schema.Literals(["agent", "bot"]);
export type DecisionCallerKind = typeof DecisionCallerKind.Type;

/** One audited decision. Holds a digest of the context, never the context itself. */
export const DecisionAuditRecord = Schema.Struct({
  decisionId: DecisionId,
  projectId: ProjectId,
  callerKind: DecisionCallerKind,
  callerThreadId: Schema.optional(ThreadId),
  // Transcript message that carries a human decision card, when there is one.
  messageId: Schema.optional(MessageId),
  resolverId: DecisionResolverId,
  type: DecisionType,
  question: TrimmedNonEmptyString,
  contextDigest: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  status: DecisionStatus,
  value: Schema.optional(DecisionValue),
  probabilities: DecisionResult.fields.probabilities,
  confidence: Schema.optional(DecisionConfidence),
  resolvedBy: Schema.optional(DecisionResolvedBy),
  errorCode: Schema.optional(DecisionErrorCode),
  costNanoUsd: NonNegativeInt,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  idempotencyKey: Schema.optional(TrimmedNonEmptyString),
  deadlineAt: IsoDateTime,
  createdAt: IsoDateTime,
  resolvedAt: Schema.optional(IsoDateTime),
});
export type DecisionAuditRecord = typeof DecisionAuditRecord.Type;

// --- Owner RPCs (DEC-17) ---------------------------------------------------
// Owner-only. No payload or result here carries a stored secret: a secret only
// goes in (`saveResolver.secret`), and the one generated custom-http HMAC
// secret comes back once, in the `saveResolver` result that created it.

export const DECISION_RPC_ERROR_CODES = [
  "not_found",
  "invalid_input",
  "invalid_answer",
  "already_resolved",
  "expired",
  "rate_limited",
] as const;
export const DecisionRpcErrorCode = Schema.Literals(DECISION_RPC_ERROR_CODES);
export type DecisionRpcErrorCode = typeof DecisionRpcErrorCode.Type;

/** A resolver as the owner sees it: no secret, only `secretHint`. */
export const DecisionResolverView = Schema.Struct({
  ...DecisionResolver.fields,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
})
  .check(Schema.makeFilter(({ kind, config }) => kind === config.kind))
  .annotate(closed);
export type DecisionResolverView = typeof DecisionResolverView.Type;

/** A resolver's spend and decision count since the start of the current UTC month. */
export const DecisionResolverMonthUsage = Schema.Struct({
  resolverId: DecisionResolverId,
  costNanoUsd: NonNegativeInt,
  count: NonNegativeInt,
});
export type DecisionResolverMonthUsage = typeof DecisionResolverMonthUsage.Type;

export const DecisionsListResolversResult = Schema.Struct({
  resolvers: Schema.Array(DecisionResolverView),
  // Only resolvers with requests this month appear; absent means none.
  monthUsage: Schema.optional(Schema.Array(DecisionResolverMonthUsage)),
});
export type DecisionsListResolversResult = typeof DecisionsListResolversResult.Type;

export const DecisionsSaveResolverInput = Schema.Struct({
  // Absent creates a resolver; present updates it (its kind cannot change).
  resolverId: Schema.optional(DecisionResolverId),
  name: Schema.optional(boundedTrimmedNonEmptyString(80)),
  config: Schema.optional(DecisionResolverConfig),
  // On create, an absent grant, roles or bots default to every agent role and no bots.
  grant: Schema.optional(
    Schema.Struct({
      projectIds: LegacyDecisionResolverProjectIds,
      roles: Schema.optional(DecisionResolverGrant.fields.roles),
      bots: Schema.optional(DecisionResolverGrant.fields.bots),
    }).annotate(closed),
  ),
  enabled: Schema.optional(Schema.Boolean),
  // null clears the cap on update.
  monthlyCapUsd: Schema.optional(
    Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  // Write-only. Left unchecked here so a decode error never quotes it; the
  // server validates its shape and never echoes it.
  secret: Schema.optional(Schema.String),
}).annotate(closed);
export type DecisionsSaveResolverInput = typeof DecisionsSaveResolverInput.Type;

export const DecisionsSaveResolverResult = Schema.Struct({
  resolver: DecisionResolverView,
  // Generated custom-http HMAC secret, present only on the create that made it.
  generatedSecret: Schema.optional(Schema.String),
});
export type DecisionsSaveResolverResult = typeof DecisionsSaveResolverResult.Type;

export const DecisionsResolverIdInput = Schema.Struct({
  resolverId: DecisionResolverId,
}).annotate(closed);
export type DecisionsResolverIdInput = typeof DecisionsResolverIdInput.Type;

export const DecisionsCheckResolverResult = Schema.Struct({
  outcome: Schema.Literals(["ready", "invalid", "unreachable"]),
  resolver: DecisionResolverView,
});
export type DecisionsCheckResolverResult = typeof DecisionsCheckResolverResult.Type;

export const DecisionsRemoveResolverResult = Schema.Struct({ removed: Schema.Boolean });
export type DecisionsRemoveResolverResult = typeof DecisionsRemoveResolverResult.Type;

export const DecisionRequestCursor = Schema.Struct({
  createdAt: IsoDateTime,
  decisionId: DecisionId,
}).annotate(closed);
export type DecisionRequestCursor = typeof DecisionRequestCursor.Type;

export const DecisionsListRequestsInput = Schema.Struct({
  projectId: ProjectId,
  cursor: Schema.optional(DecisionRequestCursor),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
}).annotate(closed);
export type DecisionsListRequestsInput = typeof DecisionsListRequestsInput.Type;

export const DecisionsListRequestsResult = Schema.Struct({
  items: Schema.Array(DecisionAuditRecord),
  nextCursor: Schema.NullOr(DecisionRequestCursor),
});
export type DecisionsListRequestsResult = typeof DecisionsListRequestsResult.Type;

/** The owner's answer to a pending (or provisional) decision, checked against its spec. */
export const DecisionsResolveInput = Schema.Struct({
  decisionId: DecisionId,
  value: DecisionValue,
}).annotate(closed);
export type DecisionsResolveInput = typeof DecisionsResolveInput.Type;

export const DecisionsResolveResult = Schema.Struct({ decision: DecisionAuditRecord });
export type DecisionsResolveResult = typeof DecisionsResolveResult.Type;

// --- Transcript activities (DEC-19) ------------------------------------------
// A human decision card is a thread activity: `decision.requested` when the
// request reaches a person, `decision.settled` when it is answered or expires.
// The payloads carry what the asking agent wrote (untrusted, shown as text).

export const DECISION_REQUESTED_ACTIVITY_KIND = "decision.requested";
export const DECISION_SETTLED_ACTIVITY_KIND = "decision.settled";
export const DECISION_CARD_CONTEXT_MAX_CHARS = 600;

export const DecisionRequestedActivityPayload = Schema.Struct({
  decisionId: DecisionId,
  question: TrimmedNonEmptyString,
  spec: DecisionSpec,
  context: Schema.optional(
    Schema.String.check(Schema.isMaxLength(DECISION_CARD_CONTEXT_MAX_CHARS)),
  ),
  recommendation: Schema.optional(DecisionValue),
  why: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  deadlineAt: IsoDateTime,
  // DEC-21: the bound bot's agent id when a bot, not this thread's agent, asked.
  requestedByBot: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type DecisionRequestedActivityPayload = typeof DecisionRequestedActivityPayload.Type;

export const DecisionSettledActivityPayload = Schema.Struct({
  decisionId: DecisionId,
  status: Schema.Literals(["resolved", "provisional", "failed", "expired"]),
  value: Schema.optional(DecisionValue),
  resolvedByKind: Schema.optional(DecisionResolverKind),
  // True when a provisional value is the agent's own recommendation.
  fromRecommendation: Schema.optional(Schema.Boolean),
});
export type DecisionSettledActivityPayload = typeof DecisionSettledActivityPayload.Type;
// --- External MCP (DEC-21, DEC-22) -----------------------------------------
// A bound agentes.chat bot reads a decision it asked or one forwarded to it, and
// answers a forwarded one for the owner. Same answer rules as `decisionsResolve`.

export const ExternalDecisionGetInput = Schema.Struct({
  decisionId: DecisionId,
  // DEC-21: a bot reading its own decision may name the project; another project reads
  // as missing.
  projectId: Schema.optional(ProjectId),
}).annotate(closed);
export type ExternalDecisionGetInput = typeof ExternalDecisionGetInput.Type;

export const ExternalDecisionResolveInput = Schema.Struct({
  decisionId: DecisionId,
  value: DecisionValue,
}).annotate(closed);
export type ExternalDecisionResolveInput = typeof ExternalDecisionResolveInput.Type;
