import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import {
  ClaudeDefaultAutoCompactWindow,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderKind,
  type ProviderModelDescriptor,
} from "@synara/contracts";
import { Schema } from "effect";

import {
  type AppSettings,
  getProviderInstanceOptions,
  resolveSelectableProviderInstanceId,
  useAppSettings,
} from "~/appSettings";
import { useProviderModelCatalog } from "~/hooks/useProviderModelCatalog";
import { useProviderStatusesForLocalConfig } from "~/hooks/useProviderStatusesForLocalConfig";
import { serverConfigQueryOptions } from "~/lib/serverReactQuery";
import { resolveProviderDiscoveryCwd } from "~/lib/providerDiscovery";
import {
  buildModelSelection,
  buildNextProviderOptions,
  buildProviderOptionPatch,
  type ProviderOptions,
} from "~/providerModelOptions";
import { SettingsRow } from "~/components/settings/SettingsPanelPrimitives";
import { SettingsSelectControl } from "~/components/settings/SettingControls";
import { SelectItem } from "~/components/ui/select";
import { ProviderModelPicker } from "~/components/chat/ProviderModelPicker";
import { getComposerTraitSelection } from "~/components/chat/composerTraits";
import { resolveRuntimeModelDescriptor } from "~/components/chat/runtimeModelCapabilities";
import { cn } from "~/lib/utils";

import {
  modelSelectionsEqual,
  resolveGroupModelCatalogPrefetchProviders,
} from "./groupSettingsDialog.logic";
import { useTranslation } from "~/i18n";

function useGroupModelCatalog(input: {
  readonly selection: ModelSelection;
  readonly selectedProviderInstanceId: ProviderInstanceId;
  readonly projectCwd: string;
  readonly pickerOpen: boolean;
}) {
  const serverConfigQuery = useQuery(serverConfigQueryOptions());
  return useProviderModelCatalog({
    selectedProvider: input.selection.provider,
    selectedProviderInstanceId: input.selectedProviderInstanceId,
    discoveryEnabled: input.pickerOpen,
    // Warm discovery for the row's provider so dynamic effort levels are known
    // even when the model picker itself never opens; an open picker warms
    // every visible provider like the composer's does.
    prefetchProviders: resolveGroupModelCatalogPrefetchProviders(
      input.pickerOpen,
      input.selection.provider,
    ),
    cwd: resolveProviderDiscoveryCwd({
      activeThreadWorktreePath: null,
      activeProjectCwd: input.projectCwd.length > 0 ? input.projectCwd : null,
      serverCwd: serverConfigQuery.data?.cwd ?? null,
    }),
    modelHintByProvider: { [input.selection.provider]: input.selection.model },
  });
}

/**
 * Reapply the current effort and auto-compact window overrides on a model change
 * when the new model exposes the same option id and accepts the same value;
 * otherwise drop them.
 */
function carryOptionOverrides(input: {
  readonly current: ModelSelection;
  readonly currentRuntimeModel: ProviderModelDescriptor | undefined;
  readonly provider: ProviderKind;
  readonly model: string;
  readonly runtimeModel: ProviderModelDescriptor | undefined;
}): ProviderOptions | undefined {
  const options = input.current.options as Record<string, unknown> | undefined;
  if (options === undefined) return undefined;
  const effortId = getComposerTraitSelection(
    input.current.provider,
    input.current.model,
    "",
    options as ProviderOptions,
    input.currentRuntimeModel,
  ).primarySelectDescriptor?.id;
  const nextTraits = getComposerTraitSelection(
    input.provider,
    input.model,
    "",
    undefined,
    input.runtimeModel,
  );
  const carried: Array<[string, string]> = [];
  const effort = effortId === undefined ? undefined : options[effortId];
  if (
    effortId !== undefined &&
    typeof effort === "string" &&
    nextTraits.primarySelectDescriptor?.id === effortId &&
    nextTraits.effortLevels.some((option) => option.value === effort)
  ) {
    carried.push([effortId, effort]);
  }
  const window = options.autoCompactWindow;
  if (
    typeof window === "string" &&
    nextTraits.contextWindowDescriptor?.id === "autoCompactWindow" &&
    nextTraits.contextWindowOptions.some((option) => option.value === window)
  ) {
    carried.push(["autoCompactWindow", window]);
  }
  return carried.reduce<ProviderOptions | undefined>(
    (next, [optionId, value]) =>
      buildNextProviderOptions(
        input.provider,
        next,
        buildProviderOptionPatch(input.provider, optionId, value),
      ),
    undefined,
  );
}

