// FILE: ClaudeAutoModeSettings.tsx
// Purpose: "Auto mode" section inside the Claude agent row: the model, minimum effort and
//          effort cap of each Auto slot (Basic is optional), the usage reserve and what judges
//          a request the rules are unsure about (rules only, a slot's model, or a resolver).
// Layer: Settings UI
// Exports: ClaudeAutoModeSettings

import {
  CLAUDE_AUTO_EFFORT_OPTIONS,
  CLAUDE_AUTO_MODEL_SLUG,
  CLAUDE_AUTO_RESERVE_PERCENT_MAX,
  type ClaudeAutoEffort,
  type ClaudeAutoRoutingSettings,
} from "@synara/contracts";
import {
  getModelCapabilities,
  normalizeModelSlug,
  stripClaudeContextWindowSuffix,
} from "@synara/shared/model";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { type AppSettings, DEFAULT_CLAUDE_AUTO_ROUTING } from "~/appSettings";
import { useProviderModelCatalog } from "~/hooks/useProviderModelCatalog";
import { useTranslation } from "~/i18n";
import { decisionResolversQueryOptions } from "~/lib/serverReactQuery";

import { SelectItem } from "../../ui/select";
import { SettingResetButton, SettingsSelectControl } from "../SettingControls";

const CLAUDE_ONLY = ["claudeAgent"] as const;
const SLOTS = ["basic", "light", "standard", "heavy"] as const;
type Slot = (typeof SLOTS)[number];
type SlotSettings = NonNullable<ClaudeAutoRoutingSettings["slots"][Slot]>;
type JudgeMode = "rules" | "model" | "resolver";
const JUDGE_MODES = ["rules", "model", "resolver"] as const;
const JUDGE_MODE_LABEL_KEYS = {
  rules: "settings:providers_claudeAutoJudgeRules",
  model: "settings:providers_claudeAutoJudgeModel",
  resolver: "settings:providers_claudeAutoJudgeResolver",
} as const;
// Radix-style selects need a non-empty value for "no choice".
const UNSET = "__unset__";
// Basic starts at the cheapest effort a model offers; the owner raises it if wanted.
const BASIC_START = { effort: "low", maxEffort: "low" } as const satisfies Pick<
  SlotSettings,
  "effort" | "maxEffort"
>;
const RESERVE_STEPS = Array.from(
  { length: CLAUDE_AUTO_RESERVE_PERCENT_MAX / 10 + 1 },
  (_, index) => index * 10,
);
const SLOT_LABEL_KEYS = {
  basic: "settings:providers_claudeAutoSlotBasic",
  light: "settings:providers_claudeAutoSlotLight",
  standard: "settings:providers_claudeAutoSlotStandard",
  heavy: "settings:providers_claudeAutoSlotHeavy",
} as const;

const effortRank = (effort: ClaudeAutoEffort) => CLAUDE_AUTO_EFFORT_OPTIONS.indexOf(effort);

/** Effort levels Auto may use on a model: its API efforts minus `max` (D-166). Empty for Haiku. */
export function claudeAutoEffortOptions(
  model: string,
): { value: ClaudeAutoEffort; label: string }[] {
  return getModelCapabilities("claudeAgent", model).reasoningEffortLevels.flatMap((option) =>
    option.controlSource !== "prompt-prefix" &&
    option.controlSource !== "provider-setting" &&
    (CLAUDE_AUTO_EFFORT_OPTIONS as readonly string[]).includes(option.value)
      ? [{ value: option.value as ClaudeAutoEffort, label: option.label }]
      : [],
  );
}

