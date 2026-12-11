import {
  DEFAULT_CODEX_ACCOUNT_ID,
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelSelection,
  type ProviderStartOptions,
  type ProviderKind,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@synara/contracts";
import * as Equal from "effect/Equal";
import { normalizeModelSlug, stripClaudeContextWindowSuffix } from "./model";
import { deepMerge, type DeepPartial } from "./Struct";
import { defaultInstanceIdForProvider, deriveProviderInstances } from "./providerInstances";

function defaultModelForProvider(provider: ProviderKind): string | undefined {
  // OMP resolves its model through role config, so a provider switch keeps the
  // current model rather than inventing a default.
  if (provider === "omp") return undefined;
  return provider === "pi" ? "openai/gpt-5.5" : DEFAULT_MODEL_BY_PROVIDER[provider];
}

type ClaudeModelSettingsPatch = NonNullable<
  NonNullable<NonNullable<ServerSettingsPatch["providers"]>["claudeAgent"]>["modelSettings"]
>;

// Merges per model under the canonical slug: `null` drops that model's entry, a
// value replaces it, and models absent from the patch stay as they were.
function mergeClaudeModelSettings(
  current: ServerSettings["providers"]["claudeAgent"]["modelSettings"],
  patch: ClaudeModelSettingsPatch,
): ServerSettings["providers"]["claudeAgent"]["modelSettings"] {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const slug = normalizeModelSlug(stripClaudeContextWindowSuffix(key), "claudeAgent");
    if (!slug) continue;
    if (value === null) delete next[slug];
    else next[slug] = value;
  }
  return next;
}

