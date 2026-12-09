// FILE: ComposerOrchestraWorkerPicker.tsx
// Purpose: The "Worker" picker — an Orchestra worker (provider, model, effort) or Off —
//   rendered by ComposerModelPicker's worker variant. OrchestraWorkerPicker takes the value
//   and setter (the Settings default row uses it); ComposerOrchestraWorkerPicker binds it
//   to the thread through useOrchestraWorker.
// Layer: Chat composer presentation
// Depends on: useOrchestraWorker for the thread value/setter and the shared worker target rules.

import type { ModelSelection, ModelSlug, ProviderKind, RuntimeMode } from "@synara/contracts";
import type { ComponentProps } from "react";

import { makeModelSelection } from "../../composerDraftModels";
import { useOrchestraWorker } from "../../hooks/useOrchestraWorker";
import { ComposerModelPicker } from "./ComposerModelPicker";
import { orchestraWorkerTargetIssue } from "./ComposerModelPicker.logic";
import { resolveRuntimeModelDescriptor } from "./runtimeModelCapabilities";

type SharedCatalogProps = Pick<
  ComponentProps<typeof ComposerModelPicker>,
  | "providers"
  | "modelOptionsByProvider"
  | "modelOptionsByProviderInstance"
  | "loadingModelProviders"
  | "onRefreshModels"
  | "discoveryErrorsByProvider"
  | "hiddenProviders"
  | "providerOrder"
  | "providerInstances"
  | "runtimeModelsByProvider"
  | "runtimeModelsByProviderInstance"
  | "hideModelLabel"
  | "hideStatusLabel"
  | "disabled"
  | "onSelectionCommitted"
  | "threadId"
  | "open"
  | "onOpenChange"
>;

type OrchestraWorkerPickerProps = SharedCatalogProps & {
  /** The orchestrator's runtime mode; the worker inherits it and never runs wider. */
  parentRuntimeMode: RuntimeMode;
  /** Where the panel opens while no worker is chosen: the thread's own provider/model. */
  fallbackProvider: ProviderKind;
  fallbackModel: ModelSlug;
};

export function ComposerOrchestraWorkerPicker(props: OrchestraWorkerPickerProps) {
  const worker = useOrchestraWorker(props.threadId);
  // A server without Orchestra mode has nothing to pick.
  if (worker.status === "unsupported") return null;
  return (
    <OrchestraWorkerPicker
      {...props}
      value={worker.value}
      onChange={(next) => void worker.setValue(next)}
    />
  );
}

/** The worker picker for any value/setter pair (null = Off). */
export function OrchestraWorkerPicker(
  props: OrchestraWorkerPickerProps & {
    value: ModelSelection | null;
    onChange: (next: ModelSelection | null) => void;
  },
) {
  const { parentRuntimeMode, fallbackProvider, fallbackModel, value, onChange, ...catalog } = props;
  const provider = value?.provider ?? fallbackProvider;
  const model = (value?.model ?? fallbackModel) as ModelSlug;
  const runtimeModels =
    provider === "codex" && value?.instanceId
      ? (props.runtimeModelsByProviderInstance?.[value.instanceId] ??
        props.runtimeModelsByProvider?.codex)
      : props.runtimeModelsByProvider?.[provider];

  return (
    <ComposerModelPicker
      {...catalog}
      variant="worker"
      workerOff={value === null}
      onWorkerOff={() => onChange(null)}
      workerTargetIssue={(target) => orchestraWorkerTargetIssue(parentRuntimeMode, target)}
      provider={provider}
      model={model}
      lockedProvider={null}
      {...(value?.instanceId ? { selectedProviderInstanceId: value.instanceId } : {})}
      runtimeModel={resolveRuntimeModelDescriptor({ provider, model, runtimeModels })}
      modelOptions={value?.options}
      // The worker never reads or writes the thread's prompt (Ultrathink stays there).
      prompt=""
      onPromptChange={() => {}}
      onProviderModelChange={(nextProvider, nextModel, options) => {
        // A model switch within the worker's provider keeps its traits, like the thread picker.
        const keptOptions = value?.provider === nextProvider ? value.options : undefined;
        onChange(
          makeModelSelection(
            nextProvider,
            nextModel,
            options?.modelOptions ?? keptOptions,
            undefined,
            options?.instanceId,
          ),
        );
      }}
    />
  );
}