/** Keeps effort and cap valid for a newly picked model and ordered (effort ≤ cap). */
function fitSlot(slot: SlotSettings): SlotSettings {
  const options = claudeAutoEffortOptions(slot.model).map((option) => option.value);
  if (options.length === 0) return slot;
  const fit = (effort: ClaudeAutoEffort, fallback: ClaudeAutoEffort) =>
    options.includes(effort) ? effort : fallback;
  const effort = fit(slot.effort, options[0]!);
  const maxEffort = fit(slot.maxEffort, options.at(-1)!);
  return effortRank(effort) > effortRank(maxEffort)
    ? { ...slot, effort, maxEffort: effort }
    : { ...slot, effort, maxEffort };
}

export function ClaudeAutoModeSettings(props: {
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
}) {
  const { t } = useTranslation();
  const { modelOptionsByProvider } = useProviderModelCatalog({
    selectedProvider: "claudeAgent",
    discoveryEnabled: true,
    prefetchProviders: CLAUDE_ONLY,
  });
  // Catalog plus account discovery, one entry per canonical slug, without Auto itself.
  const models = useMemo(() => {
    const bySlug = new Map<string, string>();
    for (const option of modelOptionsByProvider.claudeAgent) {
      const slug = stripClaudeContextWindowSuffix(
        normalizeModelSlug(option.slug, "claudeAgent") ?? option.slug,
      );
      if (slug !== CLAUDE_AUTO_MODEL_SLUG && !bySlug.has(slug)) bySlug.set(slug, option.name);
    }
    return bySlug;
  }, [modelOptionsByProvider.claudeAgent]);

  const routing = props.settings.claudeAutoRouting;
  const defaults = DEFAULT_CLAUDE_AUTO_ROUTING;
  const update = (next: Partial<ClaudeAutoRoutingSettings>) =>
    props.updateSettings({ claudeAutoRouting: { ...routing, ...next } });
  const setSlot = (slot: Slot, next: SlotSettings | undefined) => {
    const { basic: _basic, ...rest } = routing.slots;
    update({
      slots:
        slot === "basic"
          ? { ...rest, ...(next ? { basic: next } : {}) }
          : { ...routing.slots, [slot]: next },
    });
  };

  const judgeMode: JudgeMode = routing.classifier ? routing.judge : "rules";
  const setJudgeMode = (mode: JudgeMode) =>
    update(mode === "rules" ? { classifier: false } : { classifier: true, judge: mode });
  // The classifier may run on any slot that is set; Basic only once it has a model.
  const judgeSlots = SLOTS.filter((slot) => slot !== "basic" || routing.slots.basic);
  const resolversQuery = useQuery({
    ...decisionResolversQueryOptions({ enabled: judgeMode === "resolver" }),
    staleTime: 5_000,
  });
  const resolvers = (resolversQuery.data?.resolvers ?? []).filter(
    (resolver) => resolver.enabled && resolver.state !== "invalid",
  );

  const reserveLabel = t("settings:providers_claudeAutoReserve");
  const judgeLabel = t("settings:providers_claudeAutoClassifier");
  const judgeSlotLabel = t("settings:providers_claudeAutoJudgeSlot");
  const judgeResolverLabel = t("settings:providers_claudeAutoJudgeResolverLabel");

  return (
    <div className="space-y-2">
      <div className="space-y-0.5">
        <div className="text-ui leading-snug font-medium text-foreground">
          {t("settings:providers_claudeAutoMode")}
        </div>
        <div className="text-ui-sm leading-snug text-muted-foreground">
          {t("settings:providers_claudeAutoModeDescription")}
        </div>
      </div>
      {SLOTS.map((slot) => (
        <ClaudeAutoSlotRow
          key={slot}
          label={t(SLOT_LABEL_KEYS[slot])}
          value={routing.slots[slot]}
          defaultValue={defaults.slots[slot]}
          models={models}
          optional={slot === "basic"}
          onChange={(next) => setSlot(slot, next)}
        />
      ))}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="text-ui leading-snug text-foreground">{reserveLabel}</div>
          <div className="text-ui-sm leading-snug text-muted-foreground">
            {t("settings:providers_claudeAutoReserveDescription")}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {routing.reservePercent !== defaults.reservePercent ? (
            <SettingResetButton
              label={reserveLabel}
              onClick={() => update({ reservePercent: defaults.reservePercent })}
            />
          ) : null}
          <SettingsSelectControl
            value={String(routing.reservePercent)}
            onValueChange={(next) => update({ reservePercent: Number(next) })}
            ariaLabel={reserveLabel}
            valueContent={`${routing.reservePercent}%`}
          >
            {RESERVE_STEPS.map((step) => (
              <SelectItem hideIndicator key={step} value={String(step)}>
                {`${step}%`}
              </SelectItem>
            ))}
          </SettingsSelectControl>
        </div>
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="text-ui leading-snug text-foreground">{judgeLabel}</div>
          <div className="text-ui-sm leading-snug text-muted-foreground">
            {t("settings:providers_claudeAutoClassifierDescription")}
          </div>
        </div>
        <SettingsSelectControl
          value={judgeMode}
          onValueChange={(next) => setJudgeMode(next as JudgeMode)}
          ariaLabel={judgeLabel}
          valueContent={t(JUDGE_MODE_LABEL_KEYS[judgeMode])}
        >
          {JUDGE_MODES.map((mode) => (
            <SelectItem hideIndicator key={mode} value={mode}>
              {t(JUDGE_MODE_LABEL_KEYS[mode])}
            </SelectItem>
          ))}
        </SettingsSelectControl>
      </div>
      {judgeMode === "model" ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-ui leading-snug text-foreground">{judgeSlotLabel}</div>
            <div className="text-ui-sm leading-snug text-muted-foreground">
              {t("settings:providers_claudeAutoJudgeSlotDescription")}
            </div>
          </div>
          <SettingsSelectControl
            value={routing.judgeSlot}
            onValueChange={(next) => update({ judgeSlot: next as Slot })}
            ariaLabel={judgeSlotLabel}
            valueContent={t(SLOT_LABEL_KEYS[routing.judgeSlot])}
          >
            {judgeSlots.map((slot) => (
              <SelectItem hideIndicator key={slot} value={slot}>
                {t(SLOT_LABEL_KEYS[slot])}
              </SelectItem>
            ))}
          </SettingsSelectControl>
        </div>
      ) : null}
      {judgeMode === "resolver" ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-ui leading-snug text-foreground">{judgeResolverLabel}</div>
            <div className="text-ui-sm leading-snug text-muted-foreground">
              {resolvers.length > 0 || resolversQuery.isLoading
                ? t("settings:providers_claudeAutoJudgeResolverDescription")
                : t("settings:providers_claudeAutoJudgeResolverNone")}
            </div>
          </div>
          <SettingsSelectControl
            value={routing.judgeResolverId || UNSET}
            onValueChange={(next) => update({ judgeResolverId: next === UNSET ? "" : next })}
            ariaLabel={judgeResolverLabel}
            valueContent={
              resolvers.find((resolver) => resolver.resolverId === routing.judgeResolverId)?.name ??
              t("settings:providers_claudeAutoJudgeResolverDefault")
            }
          >
            <SelectItem hideIndicator value={UNSET}>
              {t("settings:providers_claudeAutoJudgeResolverDefault")}
            </SelectItem>
            {resolvers.map((resolver) => (
              <SelectItem hideIndicator key={resolver.resolverId} value={resolver.resolverId}>
                {resolver.name}
              </SelectItem>
            ))}
          </SettingsSelectControl>
        </div>
      ) : null}
    </div>
  );
}

