import type { CodexImportSource } from "../codexImportRollout";
import type {
  ProviderAddMcpServerInput,
  ClaudeCacheObservation,
  ClaudeCacheKeepWarmResult,
  ProviderClaudeCacheKeepWarmInput,
  ProviderBackgroundTaskInput,
  ProviderForkThreadInput,
  ProviderForkThreadResult,
  ProviderInstanceId,
  ProviderInterruptTurnInput,
  ProviderKind,
  ProviderListMcpServersInput,
  ProviderListMcpServersResult,
  ProviderMcpServerActionInput,
  ProviderMcpServerActionResult,
  ModelSelection,
  RuntimeMode,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderStartReviewInput,
  ProviderSteerTurnInput,
  ProviderSession,
  ProviderSessionStartInput,
  ProviderStartOptions,
  ProviderSteerSubagentInput,
  ProviderStopSessionInput,
  ProviderStopTaskInput,
  ThreadId,
  TurnId,
  ProviderTurnStartResult,
} from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Deferred, Effect, Stream } from "effect";

import type { ProviderServiceError } from "../Errors.ts";
import type { ProviderAdapterShape } from "./ProviderAdapter.ts";
import type { PersistedProviderRuntimeEvent } from "../../persistence/Services/ProviderRuntimeEvents.ts";
import type {
  ProviderAdapterCapabilities,
  ProviderInteractiveChat,
  ProviderTurnDispatchOptions,
} from "./ProviderAdapter.ts";

export type ProviderRuntimeEventPumpStatus = "starting" | "healthy" | "recovering" | "degraded";

export interface ProviderRuntimeEventPumpHealth {
  readonly provider: ProviderKind;
  readonly status: ProviderRuntimeEventPumpStatus;
  readonly consecutiveFailures: number;
  readonly updatedAt: string;
  readonly lastEventAt?: string;
  readonly lastError?: string;
  readonly quarantinedEvents?: number;
  readonly lastQuarantinedEventId?: string;
  readonly lastQuarantinedAt?: string;
}

export interface ProviderSessionStartOutcome {
  readonly session: ProviderSession;
  readonly nativeResumeAttempted: boolean;
  readonly nativeResumeSucceeded: boolean;
  readonly priorTranscriptBootstrapPending: boolean;
}

export interface ProviderSessionStartOutcomeOptions {
  readonly interactiveChat?: ProviderInteractiveChat;
  readonly registerPriorTranscriptBootstrapOnFreshStart?: boolean;
  /**
   * The caller moves the thread to this provider on purpose (a stored provider
   * rebind). A persisted binding owned by another provider driver gives up its
   * native continuation, like the reset a handoff requests first, and the
   * fresh session carries the prior transcript instead. A binding of the same
   * driver stays protected unless an explicit native account transfer is requested.
   */
  readonly abandonOtherProviderContinuation?: boolean;
  /** Explicit same-provider account handoff; require the full native session to resume. */
  readonly preserveAccountContinuation?: boolean;
  /** An explicit handoff to another account of this driver starts a fresh session. */
  readonly startFreshForAccountHandoff?: true;
}

export interface ProviderRuntimeStopControlReceipt {
  readonly controlRequestId: string;
  readonly observedLifecycleGeneration: string | null;
  readonly turnId: TurnId | null;
  readonly providerThreadId?: string;
  readonly retiredLifecycleGeneration?: string;
}

export interface ProviderRuntimeSessionStopTarget {
  readonly session: ProviderSession | null;
  readonly lifecycleGeneration: string | null;
  readonly inheritedLifecycleGeneration?: string;
  readonly stopControlReceipt?: ProviderRuntimeStopControlReceipt;
}

export interface PersistedProviderSessionProfile {
  readonly provider: ProviderKind;
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly enableComputerControl: boolean;
}

