// FILE: ComposerModelPickerTraitRows.tsx
// Purpose: Footer of the composer model picker — one "<Trait> … <value> ›" row per control
//   the selected model exposes (thinking, context, effort, speed, agent).
// Layer: Chat composer presentation
// Depends on: composer trait resolution, the shared trait commit hook, and menu primitives.

import {
  type AntigravityModelOptions,
  type ProviderAgentDescriptor,
  type ProviderInstanceId,
  type ProviderKind,
  type ProviderModelDescriptor,
  type ThreadId,
} from "@synara/contracts";
import {
  ANTIGRAVITY_DEFAULT_PRINT_TIMEOUT,
  ANTIGRAVITY_PRINT_TIMEOUT_PRESETS,
  ANTIGRAVITY_UNLIMITED_PRINT_TIMEOUT,
  normalizeAntigravityPrintTimeout,
  resolveAntigravityPrintTimeout,
} from "@synara/shared/model";
import { useState, type ReactNode } from "react";

import type { FastModeNotice } from "~/lib/fastModeState";
import { cn } from "~/lib/utils";
import { Input } from "../ui/input";
import { isClaudeAutoModel, type ProviderOptions } from "../../providerModelOptions";
import { MenuRadioGroup, MenuRadioItem, MenuSub, MenuSubTrigger } from "../ui/menu";
import { ComposerEffortSliderCard } from "./ComposerEffortSliderCard";
import { ComposerPickerMenuSubPopup } from "./ComposerPickerMenuPopup";
import { ComposerUltrafastMenu } from "./ComposerUltrafastMenu";
import { COMPOSER_MUTED_ACCENT_TEXT_CLASS_NAME } from "./composerPickerStyles";
import {
  getComposerTraitSelection,
  planComposerEffortChange,
  resolveComposerTraitStatusLabel,
  showsComposerFastModeBadge,
  supportsComposerFastModeControl,
} from "./composerTraits";
import { defaultAgentForProvider, getAgentOptions, getSelectedAgentValue } from "./TraitsPicker";
import { useComposerTraitCommit } from "./useComposerTraitCommit";
import { useTranslation } from "~/i18n";

// Footer row "<Trait> ……… <value> ›" opening a radio submenu. Picking a value closes
// only the submenu, so the user can compose model + traits and then star the result.
export type ComposerEffortControl = "menu" | "slider";

