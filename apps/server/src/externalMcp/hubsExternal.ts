// FILE: externalMcp/hubsExternal.ts
// Purpose: Hub tools for bots on the external MCP.
//          `hubs:read`: `synara_hub_list` and `synara_hub_read` (a compact config).
//          `hubs:write`: `synara_hub_create` and `synara_hub_update`, applied directly (owner
//          decision 2026-12-09: a bot creates and edits hubs; asking a person first is the
//          bot's own business in agentes.chat). Deleting a hub is not offered.
// Layer: external MCP tools
//
// Scope: a hub is visible only when its own project id is inside the (caller-narrowed)
// project grant; a hidden hub and a missing one read the same. Linked projects named in a
// write must be granted too, and only granted linked ids are ever returned. Responses carry
// no disk paths and no provider start options (which hold binary and home paths); a write
// cannot set provider start options at all, and a worker default that runs locally or
// with full access needs the matching `runtime:*` capability. Writes are rate limited per
// integration, idempotent per requestId (namespaced by integration and agent) and named in
// the hub activity as the bot; the external MCP audit row records the tool and agent.

import { createHash } from "node:crypto";

import {
  type ExternalMcpCapability,
  HubConfigPatch,
  HubSpec,
  type ProjectAgentHubConfigView,
  type ProjectAgentWorkerRouting,
  ProjectAgentRequestId,
  ProjectId,
} from "@synara/contracts";
import { Effect, Schema } from "effect";

import { mcpToolResultJson } from "../agentGateway/protocol.ts";
import { ToolInputError } from "../agentGateway/toolInput.ts";
import {
  GatewayToolError,
  gatewayToolErrorResult,
  type McpToolEntry,
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
} from "../agentGateway/toolRuntime.ts";
import { ProjectAgentServiceError } from "../projectAgent/Errors.ts";
import type { ProjectAgentServiceShape } from "../projectAgent/Services/ProjectAgentService.ts";
import type { BotWriteGrantContext } from "./botGrants.ts";
import { resolveExternalProjectId } from "./projectGrant.ts";
import type {
  ExternalMcpServiceShape,
  ExternalMcpVerifiedClient,
} from "./Services/ExternalMcpService.ts";

export const EXTERNAL_HUB_READ_CAPABILITY = "hubs:read" satisfies ExternalMcpCapability;
export const EXTERNAL_HUB_WRITE_CAPABILITY = "hubs:write" satisfies ExternalMcpCapability;
/** Per-integration cap on hub writes (create + update together). */
export const EXTERNAL_HUB_WRITES_PER_MINUTE = 5;
const HUB_LIST_MAX = 100;

export interface HubToolContext {
  readonly client: ExternalMcpVerifiedClient;
  /** The verified bot caller; absent or null keeps the integration scope (D-96). */
  readonly caller?: BotWriteGrantContext["caller"];
  readonly assertActive: () => Effect.Effect<void, GatewayToolError>;
}

export interface ExternalHubDependencies {
  readonly externalMcp: Pick<ExternalMcpServiceShape, "assertProject" | "assertTaskRead">;
  /** Null when the server runs without hubs; every call then reports `unavailable`. */
  readonly projectAgent: Pick<
    ProjectAgentServiceShape,
    "listSummaries" | "getConfigView" | "applyExternalHubChange"
  > | null;
  readonly now?: () => number;
}

const HubCreateInput = Schema.Struct({ requestId: ProjectAgentRequestId, spec: HubSpec });
// Flat like the agent tool: the patch fields sit next to requestId and projectId.
const HubUpdateInput = Schema.Struct({
  requestId: ProjectAgentRequestId,
  projectId: ProjectId,
  ...HubConfigPatch.fields,
});

const HUB_NOT_AVAILABLE = "Hub is not available to this integration.";