function withoutBasicSlot(
  slots: ServerSettings["providers"]["claudeAgent"]["autoRouting"]["slots"],
): ServerSettings["providers"]["claudeAgent"]["autoRouting"]["slots"] {
  const { basic: _basic, ...rest } = slots;
  return rest;
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(
    patch &&
    (patch.provider !== undefined || patch.instanceId !== undefined || patch.model !== undefined),
  );
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings {
  const selectionPatch = patch.textGenerationModelSelection;
  const merged = deepMerge(current, patch as DeepPartial<ServerSettings>);
  const withInstances: ServerSettings =
    patch.providerInstances !== undefined
      ? { ...merged, providerInstances: patch.providerInstances }
      : merged;
  const claudeModelSettings = patch.providers?.claudeAgent?.modelSettings;
  const withModelSettings: ServerSettings =
    claudeModelSettings !== undefined
      ? {
          ...withInstances,
          providers: {
            ...withInstances.providers,
            claudeAgent: {
              ...withInstances.providers.claudeAgent,
              modelSettings: mergeClaudeModelSettings(
                current.providers.claudeAgent.modelSettings,
                claudeModelSettings,
              ),
            },
          },
        }
      : withInstances;
  // `slots.basic: null` clears the optional Basic Auto slot; a deep merge would keep it.
  const clearBasicSlot = patch.providers?.claudeAgent?.autoRouting?.slots?.basic === null;
  const withAutoRouting: ServerSettings = clearBasicSlot
    ? {
        ...withModelSettings,
        providers: {
          ...withModelSettings.providers,
          claudeAgent: {
            ...withModelSettings.providers.claudeAgent,
            autoRouting: {
              ...withModelSettings.providers.claudeAgent.autoRouting,
              slots: withoutBasicSlot(withModelSettings.providers.claudeAgent.autoRouting.slots),
            },
          },
        },
      }
    : withModelSettings;
  const newThreadSelections = patch.newThreadDefaults?.modelSelectionByProvider;
  const orchestraWorker = patch.newThreadDefaults?.orchestraWorker;
  // A deep merge would keep options the client just cleared (fast mode off, an
  // effort reset), so each patched selection replaces the stored one whole.
  const next: ServerSettings =
    newThreadSelections !== undefined || orchestraWorker !== undefined
      ? {
          ...withAutoRouting,
          newThreadDefaults: {
            ...withAutoRouting.newThreadDefaults,
            ...(newThreadSelections !== undefined && {
              modelSelectionByProvider: {
                ...current.newThreadDefaults.modelSelectionByProvider,
                ...newThreadSelections,
              },
            }),
            ...(orchestraWorker !== undefined && { orchestraWorker }),
          },
        }
      : withAutoRouting;
  if (!selectionPatch) {
    return next;
  }

  const patchedInstanceId =
    selectionPatch.instanceId ??
    (selectionPatch.provider
      ? defaultInstanceIdForProvider(selectionPatch.provider)
      : current.textGenerationModelSelection.instanceId);
  const patchedInstance =
    patchedInstanceId !== undefined
      ? deriveProviderInstances(next).find((instance) => instance.instanceId === patchedInstanceId)
      : undefined;
  const provider =
    patchedInstance?.driver ??
    selectionPatch.provider ??
    current.textGenerationModelSelection.provider;
  const instanceId = patchedInstance?.instanceId ?? patchedInstanceId;
  const providerChanged = provider !== current.textGenerationModelSelection.provider;
  const model =
    selectionPatch.model ??
    (providerChanged ? defaultModelForProvider(provider) : undefined) ??
    current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : (selectionPatch.options ?? current.textGenerationModelSelection.options);

  return {
    ...next,
    textGenerationModelSelection: {
      provider,
      ...(instanceId !== undefined ? { instanceId } : {}),
      model,
      ...(options !== undefined ? { options } : {}),
    } as ModelSelection,
  };
}

/**
 * Whether a change touched more than the shared new-chat defaults. Those change
 * with every composer pick on any client and matter only to clients, so work
 * that follows settings (provider probes, refetches) can skip them.
 */
export function settingsChangedBeyondNewThreadDefaults<
  Settings extends { readonly newThreadDefaults: unknown },
>(previous: Settings, next: Settings): boolean {
  const { newThreadDefaults: _previousDefaults, ...previousRest } = previous;
  const { newThreadDefaults: _nextDefaults, ...nextRest } = next;
  return !Equal.equals(previousRest, nextRest);
}

/** Server-owned launch options derived from the persisted non-secret settings snapshot. */
export function providerStartOptionsFromServerSettings(
  settings: ServerSettings,
): ProviderStartOptions {
  const { providers } = settings;
  const selectedCodexAccount =
    providers.codex.selectedAccountId === DEFAULT_CODEX_ACCOUNT_ID
      ? undefined
      : providers.codex.accounts.find(
          (account) => account.id === providers.codex.selectedAccountId,
        );
  const codexBinaryPath = providers.codex.binaryPath.trim();
  const codexHomePath = (selectedCodexAccount?.homePath || providers.codex.homePath).trim();
  const claudeBinaryPath = providers.claudeAgent.binaryPath.trim();
  return {
    codex: {
      ...(codexBinaryPath ? { binaryPath: codexBinaryPath } : {}),
      ...(codexHomePath ? { homePath: codexHomePath } : {}),
      ...(selectedCodexAccount?.shadowHomePath
        ? { shadowHomePath: selectedCodexAccount.shadowHomePath }
        : {}),
      ...(selectedCodexAccount ? { accountId: selectedCodexAccount.id } : {}),
    },
    claudeAgent: {
      ...(claudeBinaryPath ? { binaryPath: claudeBinaryPath } : {}),
      ...(providers.claudeAgent.homePath.trim()
        ? { homePath: providers.claudeAgent.homePath.trim() }
        : {}),
      enableArtifacts: providers.claudeAgent.enableArtifacts,
      enableChrome: providers.claudeAgent.enableChrome,
    },
    cursor: {
      ...(providers.cursor.binaryPath ? { binaryPath: providers.cursor.binaryPath } : {}),
      ...(providers.cursor.apiEndpoint ? { apiEndpoint: providers.cursor.apiEndpoint } : {}),
    },
    antigravity: {
      ...(providers.antigravity.binaryPath ? { binaryPath: providers.antigravity.binaryPath } : {}),
    },
    grok: {
      ...(providers.grok.binaryPath ? { binaryPath: providers.grok.binaryPath } : {}),
    },
    droid: {
      ...(providers.droid.binaryPath ? { binaryPath: providers.droid.binaryPath } : {}),
    },
    opencode: {
      ...(providers.opencode.binaryPath ? { binaryPath: providers.opencode.binaryPath } : {}),
      ...(providers.opencode.serverUrl ? { serverUrl: providers.opencode.serverUrl } : {}),
      experimentalWebSockets: providers.opencode.experimentalWebSockets,
    },
    pi: {
      ...(providers.pi.binaryPath ? { binaryPath: providers.pi.binaryPath } : {}),
      ...(providers.pi.agentDir ? { agentDir: providers.pi.agentDir } : {}),
    },
    devin: {
      ...(providers.devin.binaryPath ? { binaryPath: providers.devin.binaryPath } : {}),
    },
    // ChatGPT web sessions are configured by their own settings (tunnel mode,
    // browser URL); no launch options are derived here.
    chatgpt: {},
    omp: {
      ...(providers.omp.binaryPath ? { binaryPath: providers.omp.binaryPath } : {}),
      ...(providers.omp.agentDir ? { agentDir: providers.omp.agentDir } : {}),
    },
  };
}
