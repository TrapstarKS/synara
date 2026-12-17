import type { CodexImportSource } from "../codexImportRollout";
import type {
  ApprovalRequestId,
  ClaudeCacheObservation,
  ClaudeCacheKeepWarmResult,
  ProviderComposerCapabilities,
  ProviderApprovalDecision,
  ProviderForkThreadInput,
  ProviderForkThreadResult,
  ProviderKind,
  ProviderListAgentsInput,
  ProviderListAgentsResult,
  ProviderListCommandsInput,
  ProviderListCommandsResult,
  ProviderListMcpServersInput,
  ProviderListMcpServersResult,
  ProviderListModelsInput,
  ProviderListModelsResult,
  ProviderMcpServerActionInput,
  ProviderMcpServerActionResult,
  ProviderAddMcpServerInput,
  ProviderListPluginsInput,
  ProviderListPluginsResult,
  ProviderReadPluginInput,
  ProviderReadPluginResult,
  ProviderListSkillsResult,
  ProviderListSkillsInput,
  ProviderInstanceId,
  ProviderStartReviewInput,
  ProviderUserInputAnswers,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderSteerTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderStartOptions,
  ServerVoicePrewarmInput,
  ServerVoicePrewarmResult,
  ServerVoiceTranscriptionInput,
  ServerVoiceTranscriptionResult,
  ThreadId,
  ProviderTurnStartResult,
  TurnId,
} from "@synara/contracts";
import type { Deferred, Effect } from "effect";
import type { Stream } from "effect";

export function resolveProviderSessionInstanceId(
  input: Pick<ProviderSessionStartInput, "providerInstanceId" | "modelSelection">,
): ProviderInstanceId | undefined {
  return input.providerInstanceId ?? input.modelSelection?.instanceId;
}
import type { CodexGeneratedImageHomeCandidate } from "../../codexGeneratedImages.ts";

export type ProviderSessionModelSwitchMode = "in-session" | "restart-session" | "unsupported";

export const PROVIDER_ADAPTER_RUNTIME_EVENT_BUFFER_CAPACITY = 2_048;

export interface ProviderSteerSubagentPayload {
  readonly input: string;
  readonly attachments?: ProviderSendTurnInput["attachments"];
  readonly skills?: ProviderSendTurnInput["skills"];
  readonly mentions?: ProviderSendTurnInput["mentions"];
}
export interface ProviderInteractiveChat {
  readonly projectRoot?: string;
}

export interface ProviderTurnDispatchOptions {
  readonly interactiveChat?: ProviderInteractiveChat;
  /** Only an ordinary chat send that passed the cache review gate. */
  readonly usePreparedClaudeCompaction?: true;
  readonly claudeCompactionCancellation?: Deferred.Deferred<void>;
  readonly expectedTurnId?: TurnId;
  readonly onSteerDeliveryFailure?: (detail: string) => Effect.Effect<void>;
  /**
   * Adapters whose sendTurn can return before the provider accepts the prompt
   * (OpenCode, Pi) call this once the turn carrying the hidden repeated-failure
   * note is accepted (FAST-13). Others never call it.
   */
  readonly onRepeatedFailureNoteAccepted?: () => void;
}

export type ProviderConversationRollbackMode = "native" | "restart-session";

export interface ProviderAdapterCapabilities {
  /** Exact native call authority allows Stop to preserve sibling agents in the runtime. */
  readonly supportsTurnScopedGateway?: boolean;
  /**
   * The provider session owns a durable native conversation (for example a
   * browser tab). Idle cleanup must not mistake the absence of a temporary
   * turn watcher for a request to release that session. Explicit stop APIs
   * still release it.
   */
  readonly preserveSessionOnIdle?: boolean;
  /**
   * Declares whether changing the model on an existing session is supported.
   */
  readonly sessionModelSwitch: ProviderSessionModelSwitchMode;
  readonly conversationRollback?: ProviderConversationRollbackMode;
  readonly supportsSkillMentions?: boolean;
  readonly supportsSkillDiscovery?: boolean;
  readonly supportsNativeSlashCommandDiscovery?: boolean;
  readonly supportsPluginMentions?: boolean;
  readonly supportsPluginDiscovery?: boolean;
  readonly supportsRuntimeModelList?: boolean;
  readonly supportsTurnSteering?: boolean;
  readonly supportsForkThroughTurn?: boolean;
  readonly supportsLiveTurnDiffPatch?: boolean;
}

export interface ProviderThreadTurnSnapshot {
  readonly id: TurnId;
  readonly items: ReadonlyArray<unknown>;
  readonly startedAt?: number | string;
  readonly completedAt?: number | string;
  readonly status?: string;
}

export interface ProviderThreadSnapshot {
  readonly threadId: ThreadId;
  readonly turns: ReadonlyArray<ProviderThreadTurnSnapshot>;
  readonly cwd?: string | null;
  readonly lastUsedModel?: { readonly model: string; readonly thinkingLevel?: string };
}

export interface ProviderThreadHistoryPage extends ProviderThreadSnapshot {
  readonly nextCursor: string | null;
}

