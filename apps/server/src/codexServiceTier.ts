import type { ModelSelection } from "@synara/contracts";

export function resolveCodexServiceTier(
  modelSelection: ModelSelection | undefined,
): "ultrafast" | "fast" | "default" | undefined {
  if (modelSelection?.provider !== "codex" || modelSelection.options?.fastMode === undefined) {
    return undefined;
  }

  // Omitting the tier preserves Codex's previous value, including Fast mode.
  if (!modelSelection.options.fastMode) return "default";
  return modelSelection.options.ultrafastMode === true ? "ultrafast" : "fast";
}
