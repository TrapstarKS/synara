// FILE: botProfile.ts
// Purpose: `synara_bot_profile`, which tells a verified agentes.chat agent who it is for this
//          Synara: its bound projects, defaults, write grants, ceilings and owner notes (BOT-97).
// Layer: External MCP tools; never absolute paths or secrets.

import * as path from "node:path";

import type { ExternalMcpBotBinding, ExternalMcpBotWriteGrant } from "@synara/contracts";
import { Effect } from "effect";

import { mcpToolResultJson, type McpToolCallResult } from "../agentGateway/protocol";
import {
  gatewayToolErrorResult,
  GatewayToolError,
  READ_ONLY_TOOL_ANNOTATIONS,
  type McpToolEntry,
} from "../agentGateway/toolRuntime";
import { resolveServerEnvironmentLabel } from "../environment/Layers/ServerEnvironmentLabel";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery";
import type { ExternalMcpRepositoryShape } from "./Services/ExternalMcpRepository";
import type { ExternalMcpVerifiedClient } from "./Services/ExternalMcpService";

export interface BotProfileContext {
  readonly client: ExternalMcpVerifiedClient;
  readonly caller: { readonly bindings: ReadonlyArray<ExternalMcpBotBinding> } | null;
}

const describeGrant = (grant: ExternalMcpBotWriteGrant, nowMs: number) => ({
  state: grant.state,
  expiresAt: grant.expiresAt,
  // An "on" grant past its expiry no longer allows writes.
  active: grant.state === "on" && (grant.expiresAt === null || Date.parse(grant.expiresAt) > nowMs),
});

// Doc paths are owner-chosen; an absolute one is reduced to its file name so no host path leaks.
export function botProfileDocName(docPath: string): string {
  const absolute =
    path.posix.isAbsolute(docPath) || path.win32.isAbsolute(docPath) || docPath.startsWith("~");
  return absolute ? path.win32.basename(docPath) : docPath;
}

export function buildBotProfile(input: {
  readonly client: ExternalMcpVerifiedClient;
  readonly bindings: ReadonlyArray<ExternalMcpBotBinding>;
  readonly projectTitles: ReadonlyMap<string, string>;
  readonly computerLabel: string;
  readonly pushConfigured: boolean;
  readonly nowMs: number;
}) {
  // Only bindings whose project the integration still grants (the effective client scope).
  const bindings = input.bindings.filter((binding) =>
    input.client.allowedProjectIds.has(binding.projectId),
  );
  if (bindings.length === 0) return { linked: false as const };
  return {
    linked: true as const,
    agentLabel: bindings[0]!.agentLabel,
    computerLabel: input.computerLabel,
    capabilities: [...input.client.capabilities],
    pushConfigured: input.pushConfigured,
    projects: bindings.map((binding) => ({
      projectId: binding.projectId,
      title: input.projectTitles.get(binding.projectId) ?? null,
      defaults: binding.defaults,
      writeGrants: {
        tasks: describeGrant(binding.writeGrants.tasks, input.nowMs),
        interrupt: describeGrant(binding.writeGrants.interrupt, input.nowMs),
        automations: describeGrant(binding.writeGrants.automations, input.nowMs),
        memory: describeGrant(binding.writeGrants.memory, input.nowMs),
      },
      runtimeCeiling: binding.runtimeCeiling,
      envCeiling: binding.envCeiling,
      threadTitleTemplate: binding.threadTitleTemplate,
      docPaths: binding.docPaths.map(botProfileDocName),
      ownerNotes: { source: "owner" as const, text: binding.ownerNotes },
    })),
  };
}

export function makeBotProfileTool(deps: {
  readonly snapshot: Pick<ProjectionSnapshotQueryShape, "getShellSnapshot">;
  readonly repository: Pick<ExternalMcpRepositoryShape, "hasPushDestination">;
  readonly computerLabel?: () => string;
}): McpToolEntry<BotProfileContext, "projects:read"> {
  const computerLabel =
    deps.computerLabel ?? (() => resolveServerEnvironmentLabel({ cwdBaseName: "" }));
  return {
    requiredCapability: "projects:read",
    definition: {
      name: "synara_bot_profile",
      description:
        "Tell this agent who it is for this Synara: the projects it is bound to, per-project defaults, write grants (with expiry), runtime and environment ceilings, thread title template, doc names and the owner's notes, plus the computer it runs on. Returns { linked: false } when no binding applies. Call this before synara_overview.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "Synara bot profile", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (_args, context): Effect.Effect<McpToolCallResult> =>
      Effect.gen(function* () {
        const bindings = context.caller?.bindings ?? [];
        if (bindings.length === 0) return mcpToolResultJson({ linked: false });
        const snapshot = yield* deps.snapshot.getShellSnapshot();
        const pushConfigured = yield* deps.repository.hasPushDestination({
          integrationId: context.client.integration.integrationId,
          bindingIds: bindings.map((binding) => binding.bindingId),
        });
        return mcpToolResultJson(
          buildBotProfile({
            client: context.client,
            bindings,
            projectTitles: new Map(snapshot.projects.map((project) => [project.id, project.title])),
            computerLabel: computerLabel(),
            pushConfigured,
            nowMs: Date.now(),
          }),
        );
      }).pipe(
        Effect.catch(() =>
          Effect.succeed(
            gatewayToolErrorResult(
              new GatewayToolError("profile_unavailable", "The bot profile could not be loaded."),
            ),
          ),
        ),
      ),
  };
}