function ClaudeAutoSlotRow(props: {
  label: string;
  /** Undefined only for an optional slot that is not set. */
  value: SlotSettings | undefined;
  /** What reset restores; undefined for an optional slot, whose default is "not used". */
  defaultValue: SlotSettings | undefined;
  models: ReadonlyMap<string, string>;
  optional?: boolean;
  onChange: (next: SlotSettings | undefined) => void;
}) {
  const { t } = useTranslation();
  const { value } = props;
  const modelLabel = t("settings:providers_claudeAutoSlotModel", { slot: props.label });
  if (!value) {
    // An unset optional slot is never routed to; picking a model sets it.
    return (
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-ui leading-snug text-foreground">{props.label}</span>
        <SettingsSelectControl
          value={UNSET}
          onValueChange={(model) =>
            model === UNSET ? undefined : props.onChange(fitSlot({ model, ...BASIC_START }))
          }
          ariaLabel={modelLabel}
          valueContent={t("settings:providers_claudeAutoSlotNotUsed")}
        >
          <SelectItem hideIndicator value={UNSET}>
            {t("settings:providers_claudeAutoSlotNotUsed")}
          </SelectItem>
          {[...props.models].map(([slug, name]) => (
            <SelectItem hideIndicator key={slug} value={slug}>
              {name}
            </SelectItem>
          ))}
        </SettingsSelectControl>
      </div>
    );
  }
  const modelName = props.models.get(value.model);
  const efforts = claudeAutoEffortOptions(value.model);
  const changed =
    props.defaultValue === undefined ||
    value.model !== props.defaultValue.model ||
    value.effort !== props.defaultValue.effort ||
    value.maxEffort !== props.defaultValue.maxEffort;
  const effortLabel = t("settings:providers_claudeAutoSlotEffort", { slot: props.label });
  const capLabel = t("settings:providers_claudeAutoSlotMaxEffort", { slot: props.label });
  const effortName = (effort: ClaudeAutoEffort) =>
    efforts.find((option) => option.value === effort)?.label ?? effort;
  const setEffort = (key: "effort" | "maxEffort", effort: ClaudeAutoEffort) => {
    const next = { ...value, [key]: effort };
    if (effortRank(next.effort) > effortRank(next.maxEffort)) {
      if (key === "effort") next.maxEffort = effort;
      else next.effort = effort;
    }
    props.onChange(next);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-ui leading-snug text-foreground">{props.label}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {changed ? (
            <SettingResetButton
              label={modelLabel}
              onClick={() => props.onChange(props.defaultValue)}
            />
          ) : null}
          <SettingsSelectControl
            value={value.model}
            onValueChange={(model) =>
              props.onChange(model === UNSET ? undefined : fitSlot({ ...value, model }))
            }
            ariaLabel={modelLabel}
            valueContent={
              modelName ??
              t("settings:providers_claudeAutoModelUnavailable", { model: value.model })
            }
          >
            {props.optional ? (
              <SelectItem hideIndicator value={UNSET}>
                {t("settings:providers_claudeAutoSlotNotUsed")}
              </SelectItem>
            ) : null}
            {[...props.models].map(([slug, name]) => (
              <SelectItem hideIndicator key={slug} value={slug}>
                {name}
              </SelectItem>
            ))}
          </SettingsSelectControl>
        </div>
      </div>
      {efforts.length > 0 ? (
        <div className="flex items-center justify-end gap-1.5">
          <SettingsSelectControl
            value={value.effort}
            onValueChange={(effort) => setEffort("effort", effort as ClaudeAutoEffort)}
            ariaLabel={effortLabel}
            valueContent={effortName(value.effort)}
          >
            {efforts.map((option) => (
              <SelectItem hideIndicator key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SettingsSelectControl>
          <span className="text-ui-sm text-muted-foreground">
            {t("settings:providers_claudeAutoSlotUpTo")}
          </span>
          <SettingsSelectControl
            value={value.maxEffort}
            onValueChange={(effort) => setEffort("maxEffort", effort as ClaudeAutoEffort)}
            ariaLabel={capLabel}
            valueContent={effortName(value.maxEffort)}
          >
            {efforts.map((option) => (
              <SelectItem hideIndicator key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SettingsSelectControl>
        </div>
      ) : null}
    </div>
  );
}
