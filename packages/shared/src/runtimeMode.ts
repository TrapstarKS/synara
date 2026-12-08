import type { ProviderKind, RuntimeMode } from "@synara/contracts";

const AUTO_RUNTIME_MODE_PROVIDERS = new Set<ProviderKind>(["codex", "claudeAgent"]);
const RUNTIME_MODE_PRIVILEGE = {
  "approval-required": 0,
  auto: 1,
  "full-access": 2,
} as const satisfies Record<RuntimeMode, number>;

export function providerSupportsAutoRuntimeMode(provider: ProviderKind): boolean {
  return AUTO_RUNTIME_MODE_PROVIDERS.has(provider);
}

/** Whether the Agent Gateway supports this mode for a delegated target. */
export function providerSupportsDelegatedRuntimeMode(
  provider: ProviderKind,
  mode: RuntimeMode,
): boolean {
  if (provider === "antigravity") return mode === "full-access";
  return mode !== "auto" || providerSupportsAutoRuntimeMode(provider);
}

export function unsupportedAutoRuntimeModeMessage(provider: ProviderKind): string {
  return `Provider "${provider}" does not support Auto runtime mode. Auto is available only for Codex and Claude Code.`;
}

/**
 * Human-readable reason an Auto-mode model selection is invalid, or null when
 * the selection may run in Auto. Shared by orchestration and automations so
 * both enforce the identical policy.
 */
export function autoRuntimeModeSelectionIssue(input: {
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: {
    readonly provider: ProviderKind;
    readonly model: string;
    readonly supportsAutoMode?: boolean | undefined;
  };
}): string | null {
  if (input.runtimeMode !== "auto") {
    return null;
  }
  if (!providerSupportsAutoRuntimeMode(input.modelSelection.provider)) {
    return unsupportedAutoRuntimeModeMessage(input.modelSelection.provider);
  }
  if (
    input.modelSelection.provider === "claudeAgent" &&
    input.modelSelection.supportsAutoMode !== true
  ) {
    // Fail closed on an unknown capability: the Claude adapter refuses to
    // start Auto sessions without a confirmed flag, so persisting Auto here
    // would only defer the failure to runtime.
    return input.modelSelection.supportsAutoMode === false
      ? `Claude model "${input.modelSelection.model}" does not support Auto mode.`
      : `Claude model "${input.modelSelection.model}" has not been verified to support Auto mode.`;
  }
  return null;
}

export function runtimeModeEscalatesPrivilege(
  callerRuntimeMode: RuntimeMode,
  targetRuntimeMode: RuntimeMode,
): boolean {
  return RUNTIME_MODE_PRIVILEGE[targetRuntimeMode] > RUNTIME_MODE_PRIVILEGE[callerRuntimeMode];
}

export function normalizeRuntimeModeForProvider(
  runtimeMode: RuntimeMode,
  provider: ProviderKind,
): RuntimeMode {
  return runtimeMode === "auto" && !providerSupportsAutoRuntimeMode(provider)
    ? "approval-required"
    : runtimeMode;
}

/** An Orchestra worker always runs in its parent's exact mode, never wider. */
export function orchestraWorkerRuntimeMode(parentRuntimeMode: RuntimeMode): RuntimeMode {
  return parentRuntimeMode;
}

/**
 * Human-readable reason an Orchestra worker on `workerProvider` is refused, or
 * null when it may run in the parent's mode. Never suggests a wider mode.
 */
export function orchestraWorkerRuntimeIssue(input: {
  readonly parentRuntimeMode: RuntimeMode;
  readonly workerProvider: ProviderKind;
}): string | null {
  const mode = orchestraWorkerRuntimeMode(input.parentRuntimeMode);
  if (providerSupportsDelegatedRuntimeMode(input.workerProvider, mode)) return null;
  if (input.workerProvider === "antigravity") {
    return `Antigravity workers need a Full access orchestrator; this orchestrator runs in "${mode}" mode.`;
  }
  return `Provider "${input.workerProvider}" cannot run a worker in the orchestrator's "${mode}" mode.`;
}