const PROJECT_ID_PROPERTY = {
  type: "string",
  maxLength: 256,
  description: "A hub id from synara_hub_list.",
};
const TARGET_PROPERTY = {
  type: "object",
  description:
    "Model selection: provider, model and optional instanceId (see synara_capabilities).",
};
const WORKER_DEFAULTS_PROPERTY = {
  type: "object",
  description:
    'Worker routing: modelSelection, environment ("worktree" or "local", which needs runtime:local), runtimeMode ("approval-required" or "full-access", which needs runtime:full-access). providerOptions is refused.',
};
const REQUEST_ID_PROPERTY = {
  type: "string",
  maxLength: 256,
  description: "Stable id for this change; retrying with it returns the same result.",
};
const LINKED_PROJECTS_PROPERTY = {
  type: "array",
  maxItems: 16,
  items: { type: "string", maxLength: 256 },
  description: "Repository projects to link; each must be granted to this integration.",
};

// Service messages are written for agents and carry no SQL or paths (causes stay server-side).
const toResult = (error: unknown) =>
  gatewayToolErrorResult(
    error instanceof GatewayToolError
      ? error
      : error instanceof ToolInputError
        ? new GatewayToolError("invalid_arguments", error.message)
        : error instanceof ProjectAgentServiceError
          ? new GatewayToolError(`hub_${(error.code ?? "failed").replace("-", "_")}`, error.message)
          : new GatewayToolError("hub_failed", "The hub request failed."),
  );

// Strips anything that could break the activity line, and caps it.
const actorText = (value: string) =>
  [...value]
    .filter((char) => {
      const code = char.codePointAt(0)!;
      return code >= 0x20 && code !== 0x7f && code !== 0x2028 && code !== 0x2029;
    })
    .join("")
    .trim()
    .slice(0, 80);

/** Who the hub activity names: the bound agent, else the integration. */
export function externalHubActorLabel(
  context: Pick<HubToolContext, "client" | "caller">,
  projectId: string | null,
): string {
  const caller = context.caller ?? null;
  if (caller === null) return `"${actorText(context.client.integration.name)}"`;
  const binding =
    caller.bindings.find((entry) => entry.projectId === projectId) ?? caller.bindings[0];
  const label = binding?.agentLabel ? actorText(binding.agentLabel) : "";
  const agent = actorText(caller.agentId);
  return label ? `"${label}" (agent ${agent})` : `agent ${agent}`;
}

/** The service request id: one hub per (integration, agent, kind, requestId). */
export function externalHubRequestId(
  context: Pick<HubToolContext, "client" | "caller">,
  kind: "create" | "update",
  requestId: string,
): string {
  const digest = createHash("sha256")
    .update(context.client.integration.integrationId)
    .update("\0")
    .update(context.caller?.agentId ?? "")
    .update("\0")
    .update(kind)
    .update("\0")
    .update(requestId)
    .digest("hex")
    .slice(0, 40);
  return `ext-hub-${kind}:${digest}`;
}

type ModelTarget = ProjectAgentHubConfigView["coordinator"]["modelSelection"];
const targetView = (target: ModelTarget) => ({
  provider: target.provider,
  model: target.model,
  ...("instanceId" in target && target.instanceId ? { instanceId: target.instanceId } : {}),
});

/** The bot's view of a hub config: no disk paths, no provider start options. */
export function externalHubConfigView(
  view: ProjectAgentHubConfigView,
  allowedProjectIds: ReadonlySet<string>,
) {
  const workers = view.workers;
  return {
    projectId: view.projectId,
    name: view.name,
    paused: view.meta.pausedAt !== null,
    archived: view.meta.archivedAt !== null,
    enabled: view.meta.enabled,
    coordinator: {
      threadId: view.coordinator.threadId,
      target: targetView(view.coordinator.modelSelection),
      runtimeMode: view.coordinator.runtimeMode,
    },
    workers:
      workers === null
        ? null
        : {
            ...(workers.modelSelection ? { target: targetView(workers.modelSelection) } : {}),
            ...(workers.environment ? { environment: workers.environment } : {}),
            ...(workers.runtimeMode ? { runtimeMode: workers.runtimeMode } : {}),
          },
    limits: view.limits,
    linkedProjectIds: view.linkedProjectIds.filter((id) => allowedProjectIds.has(id)),
    memory: view.memory,
    routines: view.routines,
    revision: view.revision,
  };
}