/** The selection with `options.autoCompactWindow` set, or removed when `value` is undefined. */
export function withAutoCompactWindow(
  selection: ModelSelection,
  value: ClaudeDefaultAutoCompactWindow | undefined,
): ModelSelection {
  const { autoCompactWindow: _previous, ...rest } = (selection.options ?? {}) as Record<
    string,
    unknown
  >;
  const options = value === undefined ? rest : { ...rest, autoCompactWindow: value };
  return buildModelSelection(
    selection.provider,
    selection.model,
    (Object.keys(options).length > 0 ? options : undefined) as ProviderOptions | undefined,
    "supportsAutoMode" in selection ? selection.supportsAutoMode : undefined,
    { instanceId: selection.instanceId },
  );
}

// The account a group role runs in: the one its selection names, else the provider's default.
function useSelectionProviderInstanceId(
  settings: AppSettings,
  selection: ModelSelection,
): ProviderInstanceId {
  return useMemo(
    () => resolveSelectableProviderInstanceId(settings, selection.provider, selection.instanceId),
    [settings, selection.instanceId, selection.provider],
  );
}

function UseDefaultLink(props: { readonly disabled: boolean; readonly onClick: () => void }) {
  const { t } = useTranslation();

  return (
    <button
      type="button"
      disabled={props.disabled}
      className={cn(
        "text-ui-sm text-muted-foreground hover:text-foreground",
        props.disabled && "cursor-default opacity-50 hover:text-muted-foreground",
      )}
      onClick={props.onClick}
    >
      {t("workspace:useDefault")}
    </button>
  );
}

export function GroupModelRow(props: {
  readonly title: string;
  readonly description: string;
  readonly selection: ModelSelection;
  readonly defaultSelection: ModelSelection | null;
  readonly projectCwd: string;
  readonly onChange: (next: ModelSelection) => void;
}) {
  const { settings } = useAppSettings();
  const providerStatuses = useProviderStatusesForLocalConfig();
  const [pickerOpen, setPickerOpen] = useState(false);
  const providerInstances = useMemo(() => getProviderInstanceOptions(settings), [settings]);
  const selectedProviderInstanceId = useSelectionProviderInstanceId(settings, props.selection);
  const {
    modelOptionsByProvider,
    modelOptionsByProviderInstance,
    loadingModelProviders,
    discoveryErrorsByProvider,
    runtimeModelsByProvider,
    runtimeModelsByProviderInstance,
  } = useGroupModelCatalog({
    selection: props.selection,
    selectedProviderInstanceId,
    projectCwd: props.projectCwd,
    pickerOpen,
  });
  const isDefault =
    props.defaultSelection !== null &&
    modelSelectionsEqual(props.selection, props.defaultSelection);

  return (
    <SettingsRow
      title={props.title}
      description={props.description}
      control={
        <div className="flex w-full flex-col items-stretch gap-1 sm:w-auto sm:items-end">
          <ProviderModelPicker
            compact
            provider={props.selection.provider}
            model={props.selection.model}
            lockedProvider={null}
            providers={providerStatuses}
            modelOptionsByProvider={modelOptionsByProvider}
            modelOptionsByProviderInstance={modelOptionsByProviderInstance}
            providerInstances={providerInstances}
            selectedProviderInstanceId={selectedProviderInstanceId}
            loadingModelProviders={loadingModelProviders}
            discoveryErrorsByProvider={discoveryErrorsByProvider}
            hiddenProviders={settings.hiddenProviders}
            providerOrder={settings.providerOrder}
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            onProviderModelChange={(provider, model, instanceId) => {
              const runtimeModel = resolveRuntimeModelDescriptor({
                provider,
                model,
                runtimeModels:
                  runtimeModelsByProviderInstance[instanceId ?? provider] ??
                  ((instanceId ?? provider) === selectedProviderInstanceId
                    ? runtimeModelsByProvider[provider]
                    : undefined),
              });
              const options = carryOptionOverrides({
                current: props.selection,
                currentRuntimeModel: resolveRuntimeModelDescriptor({
                  provider: props.selection.provider,
                  model: props.selection.model,
                  runtimeModels: runtimeModelsByProvider[props.selection.provider],
                }),
                provider,
                model,
                runtimeModel,
              });
              props.onChange(
                buildModelSelection(provider, model, options, runtimeModel?.supportsAutoMode, {
                  instanceId: instanceId ?? provider,
                }),
              );
            }}
          />
          {props.defaultSelection ? (
            <UseDefaultLink
              disabled={isDefault}
              onClick={() => {
                const fallback = props.defaultSelection;
                if (fallback) props.onChange(fallback);
              }}
            />
          ) : null}
        </div>
      }
    />
  );
}

