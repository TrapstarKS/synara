import type {
  ExternalMcpBotBinding,
  ExternalMcpCallerIdentityConfig,
  ExternalMcpCapability,
  ExternalMcpClientKind,
  ExternalMcpProjectScope,
} from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect } from "effect";

import type { AgentGatewayOperationRecord } from "../../agentGateway/Services/AgentGatewayOperationRepository.ts";

export interface ExternalMcpIntegrationRecord {
  readonly integrationId: string;
  readonly name: string;
  readonly clientKind: ExternalMcpClientKind;
  readonly audience: "synara.external-mcp";
  readonly credentialHash: string | null;
  readonly capabilities: ReadonlyArray<ExternalMcpCapability>;
  readonly projectScope: ExternalMcpProjectScope;
  readonly projectIds: ReadonlyArray<string>;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string | null;
  readonly pairedAt: string | null;
  readonly revokedAt: string | null;
  readonly rateLimitPerMinute: number;
  readonly concurrencyLimit: number;
}

export interface ExternalMcpProjectRecord {
  readonly id: string;
  readonly title: string;
}

export interface ExternalMcpOperationRecord extends Omit<
  AgentGatewayOperationRecord,
  "callerThreadId" | "callerTurnId"
> {
  readonly integrationId: string;
}

export type ReserveExternalMcpOperationResult =
  | { readonly kind: "reserved"; readonly operation: ExternalMcpOperationRecord }
  | { readonly kind: "replay"; readonly operation: ExternalMcpOperationRecord }
  | { readonly kind: "idempotency_conflict"; readonly operation: ExternalMcpOperationRecord }
  | { readonly kind: "concurrency_limited"; readonly activeCount: number; readonly limit: number };

// One external client's ownership of a thread it asked Synara to create. The operation
// that creates it follows `AGENT_GATEWAY_OPERATION_TRANSITIONS`.
//
//   registerTask ─> planned ─markTaskStatus─> created
//   planned | created ─failOperationAndTask, or caller-thread purge─> failed (terminal)
//
// `markTaskStatus` is unguarded: the operation's single dispatcher is its only writer.
// `failOperationAndTask` and the purge in `profileStatsArchive.ts` guard on the live pair;
// the lifecycle matrix in `ExternalMcpRepository.test.ts` pins both.
export const EXTERNAL_MCP_TASK_TRANSITIONS = {
  planned: ["created", "failed"],
  created: ["failed"],
  failed: [],
} as const;

export type ExternalMcpTaskStatus = keyof typeof EXTERNAL_MCP_TASK_TRANSITIONS;

export function canTransitionExternalMcpTask(
  from: ExternalMcpTaskStatus,
  to: ExternalMcpTaskStatus,
): boolean {
  return (EXTERNAL_MCP_TASK_TRANSITIONS[from] as ReadonlyArray<ExternalMcpTaskStatus>).includes(to);
}

