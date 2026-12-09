import type {
  ExternalMcpBotBinding,
  ExternalMcpCreateTaskInput,
  ModelSelection,
  RuntimeMode,
} from "@synara/contracts";

import { GatewayToolError } from "../agentGateway/toolRuntime.ts";

type Environment = "local" | "worktree";

export interface ExternalCreateTaskTarget {
  readonly provider: string;
  readonly instanceId?: string;
  readonly model: string;
  readonly options?: Record<string, unknown>;
}

export interface ResolvedExternalCreateTask {
  readonly projectId: string;
  readonly target: ExternalCreateTaskTarget;
  readonly environment?: Environment;
  readonly runtimeMode?: RuntimeMode;
}

type Binding = Pick<
  ExternalMcpBotBinding,
  "projectId" | "defaults" | "envCeiling" | "runtimeCeiling"
>;

/**
 * BOT-98 step 1: the project is the input's, or the caller's only bound project. Without a
 * verified caller (or with several bound projects) the caller must name it.
 */
export function resolveExternalCreateTaskProject(
  input: Pick<ExternalMcpCreateTaskInput, "projectId">,
  bindings: ReadonlyArray<Pick<ExternalMcpBotBinding, "projectId">>,
): string {
  if (input.projectId !== undefined) return input.projectId;
  const projectIds = [...new Set(bindings.map((binding) => binding.projectId))];
  if (projectIds.length === 1) return projectIds[0]!;
  throw new GatewayToolError(
    "project_required",
    projectIds.length === 0
      ? "projectId is required: no bot binding supplies a default project."
      : "projectId is required: this agent is bound to more than one project.",
    projectIds.length === 0 ? undefined : { boundProjectIds: projectIds.toSorted() },
  );
}

interface TargetSource {
  readonly provider?: string | undefined;
  readonly instanceId?: string | undefined;
  readonly model?: string | undefined;
  readonly options?: Record<string, unknown> | undefined;
}

// Lower ranks are safer; a request above the binding's ceiling is refused.
const RUNTIME_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  auto: 1,
  "full-access": 2,
};
const ENVIRONMENT_RANK: Record<Environment, number> = { worktree: 0, local: 1 };

/**
 * Why `binding` refuses this environment or runtime mode, or null when both are within its
 * ceilings. Unset values count as the gateway defaults (worktree, approval-required).
 */
export function bindingCeilingError(
  binding: Pick<ExternalMcpBotBinding, "envCeiling" | "runtimeCeiling">,
  request: {
    readonly environment?: Environment | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
  },
): GatewayToolError | null {
  const { environment, runtimeMode } = request;
  if (ENVIRONMENT_RANK[environment ?? "worktree"] > ENVIRONMENT_RANK[binding.envCeiling]) {
    return new GatewayToolError(
      "runtime_denied",
      `Environment "${environment}" is above this bot binding's ceiling "${binding.envCeiling}".`,
    );
  }
  if (RUNTIME_RANK[runtimeMode ?? "approval-required"] > RUNTIME_RANK[binding.runtimeCeiling]) {
    return new GatewayToolError(
      "runtime_denied",
      `Runtime mode "${runtimeMode}" is above this bot binding's ceiling "${binding.runtimeCeiling}".`,
    );
  }
  return null;
}

/**
 * BOT-98 steps 2-3. Model, provider and options come from input > binding.defaults > the
 * project's defaultModelSelection; a source only counts when its provider matches the one
 * already chosen. environment/runtimeMode come from input > binding.defaults and stay within the
 * binding's ceilings. Unset values fall through to the gateway defaults (worktree,
 * approval-required), which are below every ceiling.
 */
export function resolveExternalCreateTask(input: {
  readonly request: ExternalMcpCreateTaskInput;
  readonly projectId: string;
  readonly binding: Binding | null;
  readonly projectDefault: ModelSelection | null;
}): ResolvedExternalCreateTask {
  const { request, binding } = input;
  const defaults = binding?.defaults;
  const projectDefault = input.projectDefault;
  const sources: ReadonlyArray<TargetSource> = [
    {
      provider: request.provider,
      instanceId: request.instanceId,
      model: request.model,
      options: request.options,
    },
    ...(defaults ? [defaults] : []),
    ...(projectDefault
      ? [
          {
            provider: projectDefault.provider,
            instanceId: projectDefault.instanceId,
            model: projectDefault.model,
            options: projectDefault.options as Record<string, unknown> | undefined,
          },
        ]
      : []),
  ];
  const provider = sources.find((source) => source.provider !== undefined)?.provider;
  if (provider === undefined) {
    throw new GatewayToolError(
      "model_required",
      "provider and model are required: neither the bot binding nor the project has a default model.",
    );
  }
  // Sources pinned to another provider cannot lend a model, instance or options.
  const matching = sources.filter(
    (source) => source.provider === undefined || source.provider === provider,
  );
  const model = matching.find((source) => source.model !== undefined)?.model;
  if (model === undefined) {
    throw new GatewayToolError(
      "model_required",
      `model is required: no default model for provider "${provider}" in the bot binding or the project.`,
    );
  }
  const instanceId = matching.find((source) => source.instanceId !== undefined)?.instanceId;
  const options = matching.find((source) => source.options !== undefined)?.options;

  const environment = request.environment ?? defaults?.environment;
  const runtimeMode = request.runtimeMode ?? defaults?.runtimeMode;
  if (binding !== null) {
    const ceilingError = bindingCeilingError(binding, { environment, runtimeMode });
    if (ceilingError !== null) throw ceilingError;
  }
  return {
    projectId: input.projectId,
    target: {
      provider,
      ...(instanceId !== undefined ? { instanceId } : {}),
      model,
      ...(options !== undefined ? { options } : {}),
    },
    ...(environment !== undefined ? { environment } : {}),
    ...(runtimeMode !== undefined ? { runtimeMode } : {}),
  };
}