export interface ProviderGeneratedImageHomePathsInput {
  readonly enabledProviderInstanceIds?: ReadonlySet<ProviderInstanceId>;
}

export interface ProviderContinuationLaunchRequirements {
  readonly expectedCodexContinuationGeneration?: string;
  readonly codexImportHome?: string;
}

/** A server preference, never part of account identity or a persisted continuation. */
export interface ProviderCompactionOptions {
  readonly backgroundCompactionEnabled?: boolean;
}

export type ProviderAdapterSessionStartInput = ProviderSessionStartInput &
  ProviderCompactionOptions &
  ProviderContinuationLaunchRequirements & {
    readonly interactiveChat?: ProviderInteractiveChat;
  };
export interface ProviderImportSourceStore {
  readonly codexImportSource?: CodexImportSource;
  readonly importSource?: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly providerOptions?: ProviderStartOptions | undefined;
  };
}

export type ProviderAdapterForkThreadInput = ProviderForkThreadInput &
  ProviderCompactionOptions &
  ProviderContinuationLaunchRequirements &
  ProviderImportSourceStore;

export interface ProviderAdapterShape<TError> {
  /** Native read-policy enforcement for host-side workspace tools; never starts a model turn. */
  readonly readWorkspaceFile?: (input: {
    readonly threadId: ThreadId;
    readonly gatewaySessionKey: string;
    readonly path: string;
    readonly maxBytes: number;
  }) => Effect.Effect<
    { readonly contents: string; readonly absPath: string; readonly truncated?: boolean } | null,
    TError
  >;
  /**
   * Provider kind implemented by this adapter.
   */
  readonly provider: ProviderKind;
  readonly capabilities: ProviderAdapterCapabilities;

  readonly startSession: (
    input: ProviderAdapterSessionStartInput,
  ) => Effect.Effect<ProviderSession, TError>;

  readonly prewarmSession?: (
    input: ProviderAdapterSessionStartInput,
  ) => Effect.Effect<boolean, TError>;

  readonly releasePrewarmedSession?: (threadId: ThreadId) => Effect.Effect<void>;

  readonly didResumeSession?: (
    input: ProviderSessionStartInput,
    session: ProviderSession,
  ) => boolean;

  readonly sendTurn: (
    input: ProviderSendTurnInput,
    options?: ProviderTurnDispatchOptions,
  ) => Effect.Effect<ProviderTurnStartResult, TError>;

  readonly steerTurn?: (
    input: ProviderSteerTurnInput,
    options?: ProviderTurnDispatchOptions,
  ) => Effect.Effect<ProviderTurnStartResult, TError>;

  readonly startReview?: (
    input: ProviderStartReviewInput,
  ) => Effect.Effect<ProviderTurnStartResult, TError>;

  readonly interruptTurn: (
    threadId: ThreadId,
    turnId?: TurnId,
    providerThreadId?: string,
  ) => Effect.Effect<void, TError>;

  readonly stopTask?: (threadId: ThreadId, taskId: string) => Effect.Effect<void, TError>;

  readonly backgroundTask?: (threadId: ThreadId, toolUseId: string) => Effect.Effect<void, TError>;

  readonly steerSubagent?: (
    threadId: ThreadId,
    providerThreadId: string,
    input: ProviderSteerSubagentPayload,
  ) => Effect.Effect<void, TError>;

  readonly respondToRequest: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Effect.Effect<void, TError>;

  readonly respondToUserInput: (
    threadId: ThreadId,
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ) => Effect.Effect<void, TError>;

  readonly stopSession: (threadId: ThreadId) => Effect.Effect<void, TError>;

  readonly renewAgentGatewayCredential?: (threadId: ThreadId) => Effect.Effect<boolean, TError>;

  readonly agentGatewayCredentialRetired?: (threadId: ThreadId) => Effect.Effect<boolean, TError>;

  /** Claim a verified idle copy before rotating the generation. Never sends the user's prompt. */
  readonly prepareClaudeCompactionSwap?: (
    input: ProviderSendTurnInput,
    expectedGeneration: string,
  ) => Effect.Effect<
    ((generation: string) => Effect.Effect<ProviderSession, TError>) | undefined,
    TError
  >;

  /** Validate and retire before generation rotation; the returned start retains per-attempt preflight. */
  readonly prepareSessionReplacement?: (input: ProviderSessionStartInput) => Effect.Effect<
    | {
        readonly previousSession: ProviderSession;
        readonly startSession: ProviderAdapterShape<TError>["startSession"];
      }
    | undefined,
    TError
  >;

  readonly listSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  readonly listGeneratedImageHomePaths?: (
    input?: ProviderGeneratedImageHomePathsInput,
  ) => Effect.Effect<ReadonlyArray<CodexGeneratedImageHomeCandidate>, TError>;

  readonly hasSession: (threadId: ThreadId) => Effect.Effect<boolean>;

  readonly hasRetainedSession?: (threadId: ThreadId) => Effect.Effect<boolean>;