export interface ExternalMcpTaskRecord {
  readonly integrationId: string;
  readonly operationId: string;
  readonly requestId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly status: ExternalMcpTaskStatus;
  // The bot agent that created the task; null for tasks from before caller identity.
  readonly callerAgentId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// A live Synara thread an integration created or continued, with the thread's current
// project. Grant filtering happens in the service, which knows each integration's grant.
export interface ExternalMcpThreadActivityRecord {
  readonly integrationId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly origin: "created" | "continued";
  readonly at: string;
}

export interface ExternalMcpRepositoryShape {
  readonly listActiveProjects: () => Effect.Effect<ReadonlyArray<ExternalMcpProjectRecord>, Error>;
  readonly createIntegration: (input: {
    readonly integrationId: string;
    readonly name: string;
    readonly clientKind?: ExternalMcpClientKind;
    readonly audience: "synara.external-mcp";
    readonly capabilities: ReadonlyArray<ExternalMcpCapability>;
    readonly projectScope: ExternalMcpProjectScope;
    readonly projectIds: ReadonlyArray<string>;
    readonly pairingHash: string;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly pairingExpiresAt: string;
    readonly rateLimitPerMinute: number;
    readonly concurrencyLimit: number;
  }) => Effect.Effect<void, Error>;
  readonly listIntegrations: () => Effect.Effect<
    ReadonlyArray<ExternalMcpIntegrationRecord>,
    Error
  >;
  readonly getIntegrationById: (
    integrationId: string,
  ) => Effect.Effect<ExternalMcpIntegrationRecord | null, Error>;
  readonly getActiveIntegrationByCredentialHash: (input: {
    readonly credentialHash: string;
    readonly now: string;
  }) => Effect.Effect<ExternalMcpIntegrationRecord | null, Error>;
  readonly consumePairingCode: (input: {
    readonly pairingHash: string;
    readonly credentialHash: string;
    readonly now: string;
  }) => Effect.Effect<ExternalMcpIntegrationRecord | null, Error>;
  readonly refreshPairingCode: (input: {
    readonly integrationId: string;
    readonly pairingHash: string;
    readonly createdAt: string;
    readonly expiresAt: string;
  }) => Effect.Effect<boolean, Error>;
  readonly revokeIntegration: (input: {
    readonly integrationId: string;
    readonly revokedAt: string;
  }) => Effect.Effect<boolean, Error>;
  readonly touchLastUsed: (input: {
    readonly integrationId: string;
    readonly usedAt: string;
  }) => Effect.Effect<void, Error>;
  readonly beginAudit: (input: {
    readonly auditId: string;
    readonly integrationId: string;
    readonly tool: string;
    readonly requestId: string | null;
    readonly projectId: string | null;
    readonly runtimeMode: string | null;
    readonly environment: string | null;
    readonly callerAgentId?: string | null;
    readonly now: string;
    readonly windowId: number;
    readonly rateLimitAuditId: string;
    readonly retentionCutoff: string;
    readonly rateLimitPerMinute: number;
  }) => Effect.Effect<boolean, Error>;
  readonly finishAudit: (input: {
    readonly auditId: string;
    readonly outcome: string;
    readonly createdTaskIds: ReadonlyArray<string>;
    readonly detail?: string;
  }) => Effect.Effect<void, Error>;
  readonly reserveOperation: (input: {
    readonly operationId: string;
    readonly integrationId: string;
    readonly requestId: string;
    readonly fingerprint: string;
    readonly requestedCount: 1;
    readonly planJson: string;
    readonly now: string;
  }) => Effect.Effect<ReserveExternalMcpOperationResult, Error>;
  readonly markOperationDispatching: (input: {
    readonly operationId: string;
    readonly now: string;
  }) => Effect.Effect<boolean, Error>;
  readonly recordOperationWorktreeCreated: (input: {
    readonly operationId: string;
    readonly index: number;
    readonly workspaceRoot: string;
    readonly path: string;
    readonly branch: string | null;
    readonly token: string;
    readonly gitDir: string;
    readonly head: string;
    readonly stateHash?: string;
    readonly now: string;
  }) => Effect.Effect<boolean, Error>;
  readonly markOperationCompensating: (input: {
    readonly operationId: string;
    readonly now: string;
  }) => Effect.Effect<void, Error>;
  readonly recordOperationCompensationFailure: (input: {
    readonly operationId: string;
    readonly errorJson: string;
    readonly now: string;
  }) => Effect.Effect<void, Error>;
  readonly completeOperation: (input: {
    readonly operationId: string;
    readonly resultJson: string;
    readonly now: string;
  }) => Effect.Effect<void, Error>;
  readonly failOperation: (input: {
    readonly operationId: string;
    readonly errorJson: string;
    readonly now: string;
  }) => Effect.Effect<void, Error>;
  readonly failOperationAndTask: (input: {
    readonly operationId: string;
    readonly errorJson: string;
    readonly now: string;
  }) => Effect.Effect<void, Error>;
  readonly getOperationById: (
    operationId: string,
  ) => Effect.Effect<ExternalMcpOperationRecord | null, Error>;
  readonly getOperationByRequest: (input: {
    readonly integrationId: string;
    readonly requestId: string;
  }) => Effect.Effect<ExternalMcpOperationRecord | null, Error>;
  readonly listNonTerminalOperations: () => Effect.Effect<
    ReadonlyArray<ExternalMcpOperationRecord>,
    Error
  >;
  readonly registerTask: (input: {
    readonly integrationId: string;
    readonly operationId: string;
    readonly requestId: string;
    readonly threadId: string;
    readonly projectId: string;
    readonly callerAgentId?: string | null;
    readonly now: string;
  }) => Effect.Effect<void, Error>;
  readonly markTaskStatus: (input: {
    readonly operationId: string;
    readonly status: ExternalMcpTaskRecord["status"];
    readonly now: string;
  }) => Effect.Effect<void, Error>;
  readonly getTask: (input: {
    readonly integrationId: string;
    readonly threadId: string;
  }) => Effect.Effect<ExternalMcpTaskRecord | null, Error>;
  // Thread ids of one integration's tasks, narrowed to one creating agent when given.
  readonly listTaskThreadIds: (input: {
    readonly integrationId: string;
    readonly callerAgentId?: string;
  }) => Effect.Effect<ReadonlyArray<string>, Error>;
  // Newest first: threads from `external_mcp_tasks` (created) and from successful
  // `synara_send_message` audits matched to their accepted command receipt (continued).
  // Deleted threads are skipped. Each source reads at most `limit` rows.
  readonly listThreadActivity: (input: {
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<ExternalMcpThreadActivityRecord>, Error>;
  // All bindings when integrationId is omitted (owner UI), else one integration's.
  readonly listBotBindings: (
    integrationId?: string,
  ) => Effect.Effect<ReadonlyArray<ExternalMcpBotBinding>, Error>;
  readonly getBotBindingsForCaller: (input: {
    readonly integrationId: string;
    readonly callerAgentId: string;
  }) => Effect.Effect<ReadonlyArray<ExternalMcpBotBinding>, Error>;
  // Inserts or replaces by bindingId and returns the stored row. Null when the bindingId
  // already belongs to another integration. A second binding for the same
  // (integration, agent, project) fails on the unique constraint.
  readonly upsertBotBinding: (
    binding: ExternalMcpBotBinding,
  ) => Effect.Effect<ExternalMcpBotBinding | null, Error>;
  readonly removeBotBinding: (bindingId: string) => Effect.Effect<boolean, Error>;
  // True when a push destination exists for the integration, integration-wide or routed to one
  // of the given bindings (BOT-107). Metadata only; never reads the delivery URL or secret.
  readonly hasPushDestination: (input: {
    readonly integrationId: string;
    readonly bindingIds: ReadonlyArray<string>;
  }) => Effect.Effect<boolean, Error>;
  // Only issuer/audience/org/required; the signing secret lives in the secret store.
  readonly getCallerIdentityConfig: (
    integrationId: string,
  ) => Effect.Effect<ExternalMcpCallerIdentityConfig | null, Error>;
  readonly setCallerIdentityConfig: (input: {
    readonly integrationId: string;
    readonly config: ExternalMcpCallerIdentityConfig | null;
  }) => Effect.Effect<boolean, Error>;
  // Recreation (BOT-05/BOT-115) moves bindings and caller identity to the new integration
  // before revoking the old one. False, with nothing moved, when the target is missing or revoked.
  readonly transferIntegrationState: (input: {
    readonly fromIntegrationId: string;
    readonly toIntegrationId: string;
  }) => Effect.Effect<boolean, Error>;
}

export class ExternalMcpRepository extends ServiceMap.Service<
  ExternalMcpRepository,
  ExternalMcpRepositoryShape
>()("synara/externalMcp/Services/ExternalMcpRepository") {}
