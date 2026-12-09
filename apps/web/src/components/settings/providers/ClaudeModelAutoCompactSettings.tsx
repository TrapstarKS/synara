// FILE: ClaudeModelAutoCompactSettings.tsx
// Purpose: Per-model auto-compact window list inside the Claude agent row: one select per
//          Claude model (catalog + account discovery), capped at that model's capacity, with
//          a custom size in thousands of tokens.
// Layer: Settings UI
// Exports: ClaudeModelAutoCompactSettings

import type { ClaudeModelSettings, ModelCapabilities } from "@synara/contracts";
import {
  getModelCapabilities,
  hasAutoCompactWindowOption,
  normalizeModelSlug,
  parseClaudeAutoCompactWindowTokens,
  stripClaudeContextWindowSuffix,
} from "@synara/shared/model";
import { useMemo, useState } from "react";

import type { AppSettings } from "~/appSettings";
import { useProviderModelCatalog } from "~/hooks/useProviderModelCatalog";
import { useTranslation } from "~/i18n";

import { SelectItem } from "../../ui/select";
import { DebouncedSettingTextInput } from "../DebouncedSettingTextInput";
import { SettingResetButton, SettingsSelectControl } from "../SettingControls";

const GLOBAL_VALUE = "__global";
const CUSTOM_VALUE = "__custom";
const CLAUDE_ONLY = ["claudeAgent"] as const;

interface ClaudeAutoCompactModel {
  slug: string;
  name: string;
  caps: ModelCapabilities;
}

/** Catalog and discovered Claude models that take an auto-compact window, one per canonical slug. */
export function claudeAutoCompactModels(
  options: ReadonlyArray<{ slug: string; name: string }>,
): ClaudeAutoCompactModel[] {
  const models = new Map<string, ClaudeAutoCompactModel>();
  for (const option of options) {
    const slug = stripClaudeContextWindowSuffix(
      normalizeModelSlug(option.slug, "claudeAgent") ?? option.slug,
    );
    const caps = getModelCapabilities("claudeAgent", slug);
    if (models.has(slug) || !caps.autoCompactWindowOptions?.length || !caps.contextWindowTokens) {
      continue;
    }
    models.set(slug, { slug, name: option.name, caps });
  }
  return [...models.values()];
}

export function ClaudeModelAutoCompactSettings(props: {
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
}) {
  const { t } = useTranslation();
  const { modelOptionsByProvider } = useProviderModelCatalog({
    selectedProvider: "claudeAgent",
    discoveryEnabled: true,
    prefetchProviders: CLAUDE_ONLY,
  });
  const models = useMemo(
    () => claudeAutoCompactModels(modelOptionsByProvider.claudeAgent),
    [modelOptionsByProvider.claudeAgent],
  );
  if (models.length === 0) return null;

  const modelSettings = props.settings.claudeModelSettings;
  const setWindow = (slug: string, value: string | null) => {
    const { [slug]: _previous, ...rest } = modelSettings;
    const next: Record<string, ClaudeModelSettings> = value
      ? { ...rest, [slug]: { autoCompactWindow: value } }
      : rest;
    props.updateSettings({ claudeModelSettings: next });
  };

  return (
    <div className="space-y-2">
      <div className="space-y-0.5">
        <div className="text-ui leading-snug font-medium text-foreground">
          {t("settings:providers_claudeModelAutoCompact")}
        </div>
        <div className="text-ui-sm leading-snug text-muted-foreground">
          {t("settings:providers_claudeModelAutoCompactDescription")}
        </div>
      </div>
      {models.map((model) => (
        <ClaudeModelAutoCompactRow
          key={model.slug}
          model={model}
          value={modelSettings[model.slug]?.autoCompactWindow}
          onChange={(value) => setWindow(model.slug, value)}
        />
      ))}
    </div>
  );
}

function ClaudeModelAutoCompactRow(props: {
  model: ClaudeAutoCompactModel;
  value: string | undefined;
  onChange: (value: string | null) => void;
}) {
  const { t } = useTranslation();
  const { caps, name } = props.model;
  const presets = caps.autoCompactWindowOptions ?? [];
  // Remembers which stored value the user opened "Custom…" over, so an outside
  // change (reset, restore defaults) closes the field again.
  const [customOpenedOver, setCustomOpenedOver] = useState<{ value: string | undefined } | null>(
    null,
  );
  const [invalid, setInvalid] = useState(false);
  const isPreset = props.value === undefined || presets.some((o) => o.value === props.value);
  const custom = !isPreset || (customOpenedOver !== null && customOpenedOver.value === props.value);
  const maxK = Math.floor((caps.contextWindowTokens ?? 0) / 1000);
  const storedTokens = parseClaudeAutoCompactWindowTokens(props.value);
  const selectLabel = t("settings:providers_claudeModelAutoCompactSelect", { model: name });

  const change = (value: string | null) => {
    setCustomOpenedOver(null);
    setInvalid(false);
    props.onChange(value);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-ui leading-snug text-foreground">{name}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          {props.value !== undefined ? (
            <SettingResetButton label={selectLabel} onClick={() => change(null)} />
          ) : null}
          <SettingsSelectControl
            value={custom ? CUSTOM_VALUE : (props.value ?? GLOBAL_VALUE)}
            onValueChange={(next) => {
              if (next === CUSTOM_VALUE) setCustomOpenedOver({ value: props.value });
              else change(next === GLOBAL_VALUE ? null : next);
            }}
            ariaLabel={selectLabel}
            valueContent={
              custom
                ? (props.value ?? t("settings:providers_claudeModelAutoCompactCustom"))
                : props.value === undefined
                  ? t("settings:providers_claudeModelAutoCompactGlobal")
                  : (presets.find((o) => o.value === props.value)?.label ?? props.value)
            }
          >
            <SelectItem hideIndicator value={GLOBAL_VALUE}>
              {t("settings:providers_claudeModelAutoCompactGlobal")}
            </SelectItem>
            {presets.map((option) => (
              <SelectItem hideIndicator key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
            <SelectItem hideIndicator value={CUSTOM_VALUE}>
              {t("settings:providers_claudeModelAutoCompactCustom")}
            </SelectItem>
          </SettingsSelectControl>
        </div>
      </div>
      {custom ? (
        <div className="space-y-1">
          <DebouncedSettingTextInput
            size="sm"
            variant="soft"
            inputMode="numeric"
            placeholder={`100–${maxK}`}
            aria-label={t("settings:providers_claudeModelAutoCompactCustomInput", { model: name })}
            aria-invalid={invalid || undefined}
            value={typeof storedTokens === "number" ? String(storedTokens / 1000) : ""}
            onCommit={(draft) => {
              const tokens = parseClaudeAutoCompactWindowTokens(`${draft.trim()}k`);
              const value = typeof tokens === "number" ? `${tokens / 1000}k` : null;
              if (value && hasAutoCompactWindowOption(caps, value)) change(value);
              else setInvalid(true);
            }}
          />
          {invalid ? (
            <p className="text-ui-sm text-destructive">
              {t("settings:providers_claudeModelAutoCompactCustomError", { max: maxK })}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