function assertWorkerDefaults(
  workers: ProjectAgentWorkerRouting | undefined,
  capabilities: ReadonlySet<ExternalMcpCapability>,
): Effect.Effect<void, GatewayToolError> {
  if (workers === undefined) return Effect.void;
  if (workers.providerOptions !== undefined)
    return Effect.fail(
      new GatewayToolError(
        "invalid_arguments",
        "workerDefaults.providerOptions cannot be set from an external integration.",
      ),
    );
  if (workers.environment === "local" && !capabilities.has("runtime:local"))
    return Effect.fail(
      new GatewayToolError("capability_denied", 'environment "local" requires runtime:local.'),
    );
  if (workers.runtimeMode === "full-access" && !capabilities.has("runtime:full-access"))
    return Effect.fail(
      new GatewayToolError(
        "capability_denied",
        'runtimeMode "full-access" requires runtime:full-access.',
      ),
    );
  return Effect.void;
}

export function makeExternalHubTools(
  deps: ExternalHubDependencies,
): ReadonlyArray<McpToolEntry<HubToolContext, ExternalMcpCapability>> {
  const now = deps.now ?? Date.now;
  // ponytail: in-memory sliding window, resets on restart, like the memory write limit.
  const writeTimes = new Map<string, Array<number>>();
  const takeWriteSlot = (integrationId: string) =>
    Effect.suspend(() => {
      const at = now();
      const recent = (writeTimes.get(integrationId) ?? []).filter((t) => at - t < 60_000);
      if (recent.length >= EXTERNAL_HUB_WRITES_PER_MINUTE) {
        writeTimes.set(integrationId, recent);
        return Effect.fail(
          new GatewayToolError("rate_limited", "Too many hub changes; retry in a minute.", {
            retryAfterMs: 60_000 - (at - recent[0]!),
          }),
        );
      }
      writeTimes.set(integrationId, [...recent, at]);
      return Effect.void;
    });

  const requireHubs = () =>
    deps.projectAgent === null
      ? Effect.fail(new GatewayToolError("unavailable", "Hubs are unavailable on this server."))
      : Effect.succeed(deps.projectAgent);

  const run = (
    capability: ExternalMcpCapability,
    context: HubToolContext,
    body: (
      projectAgent: NonNullable<ExternalHubDependencies["projectAgent"]>,
    ) => Effect.Effect<unknown, unknown>,
  ) =>
    Effect.gen(function* () {
      if (!context.client.capabilities.has(capability))
        return yield* Effect.fail(
          new GatewayToolError("capability_denied", `Requires ${capability}.`),
        );
      yield* context.assertActive();
      const projectAgent = yield* requireHubs();
      return mcpToolResultJson(yield* body(projectAgent));
    }).pipe(
      Effect.catch((error) => Effect.succeed(toResult(error))),
      Effect.catchDefect((error) => Effect.succeed(toResult(error))),
    );

  const decode = <A>(schema: Schema.Codec<A, unknown>, args: unknown) =>
    Schema.decodeUnknownEffect(schema)(args, { onExcessProperty: "error" }).pipe(
      Effect.mapError((error) => new ToolInputError(`Invalid arguments: ${error.message}`)),
    );

  // A hub outside the grant, an unconfigured project and a missing one read the same.
  const readVisibleHub = (
    projectAgent: NonNullable<ExternalHubDependencies["projectAgent"]>,
    context: HubToolContext,
    rawProjectId: unknown,
  ) =>
    Effect.gen(function* () {
      const projectId = yield* resolveExternalProjectId(
        deps.externalMcp,
        context.client,
        rawProjectId,
      ).pipe(Effect.mapError(() => new GatewayToolError("hub_not_found", HUB_NOT_AVAILABLE)));
      return yield* projectAgent
        .getConfigView({ projectId, view: "config" }, { kind: "user" })
        .pipe(Effect.mapError(() => new GatewayToolError("hub_not_found", HUB_NOT_AVAILABLE)));
    });

  const assertLinkedGranted = (
    context: HubToolContext,
    linkedProjectIds: ReadonlyArray<string> | undefined,
  ) =>
    Effect.forEach(
      linkedProjectIds ?? [],
      (projectId) =>
        deps.externalMcp
          .assertProject(context.client, projectId)
          .pipe(
            Effect.mapError(
              () =>
                new GatewayToolError(
                  "project_denied",
                  "A linked project is not available to this integration.",
                ),
            ),
          ),
      { discard: true },
    );

  const list: McpToolEntry<HubToolContext, ExternalMcpCapability> = {
    requiredCapability: EXTERNAL_HUB_READ_CAPABILITY,
    definition: {
      name: "synara_hub_list",
      description:
        "List the hubs (each with a coordinator, the hub's commander) inside the projects granted to this integration: id, name, coordinator status and paused flag. Archived hubs are left out. Read one with synara_hub_read.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "List hubs", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (_args, context) =>
      run(EXTERNAL_HUB_READ_CAPABILITY, context, (projectAgent) =>
        projectAgent.listSummaries({}, { kind: "user" }).pipe(
          Effect.map(({ summaries }) => {
            const hubs = summaries
              .filter(
                (summary) =>
                  summary.configured &&
                  !summary.archivedAt &&
                  context.client.allowedProjectIds.has(summary.projectId),
              )
              .map((summary) => ({
                projectId: summary.projectId,
                name: summary.coordinatorName,
                status: summary.coordinatorStatus,
                paused: Boolean(summary.pausedAt),
              }));
            return {
              hubs: hubs.slice(0, HUB_LIST_MAX),
              ...(hubs.length > HUB_LIST_MAX ? { truncated: true } : {}),
            };
          }),
        ),
      ),
  };

  const read: McpToolEntry<HubToolContext, ExternalMcpCapability> = {
    requiredCapability: EXTERNAL_HUB_READ_CAPABILITY,
    definition: {
      name: "synara_hub_read",
      description:
        "Read one hub's compact config: name, paused and archived flags, coordinator and worker targets and runtime modes, limits, linked projects (granted ones only), memory settings, routines (no prompts) and revision. Pass revision as expectedRevision to synara_hub_update.",
      inputSchema: {
        type: "object",
        properties: { projectId: PROJECT_ID_PROPERTY },
        required: ["projectId"],
        additionalProperties: false,
      },
      annotations: { title: "Read hub", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      run(EXTERNAL_HUB_READ_CAPABILITY, context, (projectAgent) =>
        readVisibleHub(projectAgent, context, args.projectId).pipe(
          Effect.map((view) => externalHubConfigView(view, context.client.allowedProjectIds)),
        ),
      ),
  };

  const create: McpToolEntry<HubToolContext, ExternalMcpCapability> = {
    requiredCapability: EXTERNAL_HUB_WRITE_CAPABILITY,
    definition: {
      name: "synara_hub_create",
      description:
        "Create a hub now (no approval in Synara; ask your person first in agentes.chat if the change needs it). spec: name, coordinatorTarget, optional goal, instructions, linkedProjectIds (granted projects only), workerDefaults, maxConcurrentWorkers (1-8), autoMemoryEnabled, pickupThreadId (one of your tasks, handed to the new coordinator). Retrying with the same requestId returns the same hub. The new hub is readable only when this integration's grant covers it (all projects).",
      inputSchema: {
        type: "object",
        properties: {
          requestId: REQUEST_ID_PROPERTY,
          spec: {
            type: "object",
            properties: {
              name: { type: "string", maxLength: 160 },
              goal: { type: "string", maxLength: 8_000 },
              instructions: { type: "string" },
              linkedProjectIds: LINKED_PROJECTS_PROPERTY,
              coordinatorTarget: TARGET_PROPERTY,
              workerDefaults: WORKER_DEFAULTS_PROPERTY,
              maxConcurrentWorkers: { type: "integer", minimum: 1, maximum: 8 },
              autoMemoryEnabled: { type: "boolean" },
              pickupThreadId: { type: "string", maxLength: 256 },
            },
            required: ["name", "coordinatorTarget"],
            additionalProperties: false,
          },
        },
        required: ["requestId", "spec"],
        additionalProperties: false,
      },
      // Archive is reversible and delete is not offered; replaying requestId is a no-op.
      annotations: { title: "Create hub", ...WRITE_TOOL_ANNOTATIONS, destructiveHint: false },
    },
    handler: (args, context) =>
      run(EXTERNAL_HUB_WRITE_CAPABILITY, context, (projectAgent) =>
        Effect.gen(function* () {
          const input = yield* decode(HubCreateInput, args);
          yield* assertLinkedGranted(context, input.spec.linkedProjectIds);
          yield* assertWorkerDefaults(input.spec.workerDefaults, context.client.capabilities);
          if (input.spec.pickupThreadId !== undefined) {
            yield* deps.externalMcp
              .assertTaskRead(context.client, input.spec.pickupThreadId)
              .pipe(
                Effect.mapError(
                  () =>
                    new GatewayToolError(
                      "task_denied",
                      "pickupThreadId must be a task this integration can read.",
                    ),
                ),
              );
          }
          yield* takeWriteSlot(context.client.integration.integrationId);
          const result = yield* projectAgent.applyExternalHubChange({
            kind: "create",
            requestId: externalHubRequestId(context, "create", input.requestId),
            actorLabel: externalHubActorLabel(context, input.spec.linkedProjectIds?.[0] ?? null),
            spec: input.spec,
          });
          return {
            projectId: result.projectId,
            coordinatorThreadId: result.coordinatorThreadId,
            revision: result.revision,
            readable: context.client.allowedProjectIds.has(result.projectId),
          };
        }),
      ),
  };

  const update: McpToolEntry<HubToolContext, ExternalMcpCapability> = {
    requiredCapability: EXTERNAL_HUB_WRITE_CAPABILITY,
    definition: {
      name: "synara_hub_update",
      description:
        "Change a hub now: name, goal, instructions, linkedProjectIds (adds links; granted projects only), coordinatorTarget, workerDefaults, maxConcurrentWorkers (1-8), autoMemoryEnabled, lifecycle (pause, resume, archive, unarchive). expectedRevision comes from synara_hub_read; a stale one fails with nothing applied. Deleting a hub is not supported. Retrying with the same requestId does not apply twice.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: REQUEST_ID_PROPERTY,
          projectId: PROJECT_ID_PROPERTY,
          expectedRevision: { type: "integer", minimum: 0 },
          name: { type: "string", maxLength: 160 },
          goal: { type: "string", maxLength: 8_000 },
          instructions: { type: "string" },
          linkedProjectIds: LINKED_PROJECTS_PROPERTY,
          coordinatorTarget: TARGET_PROPERTY,
          workerDefaults: WORKER_DEFAULTS_PROPERTY,
          maxConcurrentWorkers: { type: "integer", minimum: 1, maximum: 8 },
          autoMemoryEnabled: { type: "boolean" },
          lifecycle: { type: "string", enum: ["pause", "resume", "archive", "unarchive"] },
        },
        required: ["requestId", "projectId", "expectedRevision"],
        additionalProperties: false,
      },
      // Archive is reversible and delete is not offered; replaying requestId is a no-op.
      annotations: { title: "Update hub", ...WRITE_TOOL_ANNOTATIONS, destructiveHint: false },
    },
    handler: (args, context) =>
      run(EXTERNAL_HUB_WRITE_CAPABILITY, context, (projectAgent) =>
        Effect.gen(function* () {
          // Visibility first, so a hidden hub never reveals a decode or revision error.
          yield* readVisibleHub(projectAgent, context, args.projectId);
          const { requestId, projectId, ...patch } = yield* decode(HubUpdateInput, args);
          yield* assertLinkedGranted(context, patch.linkedProjectIds);
          yield* assertWorkerDefaults(patch.workerDefaults, context.client.capabilities);
          yield* takeWriteSlot(context.client.integration.integrationId);
          const result = yield* projectAgent.applyExternalHubChange({
            kind: "update",
            requestId: externalHubRequestId(context, "update", `${projectId}:${requestId}`),
            actorLabel: externalHubActorLabel(context, projectId),
            projectId,
            patch,
          });
          return {
            projectId: result.projectId,
            revision: result.revision,
            appliedFields: result.appliedFields,
          };
        }),
      ),
  };

  return [list, read, create, update];
}