  readonly readThread: (threadId: ThreadId) => Effect.Effect<ProviderThreadSnapshot, TError>;

  readonly readExternalThread?: (input: {
    readonly externalThreadId: string;
    readonly cwd?: string;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly providerOptions?: ProviderStartOptions;
  }) => Effect.Effect<ProviderThreadSnapshot, TError>;

  readonly readExternalThreadPage?: (
    input: {
      readonly externalThreadId: string;
      readonly cursor?: string;
      readonly cwd?: string;
      readonly providerOptions?: ProviderStartOptions;
      readonly providerInstanceId?: ProviderInstanceId;
    } & ProviderContinuationLaunchRequirements,
  ) => Effect.Effect<ProviderThreadHistoryPage, TError>;

  readonly rollbackThread: (
    threadId: ThreadId,
    numTurns: number,
  ) => Effect.Effect<ProviderThreadSnapshot, TError>;

  readonly sampleThreadTitle?: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly prompt: string;
  }) => Effect.Effect<string | undefined, TError>;

  readonly compactThread?: (threadId: ThreadId) => Effect.Effect<void, TError>;

  readonly startClaudeCompaction?: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly cancellation?: Deferred.Deferred<void>;
  }) => Effect.Effect<ProviderTurnStartResult, TError>;

  readonly cancelClaudeCompactionDiscovery?: (threadId: ThreadId) => Effect.Effect<void>;

  readonly getClaudeCacheObservation?: (
    threadId: ThreadId,
  ) => Effect.Effect<ClaudeCacheObservation | undefined, TError>;

  /**
   * Expiry (epoch ms) of the live session's verified 1-hour prompt cache. Idle
   * retirement waits for it so keep-warm stays available while the cache is warm.
   */
  readonly claudeCacheWarmUntil?: (threadId: ThreadId) => Effect.Effect<number | undefined>;

  /** Read or configure Claude's bounded keep-warm lease on an already-live session. */
  readonly claudeCacheKeepWarm?: (
    threadId: ThreadId,
    hours?: number,
  ) => Effect.Effect<ClaudeCacheKeepWarmResult, TError>;

  /**
   * Fork one provider thread into another persisted thread cursor when supported.
   *
   * Adapters may omit this to signal that the caller should fall back to
   * conversation-history-only forking.
   */
  readonly forkThread?: (
    input: ProviderAdapterForkThreadInput,
  ) => Effect.Effect<ProviderForkThreadResult, TError>;

  readonly stopAll: () => Effect.Effect<void, TError>;

  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;

  readonly runtimeEventDelivery?: "fresh-ids-once";

  readonly getComposerCapabilities?: () => Effect.Effect<ProviderComposerCapabilities, TError>;

  readonly listSkills?: (
    input: ProviderListSkillsInput,
  ) => Effect.Effect<ProviderListSkillsResult, TError>;

  readonly listCommands?: (
    input: ProviderListCommandsInput,
  ) => Effect.Effect<ProviderListCommandsResult, TError>;

  readonly listPlugins?: (
    input: ProviderListPluginsInput,
  ) => Effect.Effect<ProviderListPluginsResult, TError>;

  readonly readPlugin?: (
    input: ProviderReadPluginInput,
  ) => Effect.Effect<ProviderReadPluginResult, TError>;

  readonly listModels?: (
    input: ProviderListModelsInput & { readonly localConfigRevision?: string | undefined },
  ) => Effect.Effect<ProviderListModelsResult, TError>;

  /** List provider-native MCP servers and their live runtime status. */
  readonly listMcpServers?: (
    input: ProviderListMcpServersInput,
  ) => Effect.Effect<ProviderListMcpServersResult, TError>;

  /** Reload all MCP server runtimes for a provider session. */
  readonly reloadMcpServers?: (
    input: ProviderListMcpServersInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, TError>;

  /** Enable a configured MCP server and reload the provider runtime. */
  readonly connectMcpServer?: (
    input: ProviderMcpServerActionInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, TError>;

  /** Disable a configured MCP server and reload the provider runtime. */
  readonly disconnectMcpServer?: (
    input: ProviderMcpServerActionInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, TError>;

  /** Disable and re-enable one configured MCP server to force a fresh runtime handshake. */
  readonly restartMcpServer?: (
    input: ProviderMcpServerActionInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, TError>;

  /** Add or update a configured MCP server and reload the provider runtime. */
  readonly addMcpServer?: (
    input: ProviderAddMcpServerInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, TError>;

  /**
   * List agents/subagents directly from the provider runtime when supported.
   */
  readonly listAgents?: (
    input: ProviderListAgentsInput,
  ) => Effect.Effect<ProviderListAgentsResult, TError>;

  readonly prewarmVoice?: (
    input: ServerVoicePrewarmInput,
  ) => Effect.Effect<ServerVoicePrewarmResult, TError>;

  readonly transcribeVoice?: (
    input: ServerVoiceTranscriptionInput,
  ) => Effect.Effect<ServerVoiceTranscriptionResult, TError>;
}
