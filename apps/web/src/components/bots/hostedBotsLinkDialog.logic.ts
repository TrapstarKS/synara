// FILE: hostedBotsLinkDialog.logic.ts
// Purpose: Pure helpers of the bot↔project link dialog (BOT-110): binding defaults ↔ model
//          selection, the capabilities a binding needs for its ceilings, and format checks.
//          The server (BOT-94) stays the authority for every value.
// Layer: Bots UI logic
// Exports: selectionFromBindingDefaults, bindingDefaultsFromSelection, bindingCapabilities,
//          defaultThreadTitleTemplate, defaultAgentLabel, runtimeModesWithin, environmentsWithin

import {
  type ExternalMcpBotBindingDefaults,
  type ExternalMcpCapability,
  type ModelSelection,
  type RuntimeMode,
} from "@synara/contracts";
import { EXTERNAL_MCP_TOOL_ACCESS } from "@synara/shared/externalMcpToolAccess";
import { runtimeModeEscalatesPrivilege } from "@synara/shared/runtimeMode";

import { buildModelSelection, type ProviderOptions } from "~/providerModelOptions";

export type BindingEnvironment = "local" | "worktree";

export const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto", "full-access"];
export const BINDING_ENVIRONMENTS: readonly BindingEnvironment[] = ["worktree", "local"];

const THREAD_TITLE_MAX = 120;
const AGENT_LABEL_MAX = 80;

/** The binding's saved model as a picker selection; null when no default model is saved. */
export function selectionFromBindingDefaults(
  defaults: ExternalMcpBotBindingDefaults,
): ModelSelection | null {
  if (!defaults.provider || !defaults.model) return null;
  return buildModelSelection(
    defaults.provider,
    defaults.model,
    defaults.options as ProviderOptions | undefined,
    { instanceId: defaults.instanceId ?? defaults.provider },
  );
}

/** Binding defaults from the dialog fields; empty options and unset modes are omitted. */
export function bindingDefaultsFromSelection(input: {
  readonly selection: ModelSelection;
  readonly environment: BindingEnvironment | null;
  readonly runtimeMode: RuntimeMode | null;
}): ExternalMcpBotBindingDefaults {
  const options = input.selection.options as Record<string, unknown> | undefined;
  return {
    provider: input.selection.provider,
    ...(input.selection.instanceId ? { instanceId: input.selection.instanceId } : {}),
    model: input.selection.model,
    ...(options && Object.keys(options).length > 0 ? { options } : {}),
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
  };
}

const TOOL_CAPABILITIES: ReadonlySet<ExternalMcpCapability> = new Set(
  Object.values(EXTERNAL_MCP_TOOL_ACCESS).map((policy) => policy.capability),
);

/**
 * Capabilities to save: the tool capabilities of `base` (the edited binding's, or the
 * connection's for a new link) plus the runtime:* capability each ceiling needs.
 */
export function bindingCapabilities(input: {
  readonly base: readonly ExternalMcpCapability[];
  readonly envCeiling: BindingEnvironment;
  readonly runtimeCeiling: RuntimeMode;
}): ExternalMcpCapability[] {
  const capabilities = new Set(input.base.filter((cap) => TOOL_CAPABILITIES.has(cap)));
  if (input.envCeiling === "local") capabilities.add("runtime:local");
  if (input.runtimeCeiling === "full-access") capabilities.add("runtime:full-access");
  return [...capabilities].toSorted();
}

/** Runtime modes a default may take under the ceiling. */
export function runtimeModesWithin(ceiling: RuntimeMode): RuntimeMode[] {
  return RUNTIME_MODES.filter((mode) => !runtimeModeEscalatesPrivilege(ceiling, mode));
}

/** Environments a default may take under the ceiling ("local" only with a local ceiling). */
export function environmentsWithin(ceiling: BindingEnvironment): BindingEnvironment[] {
  return ceiling === "local" ? [...BINDING_ENVIRONMENTS] : ["worktree"];
}

export function defaultAgentLabel(agentName: string, agentId: string): string {
  const label = agentName.trim() || agentId.trim();
  return label.slice(0, AGENT_LABEL_MAX).trim();
}

/** "<agent> {key}", cut so the template stays within the server limit and keeps `{key}`. */
export function defaultThreadTitleTemplate(agentLabel: string): string {
  const suffix = " {key}";
  return `${agentLabel.slice(0, THREAD_TITLE_MAX - suffix.length).trim()}${suffix}`.trim();
}
