import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  EXTERNAL_MCP_AUDIENCE,
  ModelSelection,
  ProjectId,
  type ExternalMcpBotBinding,
  type ExternalMcpCapability,
  type ExternalMcpCreateIntegrationResult,
  type ExternalMcpIntegration,
  type ExternalMcpPairResult,
  HOSTED_BOTS_MAX_TEXT_LENGTH,
  type HostedBotsSynaraThread,
  ThreadId,
} from "@synara/contracts";
import { EXTERNAL_MCP_TOOL_CAPABILITIES } from "@synara/shared/externalMcpToolAccess";
import { runtimeModeEscalatesPrivilege } from "@synara/shared/runtimeMode";
import { Effect, Exit, Layer, Option, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { resolveAgentGatewayTarget } from "../../agentGateway/targetResolver.ts";
import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderDiscoveryService } from "../../provider/Services/ProviderDiscoveryService.ts";
import { createJtiCache, verifyExternalMcpCallerStatement } from "../callerIdentity.ts";
import { makeExternalMcpProviderAvailabilityLoader } from "../providerAvailability.ts";
import { ExternalMcpRepository } from "../Services/ExternalMcpRepository.ts";
import {
  ExternalMcpError,
  ExternalMcpService,
  type ExternalMcpServiceShape,
  type ExternalMcpVerifiedClient,
} from "../Services/ExternalMcpService.ts";
import type { ExternalMcpIntegrationRecord } from "../Services/ExternalMcpRepository.ts";
import { externalMcpLauncher, externalMcpShellCommand } from "../launcher.ts";
import {
  removeDestinationsForIntegration,
  sweepRevokedPushDestinations,
} from "../push/destinations.ts";

const DEFAULT_EXPIRY_DAYS = 30;
const PAIRING_TTL_MS = 10 * 60 * 1_000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
const DEFAULT_ACTIVE_TASK_LIMIT = 2;
const CREDENTIAL_PREFIX = "syn_mcp_v1_";
const PAIRING_PREFIX = "syn_pair_v1_";
const AUDIT_RETENTION_MS = 30 * 86_400_000;
const CALLER_META_KEY = "chat.agentes/caller";
const CALLER_JTI_TTL_MS = 120_000;
const CALLER_SECRET_MIN_CHARS = 32;

// What a binding may ever hold: every capability some external tool requires (access != off),
// plus runtime:* so the binding's runtime/env ceilings can be granted. Not validated against
// the integration's current grant: that intersection applies per call (BOT-95).
const BOT_BINDING_CAPABILITY_CEILING: ReadonlySet<ExternalMcpCapability> = new Set([
  ...EXTERNAL_MCP_TOOL_CAPABILITIES,
  "runtime:local",
  "runtime:full-access",
]);

export const externalMcpCallerSecretName = (integrationId: string) =>
  `external-mcp-caller:${integrationId}`;

// Relative, inside the project root: no absolute, drive, home or `..` segments.
export function isSafeBindingDocPath(docPath: string): boolean {
  if (/^([\\/~]|[A-Za-z]:)/.test(docPath)) return false;
  return docPath.split(/[\\/]/).every((segment) => segment !== "..");
}

export function hashExternalMcpSecret(secret: string): string {
  return createHash("sha256")
    .update(EXTERNAL_MCP_AUDIENCE)
    .update("\0")
    .update(secret)
    .digest("hex");
}

