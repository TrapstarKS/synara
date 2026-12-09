import { Schema } from "effect";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas";
import { ClaudeAutoEffortSetting, ClaudeDefaultAutoCompactWindow } from "./settings";

export const ModelAutoRoutingSlot = Schema.Literals(["light", "standard", "heavy"]);
export type ModelAutoRoutingSlot = typeof ModelAutoRoutingSlot.Type;

// R1 explicit model request, R2 plan mode, R3 sticky, R4 heavy, R5 light, R6 default,
// R7 usage reserve, R8 context ceiling, R9 per-turn effort raise.
export const ModelAutoRoutingRuleId = Schema.Literals([
  "R1",
  "R2",
  "R3",
  "R4",
  "R5",
  "R6",
  "R7",
  "R8",
  "R9",
]);
export type ModelAutoRoutingRuleId = typeof ModelAutoRoutingRuleId.Type;

export const ModelAutoRoutingSource = Schema.Literals([
  "rules",
  "classifier",
  "fallback",
  "sticky",
]);
export type ModelAutoRoutingSource = typeof ModelAutoRoutingSource.Type;

export const ModelAutoRoutingRole = Schema.Literals([
  "main",
  "subagent",
  "hub-worker",
  "coordinator",
]);
export type ModelAutoRoutingRole = typeof ModelAutoRoutingRole.Type;

const Percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

const strict = { parseOptions: { onExcessProperty: "error" } } as const;

const ModelAutoRoutingUsage = Schema.Struct({
  remainingPercent: Schema.optionalKey(Percent),
  fresh: Schema.Boolean,
}).annotate(strict);

export const ModelAutoSubagentModelBinding = Schema.Literals([
  "pinned-subagent",
  "alias-only",
  "inherit",
]);
export type ModelAutoSubagentModelBinding = typeof ModelAutoSubagentModelBinding.Type;

// Payload of the `model.auto-routed` activity. Carries ids and numbers only,
// never prompt text, so it is safe to persist and show in the work log.
export const ModelAutoRoutedPayload = Schema.Struct({
  slot: ModelAutoRoutingSlot,
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  effort: ClaudeAutoEffortSetting,
  autoCompactWindow: ClaudeDefaultAutoCompactWindow,
  reasons: Schema.Array(ModelAutoRoutingRuleId),
  source: ModelAutoRoutingSource,
  confidence: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  role: ModelAutoRoutingRole,
  fromModel: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  /** Wall time of the optional classifier call (MOD-14), set whenever it ran. */
  classifierLatencyMs: Schema.optionalKey(NonNegativeInt),
  /** Subagent decisions (MOD-20): the Agent tool call that launched the child. */
  toolUseId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  /**
   * How a subagent decision reached the Agent tool: a pinned-version subagent
   * type, or only the family alias (the CLI resolves the exact version).
   */
  subagentModel: Schema.optionalKey(ModelAutoSubagentModelBinding),
  usage: ModelAutoRoutingUsage,
}).annotate(strict);
export type ModelAutoRoutedPayload = typeof ModelAutoRoutedPayload.Type;

// Server-internal context a Claude turn carries so the adapter can route Agent
// tool launches (`worker-auto`, or any unpinned launch while the parent is in
// Auto) inside the already validated pool. Never prompt text.
export const ClaudeAutoSubagentRouting = Schema.Struct({
  /** The parent turn itself runs in Claude Auto. */
  parentAuto: Schema.Boolean,
  slots: Schema.Array(
    Schema.Struct({
      slot: ModelAutoRoutingSlot,
      model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      effort: ClaudeAutoEffortSetting,
      maxEffort: ClaudeAutoEffortSetting,
    }).annotate(strict),
  ).check(Schema.isMaxLength(3)),
  usage: ModelAutoRoutingUsage,
  reservePercent: Percent,
  autoCompactWindow: ClaudeDefaultAutoCompactWindow,
}).annotate(strict);
export type ClaudeAutoSubagentRouting = typeof ClaudeAutoSubagentRouting.Type;