export function GroupEffortRow(props: {
  readonly title: string;
  readonly description: string;
  readonly selection: ModelSelection;
  readonly projectCwd: string;
  readonly onChange: (next: ModelSelection) => void;
}) {
  const { t } = useTranslation();

  const { settings } = useAppSettings();
  const selectedProviderInstanceId = useSelectionProviderInstanceId(settings, props.selection);
  const { runtimeModelsByProvider, selectedProviderModelsLoading } = useGroupModelCatalog({
    selection: props.selection,
    selectedProviderInstanceId,
    projectCwd: props.projectCwd,
    pickerOpen: false,
  });
  const runtimeModel = resolveRuntimeModelDescriptor({
    provider: props.selection.provider,
    model: props.selection.model,
    runtimeModels: runtimeModelsByProvider[props.selection.provider],
  });
  const traits = getComposerTraitSelection(
    props.selection.provider,
    props.selection.model,
    "",
    props.selection.options ?? undefined,
    runtimeModel,
    t,
  );
  const optionId = traits.primarySelectDescriptor?.id ?? null;
  const promptInjectedValues = new Set(traits.promptInjectedValues);
  const effortOptions = traits.effortLevels.filter(
    (option) => !promptInjectedValues.has(option.value),
  );
  const hasOverride =
    optionId !== null &&
    props.selection.options !== undefined &&
    optionId in props.selection.options;

  if (effortOptions.length === 0 || optionId === null) {
    return (
      <SettingsRow
        title={props.title}
        description={props.description}
        status={
          <span className="text-muted-foreground">
            {selectedProviderModelsLoading
              ? t("workspace:checkingEffortSupport")
              : t("workspace:notAvailableFor", { value0: props.selection.model })}
          </span>
        }
      />
    );
  }

  const handleEffortChange = (value: string) => {
    const patch = buildProviderOptionPatch(props.selection.provider, optionId, value);
    const options = buildNextProviderOptions(
      props.selection.provider,
      props.selection.options ?? undefined,
      patch,
    );
    props.onChange(
      buildModelSelection(
        props.selection.provider,
        props.selection.model,
        options,
        "supportsAutoMode" in props.selection ? props.selection.supportsAutoMode : undefined,
        { instanceId: props.selection.instanceId },
      ),
    );
  };

  const handleUseDefault = () => {
    const options = props.selection.options;
    if (!options || !(optionId in options)) return;
    const nextOptions = { ...(options as Record<string, unknown>) };
    delete nextOptions[optionId];
    props.onChange(
      buildModelSelection(
        props.selection.provider,
        props.selection.model,
        Object.keys(nextOptions).length > 0 ? (nextOptions as typeof options) : undefined,
        "supportsAutoMode" in props.selection ? props.selection.supportsAutoMode : undefined,
        { instanceId: props.selection.instanceId },
      ),
    );
  };

  const currentEffort = traits.effort ?? effortOptions[0]!.value;
  const currentLabel =
    effortOptions.find((option) => option.value === currentEffort)?.label ?? currentEffort;

  return (
    <SettingsRow
      title={props.title}
      description={props.description}
      control={
        <div className="flex w-full flex-col items-stretch gap-1 sm:w-auto sm:items-end">
          <SettingsSelectControl
            value={currentEffort}
            onValueChange={handleEffortChange}
            ariaLabel={props.title}
            valueContent={currentLabel}
          >
            {effortOptions.map((option) => (
              <SelectItem key={option.value} value={option.value} hideIndicator>
                {option.label}
              </SelectItem>
            ))}
          </SettingsSelectControl>
          <UseDefaultLink disabled={!hasOverride} onClick={handleUseDefault} />
        </div>
      }
    />
  );
}