function TraitRow(props: {
  label: string;
  valueLabel: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string; isDefault?: boolean }>;
  disabled?: boolean;
  ariaLabel?: string;
  onValueChange: (value: string) => void;
  /** Extra submenu content below the options (custom input, warnings). */
  footer?: ReactNode;
}) {
  const { t } = useTranslation();

  const [open, setOpen] = useState(false);
  return (
    <MenuSub open={open} onOpenChange={setOpen}>
      <MenuSubTrigger
        disabled={props.disabled ?? false}
        {...(props.ariaLabel ? { "aria-label": props.ariaLabel } : {})}
      >
        <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
          <span className="truncate">{props.label}</span>
          <span className={cn("truncate", COMPOSER_MUTED_ACCENT_TEXT_CLASS_NAME)}>
            {props.valueLabel}
          </span>
        </span>
      </MenuSubTrigger>
      <ComposerPickerMenuSubPopup>
        <MenuRadioGroup
          value={props.value}
          onValueChange={(value) => {
            props.onValueChange(value);
            setOpen(false);
          }}
        >
          {props.options.map((option) => (
            <MenuRadioItem key={option.value} value={option.value} onClick={() => setOpen(false)}>
              {option.label}
              {option.isDefault ? t("chat:traitsPicker_defaultSuffix") : ""}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {props.footer}
      </ComposerPickerMenuSubPopup>
    </MenuSub>
  );
}

// Custom `--print-timeout` entry, validated with the same normalizer the server uses.
function AntigravityTimeoutCustomInput(props: { onCommit: (value: string) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");
  const normalized = normalizeAntigravityPrintTimeout(draft);
  const invalid = draft.trim().length > 0 && normalized === undefined;
  return (
    <div className="flex flex-col gap-1 px-2 pt-1 pb-1.5">
      <Input
        size="sm"
        value={draft}
        placeholder={t("chat:antigravityTimeout_customPlaceholder")}
        aria-label={t("chat:antigravityTimeout_custom")}
        aria-invalid={invalid}
        onChange={(event) => setDraft(event.currentTarget.value)}
        // Menu typeahead would otherwise steal keystrokes from the field.
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter" && normalized) props.onCommit(normalized);
        }}
      />
      {invalid ? (
        <span className="text-destructive text-ui-sm">{t("chat:antigravityTimeout_invalid")}</span>
      ) : null}
    </div>
  );
}

function formatAntigravityTimeout(value: string, t: (key: string) => string): string {
  return value === ANTIGRAVITY_UNLIMITED_PRINT_TIMEOUT
    ? t("chat:antigravityTimeout_unlimited")
    : value;
}

export function ComposerModelPickerTraitRows(props: {
  provider: ProviderKind;
  providerInstanceId?: ProviderInstanceId | null | undefined;
  threadId: ThreadId;
  model: string;
  runtimeModel: ProviderModelDescriptor | undefined;
  runtimeAgents: ReadonlyArray<ProviderAgentDescriptor> | null | undefined;
  modelOptions: ProviderOptions | undefined;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  // "slider" uses the stepped effort card and its binary Fast toggle.
  effortControl: ComposerEffortControl;
  fastModeNotice?: FastModeNotice | null | undefined;
}) {
  const { t } = useTranslation();

  const { provider, threadId, model, modelOptions, prompt } = props;
  const selection = getComposerTraitSelection(
    provider,
    model,
    prompt,
    modelOptions,
    props.runtimeModel,
    t,
  );
  const commitTrait = useComposerTraitCommit({
    threadId,
    provider,
    providerInstanceId: props.providerInstanceId,
    model,
    modelOptions,
  });
  const agentOptions = getAgentOptions(provider, props.runtimeAgents);
  const defaultAgent = defaultAgentForProvider(provider);
  const selectedAgent = getSelectedAgentValue(provider, modelOptions) ?? defaultAgent ?? "";
  const contextWindowTraitId = selection.contextWindowDescriptor?.id ?? "contextWindow";
  const contextWindowValue = selection.contextWindow ?? selection.defaultContextWindow ?? "";

  const usesEffortSlider = props.effortControl === "slider" && selection.effortLevels.length > 0;
  // Only a requested fast mode can be refused; otherwise there is nothing to explain.
  const fastModeNotice = showsComposerFastModeBadge(selection) ? props.fastModeNotice : null;

  const rows: ReactNode[] = [];
  if (selection.thinkingEnabled !== null) {
    rows.push(
      <TraitRow
        key="thinking"
        label={t("chat:timeline_thinking")}
        value={selection.thinkingEnabled ? "on" : "off"}
        valueLabel={
          selection.thinkingEnabled
            ? t("automation:modelEffort_thinkingOn")
            : t("automation:traitsPicker_off")
        }
        options={[
          { value: "on", label: t("automation:modelEffort_thinkingOn"), isDefault: true },
          { value: "off", label: t("automation:traitsPicker_off") },
        ]}
        onValueChange={(value) => commitTrait({ thinking: value === "on" })}
      />,
    );
  }
  if (selection.contextWindowOptions.length > 1) {
    rows.push(
      <TraitRow
        key="context"
        label={selection.contextWindowDescriptor?.label ?? t("chat:traitsPicker_context")}
        value={contextWindowValue}
        valueLabel={
          selection.contextWindowOptions.find((option) => option.value === contextWindowValue)
            ?.label ?? contextWindowValue
        }
        options={selection.contextWindowOptions.map((option) => ({
          value: option.value,
          label: option.label,
          isDefault: option.value === selection.defaultContextWindow,
        }))}
        onValueChange={(value) => commitTrait({ [contextWindowTraitId]: value })}
      />,
    );
  }
  if (selection.effortLevels.length > 0 && !usesEffortSlider) {
    rows.push(
      <TraitRow
        key="effort"
        label={
          provider === "opencode" ? t("chat:traitsPicker_variant") : t("chat:traitsPicker_effort")
        }
        value={selection.effort ?? ""}
        valueLabel={resolveComposerTraitStatusLabel(selection, t) ?? ""}
        // Ultrathink is pinned by the prompt; the ladder is read-only until it is removed.
        disabled={selection.ultrathinkPromptControlled}
        options={selection.effortLevels.map((option) => ({
          value: option.value,
          label: option.label,
          isDefault: option.value === selection.defaultEffort,
        }))}
        onValueChange={(value) => {
          const plan = planComposerEffortChange({ provider, selection, prompt, value });
          if (!plan) return;
          if (plan.kind === "prompt") {
            props.onPromptChange(plan.prompt);
            return;
          }
          commitTrait(plan.patch);
        }}
      />,
    );
  } else if (isClaudeAutoModel(provider, model)) {
    // Auto routes effort per turn, so the row only reports it.
    rows.push(
      <TraitRow
        key="effort"
        label={t("chat:traitsPicker_effort")}
        value="auto"
        valueLabel={t("chat:traitsPicker_effortAuto")}
        ariaLabel={t("chat:traitsPicker_effortAutoLocked")}
        disabled
        options={[]}
        onValueChange={() => {}}
      />,
    );
  }
  if (selection.supportsUltrafastMode && !usesEffortSlider) {
    rows.push(
      <ComposerUltrafastMenu
        key="speed"
        selection={selection}
        runtimeModel={props.runtimeModel}
        onChange={commitTrait}
      />,
    );
  } else if (supportsComposerFastModeControl(selection) && !usesEffortSlider) {
    rows.push(
      <TraitRow
        key="speed"
        label={t("chat:traitsPicker_speed")}
        value={selection.fastModeEnabled ? "on" : "off"}
        valueLabel={
          selection.fastModeEnabled
            ? (fastModeNotice?.label ?? t("chat:traitsPicker_fast"))
            : t("chat:standard")
        }
        options={[
          { value: "off", label: t("chat:standard"), isDefault: true },
          { value: "on", label: t("chat:traitsPicker_fast") },
        ]}
        onValueChange={(value) => commitTrait({ fastMode: value === "on" })}
      />,
    );
  }
  if (provider === "antigravity") {
    // Applies to the next agy run; a running turn keeps the timeout it started with.
    const timeout = resolveAntigravityPrintTimeout(modelOptions as AntigravityModelOptions);
    const presets: readonly string[] = [
      ...ANTIGRAVITY_PRINT_TIMEOUT_PRESETS,
      ANTIGRAVITY_UNLIMITED_PRINT_TIMEOUT,
    ];
    const commitTimeout = (value: string) =>
      commitTrait({
        printTimeout: value === ANTIGRAVITY_DEFAULT_PRINT_TIMEOUT ? undefined : value,
      });
    rows.push(
      <TraitRow
        key="timeout"
        label={t("chat:antigravityTimeout_label")}
        value={timeout}
        valueLabel={`🕒 ${formatAntigravityTimeout(timeout, t)}`}
        options={[
          ...presets.map((value) => ({
            value,
            label: formatAntigravityTimeout(value, t),
            isDefault: value === ANTIGRAVITY_DEFAULT_PRINT_TIMEOUT,
          })),
          ...(presets.includes(timeout)
            ? []
            : [{ value: timeout, label: `${t("chat:antigravityTimeout_custom")}: ${timeout}` }]),
        ]}
        onValueChange={commitTimeout}
        footer={
          <>
            <AntigravityTimeoutCustomInput onCommit={commitTimeout} />
            {timeout === ANTIGRAVITY_UNLIMITED_PRINT_TIMEOUT ? (
              <div className="max-w-64 px-2 pb-1.5 text-warning text-ui-sm leading-snug">
                {t("chat:antigravityTimeout_unlimitedWarning")}
              </div>
            ) : null}
          </>
        }
      />,
    );
  }
  if (agentOptions.length > 0 && defaultAgent !== null) {
    rows.push(
      <TraitRow
        key="agent"
        label={t("chat:traitsPicker_agent")}
        value={selectedAgent}
        valueLabel={
          agentOptions.find((agent) => agent.name === selectedAgent)?.displayName ?? selectedAgent
        }
        options={agentOptions.map((agent) => ({
          value: agent.name,
          label: agent.displayName,
          isDefault: agent.name === defaultAgent,
        }))}
        onValueChange={(value) => {
          if (!value) return;
          commitTrait({ agent: value === defaultAgent ? undefined : value });
        }}
      />,
    );
  }

  if (rows.length === 0 && !usesEffortSlider) return null;
  return (
    <div className="flex flex-col gap-px border-t border-border p-1">
      {usesEffortSlider ? (
        <ComposerEffortSliderCard
          provider={provider}
          providerInstanceId={props.providerInstanceId}
          threadId={threadId}
          model={model}
          runtimeModel={props.runtimeModel}
          modelOptions={modelOptions}
          prompt={prompt}
          onPromptChange={props.onPromptChange}
          fastModeNotice={fastModeNotice}
        />
      ) : null}
      {rows}
      {fastModeNotice ? (
        <div className="px-2 pt-1 pb-1.5 text-[var(--color-text-foreground-tertiary)] text-ui-sm leading-snug">
          {fastModeNotice.detail}
        </div>
      ) : null}
    </div>
  );
}