function randomOpaque(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

function toExternalMcpError(
  code: string,
  message: string,
  status: NonNullable<ExternalMcpError["status"]>,
  cause?: unknown,
) {
  return new ExternalMcpError({ code, message, status, ...(cause === undefined ? {} : { cause }) });
}

export const makeExternalMcpService = Effect.gen(function* () {
  const repository = yield* ExternalMcpRepository;
  const snapshotQuery = yield* ProjectionSnapshotQuery;
  const config = yield* ServerConfig;
  const secretStore = yield* ServerSecretStore;
  const providerDiscovery = yield* ProviderDiscoveryService;
  const loadProviderAvailabilities = yield* makeExternalMcpProviderAvailabilityLoader;
  // One replay cache per process (the service is a process singleton).
  const callerJtiCache = createJtiCache(CALLER_JTI_TTL_MS);
  const sql = yield* SqlClient.SqlClient;

  // Boot retry of the revocation cascade (BOT-48): destinations of revoked integrations
  // whose secrets could not be removed earlier. A failure must not block the server.
  yield* sweepRevokedPushDestinations(secretStore).pipe(
    Effect.tap((result) =>
      result.removedDestinations + result.retainedDestinations > 0
        ? Effect.logInfo("external MCP push revocation sweep", { ...result })
        : Effect.void,
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("external MCP push revocation sweep failed", { cause }),
    ),
  );

  const loadProjectsById = () =>
    repository.listActiveProjects().pipe(
      Effect.map((projects) => new Map(projects.map((project) => [project.id, project]))),
      Effect.mapError((cause) =>
        toExternalMcpError("repository_error", "Could not load Synara projects.", 500, cause),
      ),
    );

  const toVerified = (
    integration: ExternalMcpIntegrationRecord,
  ): Effect.Effect<ExternalMcpVerifiedClient, ExternalMcpError> =>
    Effect.gen(function* () {
      const allowedProjectIds: ReadonlySet<string> =
        integration.projectScope === "all"
          ? new Set((yield* loadProjectsById()).keys())
          : new Set(integration.projectIds);
      return {
        integration,
        capabilities: new Set(integration.capabilities),
        allowedProjectIds,
      };
    });

  const toView = (
    record: ExternalMcpIntegrationRecord,
    projectsById: ReadonlyMap<string, { readonly id: string; readonly title: string }>,
  ): ExternalMcpIntegration => ({
    integrationId: record.integrationId,
    name: record.name,
    audience: record.audience,
    capabilities: [...record.capabilities],
    projectScope: record.projectScope,
    allowedProjects:
      record.projectScope === "all"
        ? [...projectsById.values()].map((project) => ({
            projectId: ProjectId.makeUnsafe(project.id),
            title: project.title,
          }))
        : record.projectIds.flatMap((projectId) => {
            const project = projectsById.get(projectId);
            return project
              ? [{ projectId: ProjectId.makeUnsafe(project.id), title: project.title }]
              : [];
          }),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    lastUsedAt: record.lastUsedAt,
    pairedAt: record.pairedAt,
    revokedAt: record.revokedAt,
    rateLimitPerMinute: record.rateLimitPerMinute,
    concurrencyLimit: record.concurrencyLimit,
    clientKind: record.clientKind,
    stdio: externalMcpLauncher([
      "mcp",
      "serve",
      "--integration",
      record.integrationId,
      "--home-dir",
      config.baseDir,
    ]),
  });

  const makeSetup = (
    record: ExternalMcpIntegrationRecord,
    projectsById: ReadonlyMap<string, { readonly id: string; readonly title: string }>,
    pairingCode: string,
    pairingExpiresAt: string,
  ): ExternalMcpCreateIntegrationResult => {
    const stdio = externalMcpLauncher([
      "mcp",
      "serve",
      "--integration",
      record.integrationId,
      "--home-dir",
      config.baseDir,
    ]);
    const pair = externalMcpLauncher([
      "mcp",
      "pair",
      "--code",
      pairingCode,
      "--home-dir",
      config.baseDir,
    ]);
    return {
      integration: { ...toView(record, projectsById), stdio },
      pairingCode,
      pairingExpiresAt,
      setupCommand: externalMcpShellCommand(pair),
      stdio,
    };
  };

  const createIntegration: ExternalMcpServiceShape["createIntegration"] = (input) =>
    Effect.gen(function* () {
      const projectScope = input.projectScope ?? "selected";
      const projectIds = projectScope === "all" ? [] : [...new Set(input.projectIds ?? [])];
      const capabilities = [...new Set(input.capabilities)] as ReadonlyArray<ExternalMcpCapability>;
      const projectsById = yield* loadProjectsById();
      if (projectScope === "selected") {
        if (projectIds.length === 0) {
          return yield* toExternalMcpError(
            "invalid_scope",
            "Select at least one project or grant access to all projects.",
            400,
          );
        }
        const missingProject = projectIds.find((projectId) => !projectsById.has(projectId));
        if (missingProject) {
          return yield* toExternalMcpError(
            "project_not_found",
            `Project "${missingProject}" was not found.`,
            400,
          );
        }
      }
      if (capabilities.includes("tasks:create") && !capabilities.includes("projects:read")) {
        return yield* toExternalMcpError(
          "invalid_scope",
          'The "tasks:create" capability requires "projects:read".',
          400,
        );
      }
      if (capabilities.includes("tasks:message") && !capabilities.includes("tasks:read")) {
        return yield* toExternalMcpError(
          "invalid_scope",
          'The "tasks:message" capability requires "tasks:read".',
          400,
        );
      }
      const now = new Date();
      const createdAt = now.toISOString();
      const expiresAt = new Date(
        now.getTime() + (input.expiresInDays ?? DEFAULT_EXPIRY_DAYS) * 86_400_000,
      ).toISOString();
      const pairingExpiresAt = new Date(now.getTime() + PAIRING_TTL_MS).toISOString();
      const integrationId = `mcp_int_${randomUUID()}`;
      const pairingCode = randomOpaque(PAIRING_PREFIX);
      yield* repository
        .createIntegration({
          integrationId,
          name: input.name,
          clientKind: input.clientKind ?? "other",
          audience: EXTERNAL_MCP_AUDIENCE,
          capabilities,
          projectScope,
          projectIds,
          pairingHash: hashExternalMcpSecret(pairingCode),
          createdAt,
          expiresAt,
          pairingExpiresAt,
          rateLimitPerMinute: DEFAULT_RATE_LIMIT_PER_MINUTE,
          concurrencyLimit: DEFAULT_ACTIVE_TASK_LIMIT,
        })
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "repository_error",
              "Could not create the external MCP integration.",
              500,
              cause,
            ),
          ),
        );
      const record = yield* repository.getIntegrationById(integrationId).pipe(
        Effect.mapError((cause) =>
          toExternalMcpError("repository_error", "Could not read the new integration.", 500, cause),
        ),
        Effect.flatMap((record) =>
          record
            ? Effect.succeed(record)
            : Effect.fail(
                toExternalMcpError(
                  "repository_error",
                  "The new integration could not be read back.",
                  500,
                ),
              ),
        ),
      );
      return makeSetup(record, projectsById, pairingCode, pairingExpiresAt);
    });

  const listProjects: ExternalMcpServiceShape["listProjects"] = () =>
    repository
      .listActiveProjects()
      .pipe(
        Effect.mapError((cause) =>
          toExternalMcpError("repository_error", "Could not load Synara projects.", 500, cause),
        ),
      );

  const listIntegrations: ExternalMcpServiceShape["listIntegrations"] = () =>
    Effect.all([repository.listIntegrations(), loadProjectsById()]).pipe(
      Effect.map(([records, projectsById]) =>
        records.map((record) => toView(record, projectsById)),
      ),
      Effect.mapError((cause) =>
        cause instanceof ExternalMcpError
          ? cause
          : toExternalMcpError(
              "repository_error",
              "Could not list external MCP integrations.",
              500,
              cause,
            ),
      ),
    );

  // Revoking twice is safe: the second call returns false and re-runs the cascade, which
  // retries any destination whose secrets could not be removed the first time.
  const revokeOnly = (integrationId: string) =>
    Effect.gen(function* () {
      const revoked = yield* repository.revokeIntegration({
        integrationId,
        revokedAt: new Date().toISOString(),
      });
      yield* removeDestinationsForIntegration(secretStore, integrationId);
      return revoked;
    }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((cause) =>
        toExternalMcpError(
          "repository_error",
          "Could not revoke the external MCP integration.",
          500,
          cause,
        ),
      ),
    );

  const secretStoreFailure = (message: string) => (cause: unknown) =>
    toExternalMcpError("secret_store_error", message, 500, cause);

  // Copies the caller secret first, so the moved caller identity never points at a missing
  // secret; the old copy is removed only after the old integration is revoked.
  const replaceIntegration = (fromIntegrationId: string, toIntegrationId: string) =>
    Effect.gen(function* () {
      const target = yield* requireActiveIntegration(toIntegrationId);
      if (target.credentialHash === null || fromIntegrationId === toIntegrationId) {
        return yield* toExternalMcpError(
          "invalid_replacement",
          "The replacement integration must be a different, paired integration.",
          409,
        );
      }
      const oldSecret = yield* secretStore
        .get(externalMcpCallerSecretName(fromIntegrationId))
        .pipe(Effect.mapError(secretStoreFailure("Could not read the caller secret.")));
      if (oldSecret !== null) {
        yield* secretStore
          .set(externalMcpCallerSecretName(toIntegrationId), oldSecret)
          .pipe(Effect.mapError(secretStoreFailure("Could not store the caller secret.")));
      }
      const moved = yield* repository
        .transferIntegrationState({ fromIntegrationId, toIntegrationId })
        .pipe(Effect.mapError(repositoryFailure("Could not move the integration state.")));
      if (!moved) {
        return yield* toExternalMcpError(
          "integration_not_found",
          `Integration "${toIntegrationId}" is not active.`,
          404,
        );
      }
      const revoked = yield* revokeOnly(fromIntegrationId);
      yield* secretStore
        .remove(externalMcpCallerSecretName(fromIntegrationId))
        .pipe(Effect.mapError(secretStoreFailure("Could not remove the caller secret.")));
      return revoked;
    });

  const revokeIntegration: ExternalMcpServiceShape["revokeIntegration"] = (
    integrationId,
    options,
  ) =>
    options?.replacedByIntegrationId === undefined
      ? revokeOnly(integrationId)
      : replaceIntegration(integrationId, options.replacedByIntegrationId);

  const getBotCapabilities: ExternalMcpServiceShape["getBotCapabilities"] = (integrationId) =>
    Effect.gen(function* () {
      yield* requireActiveIntegration(integrationId);
      const callerConfig = yield* repository
        .getCallerIdentityConfig(integrationId)
        .pipe(Effect.mapError(repositoryFailure("Could not read the caller identity.")));
      const bindings = yield* repository
        .listBotBindings(integrationId)
        .pipe(Effect.mapError(repositoryFailure("Could not read bot bindings.")));
      const union = new Set<ExternalMcpCapability>();
      for (const binding of bindings) {
        for (const capability of binding.capabilities) {
          if (BOT_BINDING_CAPABILITY_CEILING.has(capability)) union.add(capability);
        }
      }
      return {
        callerRequired: callerConfig?.required === true,
        unionCapabilities: [...union].toSorted(),
      };
    });

  const refreshPairing: ExternalMcpServiceShape["refreshPairing"] = ({ integrationId }) =>
    Effect.gen(function* () {
      const record = yield* repository
        .getIntegrationById(integrationId)
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError("repository_error", "Could not read the integration.", 500, cause),
          ),
        );
      if (
        !record ||
        record.revokedAt !== null ||
        record.credentialHash !== null ||
        record.expiresAt <= new Date().toISOString()
      ) {
        return yield* toExternalMcpError(
          "pairing_unavailable",
          "Only an active, not-yet-paired integration can receive a new pairing code.",
          409,
        );
      }
      const now = new Date();
      const pairingCode = randomOpaque(PAIRING_PREFIX);
      const pairingExpiresAt = new Date(now.getTime() + PAIRING_TTL_MS).toISOString();
      const refreshed = yield* repository
        .refreshPairingCode({
          integrationId,
          pairingHash: hashExternalMcpSecret(pairingCode),
          createdAt: now.toISOString(),
          expiresAt: pairingExpiresAt,
        })
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError("repository_error", "Could not refresh pairing.", 500, cause),
          ),
        );
      if (!refreshed) {
        return yield* toExternalMcpError(
          "pairing_unavailable",
          "The integration was paired, revoked, or expired before pairing could be refreshed.",
          409,
        );
      }
      return makeSetup(record, yield* loadProjectsById(), pairingCode, pairingExpiresAt);
    });

  const pair: ExternalMcpServiceShape["pair"] = (pairingCode, credential) =>
    Effect.gen(function* () {
      if (!pairingCode.startsWith(PAIRING_PREFIX) || !credential.startsWith(CREDENTIAL_PREFIX)) {
        return yield* toExternalMcpError(
          "pairing_invalid",
          "The external MCP pairing code is invalid or expired.",
          401,
        );
      }
      const now = new Date().toISOString();
      const record = yield* repository
        .consumePairingCode({
          pairingHash: hashExternalMcpSecret(pairingCode),
          credentialHash: hashExternalMcpSecret(credential),
          now,
        })
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "repository_error",
              "Could not complete external MCP pairing.",
              500,
              cause,
            ),
          ),
        );
      if (!record || record.credentialHash !== hashExternalMcpSecret(credential)) {
        return yield* toExternalMcpError(
          "pairing_invalid",
          "The external MCP pairing code is invalid or expired.",
          401,
        );
      }
      return {
        integrationId: record.integrationId,
        name: record.name,
        credential,
        expiresAt: record.expiresAt,
      } satisfies ExternalMcpPairResult;
    });

  const verifyCredential: ExternalMcpServiceShape["verifyCredential"] = (credential) =>
    Effect.gen(function* () {
      if (!credential.startsWith(CREDENTIAL_PREFIX)) {
        return yield* toExternalMcpError(
          "external_credential_invalid",
          "Missing, expired, revoked, or invalid external MCP credential.",
          401,
        );
      }
      const now = new Date().toISOString();
      const integration = yield* repository
        .getActiveIntegrationByCredentialHash({
          credentialHash: hashExternalMcpSecret(credential),
          now,
        })
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "repository_error",
              "Could not validate the external MCP credential.",
              500,
              cause,
            ),
          ),
        );
      if (!integration || integration.audience !== EXTERNAL_MCP_AUDIENCE) {
        return yield* toExternalMcpError(
          "external_credential_invalid",
          "Missing, expired, revoked, or invalid external MCP credential.",
          401,
        );
      }
      yield* repository
        .touchLastUsed({ integrationId: integration.integrationId, usedAt: now })
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "repository_error",
              "Could not update integration usage.",
              500,
              cause,
            ),
          ),
        );
      return yield* toVerified(integration);
    });

  const assertActive: ExternalMcpServiceShape["assertActive"] = (integrationId) =>
    repository.getIntegrationById(integrationId).pipe(
      Effect.mapError((cause) =>
        toExternalMcpError("repository_error", "Could not validate integration state.", 500, cause),
      ),
      Effect.flatMap((integration) => {
        const active =
          integration &&
          integration.audience === EXTERNAL_MCP_AUDIENCE &&
          integration.credentialHash !== null &&
          integration.revokedAt === null &&
          integration.expiresAt > new Date().toISOString();
        return active
          ? Effect.void
          : Effect.fail(
              toExternalMcpError(
                "external_credential_inactive",
                "The external MCP integration was revoked or expired.",
                401,
              ),
            );
      }),
    );

  const assertProject: ExternalMcpServiceShape["assertProject"] = (client, projectId) =>
    client.allowedProjectIds.has(projectId)
      ? Effect.void
      : Effect.fail(
          toExternalMcpError(
            "project_denied",
            `This integration is not authorized for project "${projectId}".`,
            403,
          ),
        );

  const taskDenied = (threadId: string) =>
    Effect.fail(
      toExternalMcpError(
        "task_denied",
        `This integration is not authorized to read task "${threadId}".`,
        403,
      ),
    );

  // Reading a task the caller did not create takes `tasks:read-project` on the task's project.
  // A bound caller needs it on that project's own binding, not just on any of its bindings.
  const canReadProjectTasks = (client: ExternalMcpVerifiedClient, projectId: string) => {
    if (!client.capabilities.has("tasks:read-project")) return false;
    if (!client.allowedProjectIds.has(projectId)) return false;
    const bindings = client.caller?.bindings ?? [];
    return (
      bindings.length === 0 ||
      bindings.some(
        (binding) =>
          binding.projectId === projectId && binding.capabilities.includes("tasks:read-project"),
      )
    );
  };

  const assertTaskRead: ExternalMcpServiceShape["assertTaskRead"] = (client, threadId) =>
    repository.getTask({ integrationId: client.integration.integrationId, threadId }).pipe(
      Effect.mapError((cause) =>
        toExternalMcpError("repository_error", "Could not verify task ownership.", 500, cause),
      ),
      Effect.flatMap((task) => {
        // Ownership does not disappear merely because compensation marked the
        // durable task failed. If cleanup is incomplete, the issuing integration
        // must retain read/wait authority over its stranded thread.
        if (task !== null) {
          // Ownership never outlives the project grant: a project the owner removed from the
          // integration (or this caller's bindings) is closed to its old tasks too.
          if (!client.allowedProjectIds.has(task.projectId)) return taskDenied(threadId);
          // A legacy task (no creating agent) and a call without caller identity keep the
          // integration-wide ownership; otherwise only the creating agent owns the task.
          const owner = task.callerAgentId;
          if (owner === null || client.caller === undefined || owner === client.caller.agentId) {
            return Effect.void;
          }
          return canReadProjectTasks(client, task.projectId) ? Effect.void : taskDenied(threadId);
        }
        if (!client.capabilities.has("tasks:read-project")) return taskDenied(threadId);
        return snapshotQuery.getThreadShellById(ThreadId.makeUnsafe(threadId)).pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "repository_error",
              "Could not verify the task project.",
              500,
              cause,
            ),
          ),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  toExternalMcpError("task_not_found", `Task "${threadId}" was not found.`, 404),
                ),
              onSome: (thread) =>
                canReadProjectTasks(client, thread.projectId) ? Effect.void : taskDenied(threadId),
            }),
          ),
        );
      }),
    );

  const listOwnedTaskThreadIds: ExternalMcpServiceShape["listOwnedTaskThreadIds"] = (client) =>
    repository
      .listTaskThreadIds({
        integrationId: client.integration.integrationId,
        ...(client.caller ? { callerAgentId: client.caller.agentId } : {}),
      })
      .pipe(
        Effect.map((threadIds) => new Set(threadIds)),
        Effect.mapError((cause) =>
          toExternalMcpError("repository_error", "Could not list the caller's tasks.", 500, cause),
        ),
      );

  const beginAudit: ExternalMcpServiceShape["beginAudit"] = (client, metadata) =>
    Effect.gen(function* () {
      yield* assertActive(client.integration.integrationId);
      const auditId = `mcp_audit_${randomUUID()}`;
      const nowDate = new Date();
      const windowId = Math.floor(nowDate.getTime() / 60_000);
      const admitted = yield* repository
        .beginAudit({
          auditId,
          integrationId: client.integration.integrationId,
          tool: metadata.tool,
          requestId: metadata.requestId ?? null,
          projectId: metadata.projectId ?? null,
          runtimeMode: metadata.runtimeMode ?? null,
          environment: metadata.environment ?? null,
          callerAgentId: metadata.callerAgentId ?? null,
          now: nowDate.toISOString(),
          windowId,
          rateLimitAuditId: `mcp_rate_${client.integration.integrationId}_${windowId}`,
          retentionCutoff: new Date(nowDate.getTime() - AUDIT_RETENTION_MS).toISOString(),
          rateLimitPerMinute: client.integration.rateLimitPerMinute,
        })
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "repository_error",
              "Could not record MCP audit metadata.",
              500,
              cause,
            ),
          ),
        );
      if (!admitted) {
        return yield* toExternalMcpError(
          "rate_limited",
          `This integration exceeded its ${client.integration.rateLimitPerMinute}-call per-minute limit.`,
          429,
        );
      }
      return auditId;
    });

  const finishAudit: ExternalMcpServiceShape["finishAudit"] = (input) =>
    repository
      .finishAudit({
        auditId: input.auditId,
        outcome: input.outcome,
        createdTaskIds: input.createdTaskIds ?? [],
        ...(input.detail ? { detail: input.detail.slice(0, 500) } : {}),
      })
      .pipe(
        Effect.mapError((cause) =>
          toExternalMcpError(
            "repository_error",
            "Could not finish external MCP audit row.",
            500,
            cause,
          ),
        ),
      );

  const repositoryFailure = (message: string) => (cause: unknown) =>
    toExternalMcpError("repository_error", message, 500, cause);

  const requireActiveIntegration = (integrationId: string) =>
    repository.getIntegrationById(integrationId).pipe(
      Effect.mapError(repositoryFailure("Could not read the integration.")),
      Effect.flatMap((record) =>
        record && record.revokedAt === null && record.expiresAt > new Date().toISOString()
          ? Effect.succeed(record)
          : Effect.fail(
              toExternalMcpError(
                "integration_not_found",
                `Integration "${integrationId}" is not active.`,
                404,
              ),
            ),
      ),
    );

  const invalidBinding = (message: string) =>
    Effect.fail(toExternalMcpError("invalid_binding", message, 400));

  const validateBindingDefaults = (
    defaults: ExternalMcpBotBinding["defaults"],
    projectId: string,
  ): Effect.Effect<void, ExternalMcpError> =>
    Effect.gen(function* () {
      const { provider, instanceId, model, options } = defaults;
      if (provider === undefined && instanceId === undefined && model === undefined) {
        return options === undefined
          ? undefined
          : yield* invalidBinding("Default options need a default provider and model.");
      }
      if (provider === undefined || model === undefined) {
        return yield* invalidBinding("A default target needs both provider and model.");
      }
      const decoded = Schema.decodeUnknownExit(ModelSelection)({
        provider,
        model,
        ...(instanceId !== undefined ? { instanceId } : {}),
        ...(options !== undefined ? { options } : {}),
      });
      if (Exit.isFailure(decoded)) {
        return yield* invalidBinding(`Default options are not valid for provider "${provider}".`);
      }
      const project = yield* snapshotQuery
        .getProjectShellById(ProjectId.makeUnsafe(projectId))
        .pipe(
          Effect.mapError(repositoryFailure("Could not read the project.")),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  toExternalMcpError(
                    "project_not_found",
                    `Project "${projectId}" was not found.`,
                    400,
                  ),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
      const availabilities = yield* loadProviderAvailabilities.pipe(
        Effect.mapError(repositoryFailure("Could not load provider availability.")),
      );
      const availability = availabilities.get(provider);
      yield* resolveAgentGatewayTarget({
        target: decoded.value,
        discovery: providerDiscovery,
        ...(availability !== undefined ? { availability } : {}),
        cwd: project.workspaceRoot,
      }).pipe(
        Effect.mapError((error) =>
          toExternalMcpError("invalid_binding_defaults", error.message, 400),
        ),
      );
    });

  const upsertBotBinding: ExternalMcpServiceShape["upsertBotBinding"] = (input) =>
    Effect.gen(function* () {
      const integration = yield* requireActiveIntegration(input.integrationId);
      const granted = yield* toVerified(integration);
      const activeProjects = yield* loadProjectsById();
      if (!granted.allowedProjectIds.has(input.projectId) || !activeProjects.has(input.projectId)) {
        return yield* toExternalMcpError(
          "project_denied",
          `Project "${input.projectId}" is not an active project granted to this integration.`,
          403,
        );
      }
      const capabilities = [...new Set(input.capabilities)];
      const outside = capabilities.filter((cap) => !BOT_BINDING_CAPABILITY_CEILING.has(cap));
      if (outside.length > 0) {
        return yield* toExternalMcpError(
          "capability_denied",
          `A bot binding cannot hold: ${outside.join(", ")}.`,
          403,
        );
      }
      if (capabilities.includes("tasks:message") && !capabilities.includes("tasks:read")) {
        return yield* invalidBinding('The "tasks:message" capability requires "tasks:read".');
      }
      if (input.runtimeCeiling === "full-access" && !capabilities.includes("runtime:full-access")) {
        return yield* invalidBinding('A full-access runtime ceiling needs "runtime:full-access".');
      }
      if (input.envCeiling === "local" && !capabilities.includes("runtime:local")) {
        return yield* invalidBinding('A local environment ceiling needs "runtime:local".');
      }
      const { runtimeMode, environment } = input.defaults;
      if (runtimeMode && runtimeModeEscalatesPrivilege(input.runtimeCeiling, runtimeMode)) {
        return yield* invalidBinding("The default runtime mode exceeds the runtime ceiling.");
      }
      if (environment === "local" && input.envCeiling !== "local") {
        return yield* invalidBinding("The default environment exceeds the environment ceiling.");
      }
      const unsafePath = input.docPaths.find((docPath) => !isSafeBindingDocPath(docPath));
      if (unsafePath !== undefined) {
        return yield* invalidBinding(`Doc path "${unsafePath}" must be relative to the project.`);
      }
      yield* validateBindingDefaults(input.defaults, input.projectId);

      const bindingId = input.bindingId ?? `mcp_bind_${randomUUID()}`;
      const siblings = yield* repository
        .getBotBindingsForCaller({
          integrationId: input.integrationId,
          callerAgentId: input.callerAgentId,
        })
        .pipe(Effect.mapError(repositoryFailure("Could not read bot bindings.")));
      if (siblings.some((b) => b.projectId === input.projectId && b.bindingId !== bindingId)) {
        return yield* toExternalMcpError(
          "binding_conflict",
          "This agent already has a binding for this project.",
          409,
        );
      }
      const now = new Date().toISOString();
      const stored = yield* repository
        .upsertBotBinding({ ...input, bindingId, capabilities, createdAt: now, updatedAt: now })
        .pipe(Effect.mapError(repositoryFailure("Could not save the bot binding.")));
      if (stored === null) {
        return yield* toExternalMcpError(
          "binding_conflict",
          `Binding "${bindingId}" belongs to another integration.`,
          409,
        );
      }
      return stored;
    });

  const listBotBindings: ExternalMcpServiceShape["listBotBindings"] = (integrationId) =>
    repository
      .listBotBindings(integrationId)
      .pipe(Effect.mapError(repositoryFailure("Could not list bot bindings.")));

  const removeBotBinding: ExternalMcpServiceShape["removeBotBinding"] = (bindingId) =>
    repository
      .removeBotBinding(bindingId)
      .pipe(Effect.mapError(repositoryFailure("Could not remove the bot binding.")));

  // HMAC keys use the UTF-8 bytes of this string (as agentes.chat's signer does), never a
  // decoded form, so a pasted secret must survive MCP_CALLER_IDENTITY's `,`-separated syntax.
  const resolveCallerSecret = (secret: string | undefined) =>
    secret === undefined
      ? Effect.succeed({ secret: randomBytes(32).toString("base64url"), generated: true })
      : secret.length >= CALLER_SECRET_MIN_CHARS && !/[,\s]/.test(secret)
        ? Effect.succeed({ secret, generated: false })
        : Effect.fail(
            toExternalMcpError(
              "invalid_caller_secret",
              `The caller secret needs at least ${CALLER_SECRET_MIN_CHARS} characters and no commas or whitespace.`,
              400,
            ),
          );

  const storeCallerSecret = (integrationId: string, secret: string | undefined) =>
    Effect.gen(function* () {
      const resolved = yield* resolveCallerSecret(secret);
      yield* secretStore
        .set(externalMcpCallerSecretName(integrationId), new TextEncoder().encode(resolved.secret))
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "secret_store_error",
              "Could not store the caller secret.",
              500,
              cause,
            ),
          ),
        );
      return resolved.generated ? { generatedSecret: resolved.secret } : {};
    });

  const setCallerIdentity: ExternalMcpServiceShape["setCallerIdentity"] = (integrationId, input) =>
    Effect.gen(function* () {
      yield* requireActiveIntegration(integrationId);
      const callerConfig = {
        required: input.required,
        issuer: input.issuer.trim(),
        audience: input.audience.trim().toLowerCase(),
        org: input.org.trim(),
      };
      if (!callerConfig.issuer || !callerConfig.audience || !callerConfig.org) {
        return yield* toExternalMcpError(
          "invalid_caller_identity",
          "Caller identity needs an issuer, audience and org.",
          400,
        );
      }
      const stored = yield* storeCallerSecret(integrationId, input.secret);
      const saved = yield* repository
        .setCallerIdentityConfig({ integrationId, config: callerConfig })
        .pipe(Effect.mapError(repositoryFailure("Could not save the caller identity.")));
      if (!saved) {
        return yield* toExternalMcpError(
          "integration_not_found",
          `Integration "${integrationId}" is not active.`,
          404,
        );
      }
      return { config: callerConfig, ...stored };
    });

  const rotateCallerSecret: ExternalMcpServiceShape["rotateCallerSecret"] = (
    integrationId,
    secret,
  ) =>
    Effect.gen(function* () {
      yield* requireActiveIntegration(integrationId);
      const current = yield* repository
        .getCallerIdentityConfig(integrationId)
        .pipe(Effect.mapError(repositoryFailure("Could not read the caller identity.")));
      if (current === null) {
        return yield* toExternalMcpError(
          "caller_identity_not_configured",
          "This integration has no caller identity to rotate.",
          409,
        );
      }
      return yield* storeCallerSecret(integrationId, secret);
    });

  const disableCallerIdentity: ExternalMcpServiceShape["disableCallerIdentity"] = (integrationId) =>
    Effect.gen(function* () {
      yield* repository
        .setCallerIdentityConfig({ integrationId, config: null })
        .pipe(Effect.mapError(repositoryFailure("Could not clear the caller identity.")));
      yield* secretStore
        .remove(externalMcpCallerSecretName(integrationId))
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "secret_store_error",
              "Could not remove the caller secret.",
              500,
              cause,
            ),
          ),
        );
    });

  const verifyCaller: ExternalMcpServiceShape["verifyCaller"] = (client, rawMeta) =>
    Effect.gen(function* () {
      const integrationId = client.integration.integrationId;
      const callerConfig = yield* repository
        .getCallerIdentityConfig(integrationId)
        .pipe(Effect.mapError(repositoryFailure("Could not read the caller identity.")));
      if (callerConfig === null) return null;
      const secretBytes = yield* secretStore
        .get(externalMcpCallerSecretName(integrationId))
        .pipe(
          Effect.mapError((cause) =>
            toExternalMcpError(
              "secret_store_error",
              "Could not read the caller secret.",
              500,
              cause,
            ),
          ),
        );
      const token =
        typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta)
          ? (rawMeta as Record<string, unknown>)[CALLER_META_KEY]
          : undefined;
      // A missing secret fails closed like a bad signature.
      const result =
        secretBytes === null
          ? ({ ok: false, error: "bad_signature" } as const)
          : verifyExternalMcpCallerStatement(token, {
              secret: new TextDecoder().decode(secretBytes),
              issuer: callerConfig.issuer,
              audience: callerConfig.audience,
              org: callerConfig.org,
              now: Date.now(),
              seenJti: callerJtiCache,
            });
      if (!result.ok) {
        if (!callerConfig.required) return null;
        return yield* toExternalMcpError(
          "caller_required",
          `A valid caller statement is required (${result.error}).`,
          401,
        );
      }
      const bindings = yield* repository
        .getBotBindingsForCaller({ integrationId, callerAgentId: result.claims.agent })
        .pipe(Effect.mapError(repositoryFailure("Could not read bot bindings.")));
      return {
        claims: result.claims,
        required: callerConfig.required,
        bindings: bindings.filter((binding) => binding.callerOrg === result.claims.org),
      };
    });

  const listIntegrationThreads: ExternalMcpServiceShape["listIntegrationThreads"] = (input) =>
    Effect.gen(function* () {
      const now = new Date().toISOString();
      const [integrations, projectsById, activity] = yield* Effect.all([
        repository.listIntegrations(),
        loadProjectsById(),
        // Over-read: rows outside a grant or repeated threads are dropped below.
        repository.listThreadActivity({ limit: input.limit * 4 }),
      ]).pipe(
        Effect.mapError((cause) =>
          cause instanceof ExternalMcpError
            ? cause
            : toExternalMcpError(
                "repository_error",
                "Could not read integration threads.",
                500,
                cause,
              ),
        ),
      );
      const grants = new Map(
        integrations
          .filter((integration) => integration.revokedAt === null && integration.expiresAt > now)
          .map((integration) => [
            integration.integrationId,
            {
              name: integration.name,
              projectIds:
                integration.projectScope === "all"
                  ? new Set(projectsById.keys())
                  : new Set(integration.projectIds),
            },
          ]),
      );
      const threads = new Map<string, HostedBotsSynaraThread>();
      for (const row of activity) {
        const grant = grants.get(row.integrationId);
        if (!grant || !grant.projectIds.has(row.projectId)) continue;
        const previous = threads.get(row.threadId);
        if (previous) {
          // Newest activity wins the timestamp; a thread the integration created stays "created".
          if (row.origin === "created" && previous.origin !== "created") {
            threads.set(row.threadId, { ...previous, origin: "created" });
          }
          continue;
        }
        if (threads.size >= input.limit) continue;
        threads.set(row.threadId, {
          threadId: row.threadId,
          integrationId: row.integrationId,
          integrationName: grant.name.slice(0, HOSTED_BOTS_MAX_TEXT_LENGTH),
          origin: row.origin,
          lastActivityAt: row.at,
        });
      }
      return { threads: [...threads.values()] };
    });

  return {
    createIntegration,
    listIntegrations,
    listIntegrationThreads,
    listProjects,
    revokeIntegration,
    getBotCapabilities,
    refreshPairing,
    pair,
    verifyCredential,
    assertActive,
    assertProject,
    assertTaskRead,
    listOwnedTaskThreadIds,
    beginAudit,
    listBotBindings,
    upsertBotBinding,
    removeBotBinding,
    setCallerIdentity,
    rotateCallerSecret,
    disableCallerIdentity,
    verifyCaller,
    finishAudit,
  } satisfies ExternalMcpServiceShape;
});

export const ExternalMcpServiceLive = Layer.effect(ExternalMcpService, makeExternalMcpService);
