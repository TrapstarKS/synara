// FILE: ClaudeAutoModeSettings.tsx
// Purpose: "Auto mode" section inside the Claude agent row: the model, minimum effort and
//          effort cap of each Auto slot, the usage reserve and the classifier switch.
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
import { useMemo } from "react";

import { type AppSettings, DEFAULT_CLAUDE_AUTO_ROUTING } from "~/appSettings";
import { useProviderModelCatalog } from "~/hooks/useProviderModelCatalog";
import { useTranslation } from "~/i18n";

import { SelectItem } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { SettingResetButton, SettingsSelectControl } from "../SettingControls";

const CLAUDE_ONLY = ["claudeAgent"] as const;
const SLOTS = ["light", "standard", "heavy"] as const;
type Slot = (typeof SLOTS)[number];
type SlotSettings = ClaudeAutoRoutingSettings["slots"][Slot];
const RESERVE_STEPS = Array.from(
  { length: CLAUDE_AUTO_RESERVE_PERCENT_MAX / 10 + 1 },
  (_, index) => index * 10,
);
const SLOT_LABEL_KEYS = {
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
  const setSlot = (slot: Slot, next: SlotSettings) =>
    update({ slots: { ...routing.slots, [slot]: next } });

  const reserveLabel = t("settings:providers_claudeAutoReserve");
  const classifierLabel = t("settings:providers_claudeAutoClassifier");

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
          <div className="text-ui leading-snug text-foreground">{classifierLabel}</div>
          <div className="text-ui-sm leading-snug text-muted-foreground">
            {t("settings:providers_claudeAutoClassifierDescription")}
          </div>
        </div>
        <Switch
          checked={routing.classifier}
          onCheckedChange={(checked) => update({ classifier: Boolean(checked) })}
          aria-label={classifierLabel}
        />
      </div>
    </div>
  );
}

function ClaudeAutoSlotRow(props: {
  label: string;
  value: SlotSettings;
  defaultValue: SlotSettings;
  models: ReadonlyMap<string, string>;
  onChange: (next: SlotSettings) => void;
}) {
  const { t } = useTranslation();
  const { value } = props;
  const modelName = props.models.get(value.model);
  const efforts = claudeAutoEffortOptions(value.model);
  const changed =
    value.model !== props.defaultValue.model ||
    value.effort !== props.defaultValue.effort ||
    value.maxEffort !== props.defaultValue.maxEffort;
  const modelLabel = t("settings:providers_claudeAutoSlotModel", { slot: props.label });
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
            onValueChange={(model) => props.onChange(fitSlot({ ...value, model }))}
            ariaLabel={modelLabel}
            valueContent={
              modelName ??
              t("settings:providers_claudeAutoModelUnavailable", { model: value.model })
            }
          >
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