// Sentinel select value for "no hub override": the global Claude default applies.
const AUTO_COMPACT_DEFAULT_VALUE = "default";

// Labels for every stored window, used when the selected model exposes no window of its own.
const AUTO_COMPACT_FALLBACK_OPTIONS = [
  { value: "auto", label: "settings:claudeAutoCompact_auto" },
  { value: "200k", label: "settings:claudeAutoCompact_200k" },
  { value: "400k", label: "settings:claudeAutoCompact_400k" },
  { value: "1m", label: "settings:claudeAutoCompact_1m" },
] as const satisfies ReadonlyArray<{ value: ClaudeDefaultAutoCompactWindow; label: string }>;

/**
 * Per-role auto-compact window. Without `nonClaudeNote` it renders only for models that expose
 * the window (Claude). With it, the row always renders: for other models it lists every window
 * and appends the note, so a saved window stays visible and editable.
 */
export function GroupAutoCompactRow(props: {
  readonly title: string;
  readonly description: string;
  readonly selection: ModelSelection;
  readonly projectCwd: string;
  readonly value: string | undefined;
  readonly onChange: (next: ClaudeDefaultAutoCompactWindow | undefined) => void;
  readonly nonClaudeNote?: string;
}) {
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const selectedProviderInstanceId = useSelectionProviderInstanceId(settings, props.selection);
  const { runtimeModelsByProvider } = useGroupModelCatalog({
    selection: props.selection,
    selectedProviderInstanceId,
    projectCwd: props.projectCwd,
    pickerOpen: false,
  });
  const traits = getComposerTraitSelection(
    props.selection.provider,
    props.selection.model,
    "",
    undefined,
    resolveRuntimeModelDescriptor({
      provider: props.selection.provider,
      model: props.selection.model,
      runtimeModels: runtimeModelsByProvider[props.selection.provider],
    }),
    t,
  );
  const exposesWindow = traits.contextWindowDescriptor?.id === "autoCompactWindow";
  if (!exposesWindow && props.nonClaudeNote === undefined) return null;
  const options = [
    { value: AUTO_COMPACT_DEFAULT_VALUE, label: t("workspace:autoCompactWindowDefaultGlobal") },
    ...(exposesWindow
      ? traits.contextWindowOptions.filter((option) =>
          Schema.is(ClaudeDefaultAutoCompactWindow)(option.value),
        )
      : AUTO_COMPACT_FALLBACK_OPTIONS.map((option) => ({
          value: option.value,
          label: t(option.label),
        }))),
  ];
  const current = options.some((option) => option.value === props.value)
    ? props.value!
    : AUTO_COMPACT_DEFAULT_VALUE;

  return (
    <SettingsRow
      title={props.title}
      description={
        exposesWindow ? props.description : `${props.description} ${props.nonClaudeNote}`
      }
      control={
        <SettingsSelectControl
          value={current}
          onValueChange={(value) =>
            props.onChange(Schema.is(ClaudeDefaultAutoCompactWindow)(value) ? value : undefined)
          }
          ariaLabel={props.title}
          valueContent={options.find((option) => option.value === current)?.label}
        >
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value} hideIndicator>
              {option.label}
            </SelectItem>
          ))}
        </SettingsSelectControl>
      }
    />
  );
}