export interface ProviderServiceShape {
  readonly sampleThreadTitle?: ProviderAdapterShape<ProviderServiceError>["sampleThreadTitle"];
  readonly readWorkspaceFile?: NonNullable<
    ProviderAdapterShape<ProviderServiceError>["readWorkspaceFile"]
  >;
  readonly startClaudeCompaction?: (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly cancellation?: Deferred.Deferred<void>;
  }) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;
  readonly cancelClaudeCompactionDiscovery?: (
    threadId: ThreadId,
  ) => Effect.Effect<void, ProviderServiceError>;
  readonly getClaudeCacheObservation?: (
    threadId: ThreadId,
  ) => Effect.Effect<ClaudeCacheObservation | undefined, ProviderServiceError>;
  readonly claudeCacheKeepWarm?: (
    input: ProviderClaudeCacheKeepWarmInput,
  ) => Effect.Effect<ClaudeCacheKeepWarmResult, ProviderServiceError>;
  /**
   * Start a provider session.
   */
  readonly startSession: (
    threadId: ThreadId,
    input: ProviderSessionStartInput,
  ) => Effect.Effect<ProviderSession, ProviderServiceError>;

  readonly startSessionWithOutcome?: (
    threadId: ThreadId,
    input: ProviderSessionStartInput,
    options?: ProviderSessionStartOutcomeOptions,
  ) => Effect.Effect<ProviderSessionStartOutcome, ProviderServiceError>;

  readonly completePriorTranscriptBootstrap?: (input: {
    readonly threadId: ThreadId;
    readonly expectedLifecycleGeneration?: string;
  }) => Effect.Effect<void, ProviderServiceError>;

  readonly sendTurn: (
    input: ProviderSendTurnInput,
    options?: ProviderTurnDispatchOptions,
  ) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;

  readonly steerTurn: (
    input: ProviderSteerTurnInput,
    options?: ProviderTurnDispatchOptions,
  ) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;

  readonly startReview: (
    input: ProviderStartReviewInput,
  ) => Effect.Effect<ProviderTurnStartResult, ProviderServiceError>;

  readonly forkThread?: (
    input: ProviderForkThreadInput,
  ) => Effect.Effect<ProviderForkThreadResult | null, ProviderServiceError>;

  readonly importExternalThread?: (input: {
    readonly threadId: ThreadId;
    readonly provider: "codex" | "claudeAgent";
    readonly externalThreadId: string;
    readonly codexImportSource?: CodexImportSource;
    readonly sourceCwd: string;
    readonly cwd?: string;
    readonly modelSelection: ModelSelection;
    readonly providerOptions?: ProviderStartOptions;
    readonly runtimeMode: RuntimeMode;
    readonly sourceProviderInstanceId?: ProviderInstanceId;
  }) => Effect.Effect<
    ProviderForkThreadResult & { readonly codexImportGeneration?: string },
    ProviderServiceError
  >;

  readonly interruptTurn: (
    input: ProviderInterruptTurnInput & {
      readonly expectedLifecycleGeneration?: string | null;
      readonly controlRequestId?: string;
      readonly exactTurnId?: boolean;
    },
  ) => Effect.Effect<void, ProviderServiceError>;

  readonly stopTask: (input: ProviderStopTaskInput) => Effect.Effect<void, ProviderServiceError>;

  readonly backgroundTask: (
    input: ProviderBackgroundTaskInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  readonly steerSubagent: (
    input: ProviderSteerSubagentInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  readonly respondToRequest: (
    input: ProviderRespondToRequestInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  readonly respondToUserInput: (
    input: ProviderRespondToUserInputInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  readonly stopSession: (
    input: ProviderStopSessionInput,
  ) => Effect.Effect<void, ProviderServiceError>;

  readonly stopRuntimeSession?: (input: {
    readonly threadId: ThreadId;
    readonly onlyIfIdleSince?: string;
    readonly onlyIfNoActiveTurn?: true;
    readonly expectedLifecycleGeneration?: string | null;
    readonly controlRequestId?: string;
  }) => Effect.Effect<void, ProviderServiceError>;

  readonly getRuntimeSessionStopTarget?: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<ProviderRuntimeSessionStopTarget, ProviderServiceError>;

  readonly withRuntimeSessionStopTarget?: <A, E, R>(
    input: { readonly threadId: ThreadId },
    use: (target: ProviderRuntimeSessionStopTarget) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderServiceError, R>;

  /**
   * Whether provider-native background tasks are currently keeping the
   * thread's runtime alive. Restart-oriented recovery paths must check this
   * before stopRuntimeSession: killing the shared subprocess silently
   * terminates those tasks.
   */
  readonly hasLiveRuntimeTasks?: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId?: string;
    readonly turnId?: TurnId;
  }) => Effect.Effect<boolean>;

  readonly getSessionAdditionalDirectories?: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<string> | undefined, ProviderServiceError>;

  readonly clearSessionResumeCursor?: (input: {
    readonly threadId: ThreadId;
    readonly preserveActiveRuntime?: boolean;
    readonly priorTranscriptBootstrapPending?: boolean;
  }) => Effect.Effect<void, ProviderServiceError>;

  readonly listSessions: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  readonly listRetainedSessions?: () => Effect.Effect<ReadonlyArray<ProviderSession>>;

  readonly getPersistedSessionProfile: (
    threadId: ThreadId,
  ) => Effect.Effect<PersistedProviderSessionProfile | undefined, ProviderServiceError>;

  readonly getCapabilities: (
    provider: ProviderKind,
  ) => Effect.Effect<ProviderAdapterCapabilities, ProviderServiceError>;

  readonly rollbackConversation: (input: {
    readonly threadId: ThreadId;
    readonly numTurns: number;
  }) => Effect.Effect<void, ProviderServiceError>;

  readonly prewarmSession?: (input: {
    readonly threadId: ThreadId;
    readonly projectRoot?: string;
  }) => Effect.Effect<boolean, ProviderServiceError>;

  readonly prewarmDraftSession?: (
    threadId: ThreadId,
    input: ProviderSessionStartInput,
  ) => Effect.Effect<boolean, ProviderServiceError>;

  readonly releaseDraftPrewarm?: (threadId: ThreadId) => Effect.Effect<void>;

  readonly compactThread: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProviderServiceError>;

  /** List MCP servers reported by the provider-native runtime. */
  readonly listMcpServers: (
    input: ProviderListMcpServersInput,
  ) => Effect.Effect<ProviderListMcpServersResult, ProviderServiceError>;

  /** Reload all MCP server runtimes for a provider session. */
  readonly reloadMcpServers: (
    input: ProviderListMcpServersInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, ProviderServiceError>;

  /** Enable a configured MCP server and reload the provider runtime. */
  readonly connectMcpServer: (
    input: ProviderMcpServerActionInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, ProviderServiceError>;

  /** Disable a configured MCP server and reload the provider runtime. */
  readonly disconnectMcpServer: (
    input: ProviderMcpServerActionInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, ProviderServiceError>;

  /** Disable and re-enable one configured MCP server to force a fresh runtime handshake. */
  readonly restartMcpServer: (
    input: ProviderMcpServerActionInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, ProviderServiceError>;

  /** Add or update a configured MCP server and reload the provider runtime. */
  readonly addMcpServer: (
    input: ProviderAddMcpServerInput,
  ) => Effect.Effect<ProviderMcpServerActionResult, ProviderServiceError>;

  /**
   * Stop provider event producers, drain the lossless fan-out while subscribers
   * are still live, and then close the publication bus. Safe to call repeatedly.
   */
  readonly closeRuntimeEvents: Effect.Effect<void>;

  readonly getRuntimeEventPumpHealth?: () => Effect.Effect<
    ReadonlyArray<ProviderRuntimeEventPumpHealth>
  >;

  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;

  readonly streamPersistedEvents?: Stream.Stream<PersistedProviderRuntimeEvent>;
}

export class ProviderService extends ServiceMap.Service<ProviderService, ProviderServiceShape>()(
  "synara/provider/Services/ProviderService",
) {}
