import type {
  ExternalMcpBotCapabilities,
  ExternalMcpBotBinding,
  ExternalMcpCallerClaims,
  ExternalMcpCallerIdentityConfig,
  ExternalMcpCreateIntegrationInput,
  ExternalMcpCreateIntegrationResult,
  ExternalMcpIntegration,
  ExternalMcpPairResult,
  ExternalMcpRefreshPairingInput,
  ExternalMcpUpsertBotBindingInput,
  HostedBotsSynaraThreads,
} from "@synara/contracts";
import { Data, ServiceMap } from "effect";
import type { Effect } from "effect";

import type { ExternalMcpIntegrationRecord } from "./ExternalMcpRepository.ts";

export class ExternalMcpError extends Data.TaggedError("ExternalMcpError")<{
  readonly code: string;
  readonly message: string;
  readonly status?: 400 | 401 | 403 | 404 | 409 | 429 | 500;
  readonly cause?: unknown;
}> {}

export interface ExternalMcpVerifiedClient {
  readonly integration: ExternalMcpIntegrationRecord;
  readonly capabilities: ReadonlySet<ExternalMcpIntegrationRecord["capabilities"][number]>;
  readonly allowedProjectIds: ReadonlySet<string>;
  /** The verified bot agent behind this call; absent without caller identity. */
  readonly caller?: ExternalMcpClientCaller;
}

// Task ownership is per agent once a caller is verified (BOT-100).
export interface ExternalMcpClientCaller {
  readonly agentId: string;
  readonly bindings: ReadonlyArray<ExternalMcpBotBinding>;
}

// A verified `chat.agentes/caller` statement and the caller's bindings in its org.
export interface ExternalMcpVerifiedCaller {
  readonly claims: ExternalMcpCallerClaims;
  /** The integration's `required` flag; an unbound caller is only narrowed when it is set. */
  readonly required: boolean;
  readonly bindings: ReadonlyArray<ExternalMcpBotBinding>;
}

export interface ExternalMcpSetCallerIdentityInput {
  readonly required: boolean;
  readonly issuer: string;
  readonly audience: string;
  readonly org: string;
  /** The secret already in the host's MCP_CALLER_IDENTITY; omit to generate one. */
  readonly secret?: string | undefined;
}

export interface ExternalMcpAuditMetadata {
  readonly tool: string;
  readonly requestId?: string | null;
  readonly projectId?: string | null;
  readonly runtimeMode?: string | null;
  readonly environment?: string | null;
  readonly callerAgentId?: string | null;
}

export interface ExternalMcpServiceShape {
  readonly createIntegration: (
    input: ExternalMcpCreateIntegrationInput,
  ) => Effect.Effect<ExternalMcpCreateIntegrationResult, ExternalMcpError>;
  readonly listIntegrations: () => Effect.Effect<
    ReadonlyArray<ExternalMcpIntegration>,
    ExternalMcpError
  >;
  readonly listProjects: () => Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly title: string }>,
    ExternalMcpError
  >;
  // Owner read model for the Bots screen (BOT-63): live threads active integrations
  // created or continued, each limited to its integration's current project grant.
  readonly listIntegrationThreads: (input: {
    readonly limit: number;
  }) => Effect.Effect<HostedBotsSynaraThreads, ExternalMcpError>;
  // With `replacedByIntegrationId`, bindings, caller identity and the caller secret move to
  // that active, paired integration first; nothing is revoked when the move fails.
  readonly revokeIntegration: (
    integrationId: string,
    options?: { readonly replacedByIntegrationId?: string | undefined },
  ) => Effect.Effect<boolean, ExternalMcpError>;
  readonly getBotCapabilities: (
    integrationId: string,
  ) => Effect.Effect<ExternalMcpBotCapabilities, ExternalMcpError>;
  readonly refreshPairing: (
    input: ExternalMcpRefreshPairingInput,
  ) => Effect.Effect<ExternalMcpCreateIntegrationResult, ExternalMcpError>;
  readonly pair: (
    pairingCode: string,
    credential: string,
  ) => Effect.Effect<ExternalMcpPairResult, ExternalMcpError>;
  readonly verifyCredential: (
    credential: string,
  ) => Effect.Effect<ExternalMcpVerifiedClient, ExternalMcpError>;
  readonly assertActive: (integrationId: string) => Effect.Effect<void, ExternalMcpError>;
  readonly assertProject: (
    client: ExternalMcpVerifiedClient,
    projectId: string,
  ) => Effect.Effect<void, ExternalMcpError>;
  // A task created by this integration is readable by its creating agent. Another agent (or a
  // task from another integration) needs `tasks:read-project` on the task's project; a task
  // without a creating agent (legacy, or no caller identity) stays readable by the integration.
  readonly assertTaskRead: (
    client: ExternalMcpVerifiedClient,
    threadId: string,
  ) => Effect.Effect<void, ExternalMcpError>;
  // Thread ids of the tasks the caller created: the agent's own with a verified caller,
  // else every task of the integration.
  readonly listOwnedTaskThreadIds: (
    client: ExternalMcpVerifiedClient,
  ) => Effect.Effect<ReadonlySet<string>, ExternalMcpError>;
  readonly beginAudit: (
    client: ExternalMcpVerifiedClient,
    metadata: ExternalMcpAuditMetadata,
  ) => Effect.Effect<string, ExternalMcpError>;
  // Owner UI: all bindings, or one integration's. Bindings carry no secret material.
  readonly listBotBindings: (
    integrationId?: string,
  ) => Effect.Effect<ReadonlyArray<ExternalMcpBotBinding>, ExternalMcpError>;
  readonly removeBotBinding: (bindingId: string) => Effect.Effect<boolean, ExternalMcpError>;
  // Rejects a binding that reaches past the integration's projects, the binding capability
  // ceiling, its own runtime/env ceilings, the provider catalog, or the project root.
  readonly upsertBotBinding: (
    input: ExternalMcpUpsertBotBindingInput,
  ) => Effect.Effect<ExternalMcpBotBinding, ExternalMcpError>;
  // The secret lives only in the server secret store; `generatedSecret` is returned once,
  // when the server generated it.
  readonly setCallerIdentity: (
    integrationId: string,
    input: ExternalMcpSetCallerIdentityInput,
  ) => Effect.Effect<
    { readonly config: ExternalMcpCallerIdentityConfig; readonly generatedSecret?: string },
    ExternalMcpError
  >;
  readonly rotateCallerSecret: (
    integrationId: string,
    secret?: string,
  ) => Effect.Effect<{ readonly generatedSecret?: string }, ExternalMcpError>;
  readonly disableCallerIdentity: (integrationId: string) => Effect.Effect<void, ExternalMcpError>;
  // Null when the integration has no caller identity, or it is optional and the statement
  // is absent or invalid. With `required`, an absent or invalid statement fails `caller_required`.
  readonly verifyCaller: (
    client: ExternalMcpVerifiedClient,
    rawMeta: unknown,
  ) => Effect.Effect<ExternalMcpVerifiedCaller | null, ExternalMcpError>;
  readonly finishAudit: (input: {
    readonly auditId: string;
    readonly outcome: string;
    readonly createdTaskIds?: ReadonlyArray<string>;
    readonly detail?: string;
  }) => Effect.Effect<void, ExternalMcpError>;
}

export class ExternalMcpService extends ServiceMap.Service<
  ExternalMcpService,
  ExternalMcpServiceShape
>()("synara/externalMcp/Services/ExternalMcpService") {}
