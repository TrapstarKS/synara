import { makeCanvasLibraryTools } from "../canvasLibraryTools";
import { makeRemoteAwareTools, receiveRemoteTool } from "../remoteTools";
import {
  makeCompanionPeerAgentDirectory,
  makeCompanionPeerAgentPermission,
  makePeerAgentBridge,
  makePeerAwareTools,
} from "../peerAgentTools";
import { makeDefaultCompanionAdmin, makeDefaultPeerBridgeTarget } from "../../peerBridgeClient";
import { ServerEnvironment } from "../../environment/Services/ServerEnvironment";
import { HostConnectionRegistryService } from "../../hostConnections/registry";
import { ProjectionThreadMessageRepository } from "../../persistence/Services/ProjectionThreadMessages.ts";
/**
 * AgentGatewayLive - Synara app-control MCP tool surface.
 *
 * Implements the `synara_*` tools served over `POST /mcp` (streamable HTTP,
 * stateless JSON responses). Every provider session gets this endpoint plus a
 * thread-bound bearer token injected at session start, so any agent running in
 * a Synara thread can list/read/create/steer threads and manage heartbeat
 * automations - the same host-tool pattern the Codex desktop app uses.
 *
 * All tools delegate to existing services (OrchestrationEngine dispatch,
 * ProjectionSnapshotQuery reads, AutomationService, GitCore); no orchestration
 * state lives here.
 *
 * @module agentGateway/Layers/AgentGateway
 */
import { computerSpaceDesignationForMessages } from "../../computer/computerSpaceDesignation.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { WorkspaceEntries } from "../../workspace/Services/WorkspaceEntries";
import { WorkspaceFileSystem } from "../../workspace/Services/WorkspaceFileSystem";
import { makeWorkspaceExecutionTools } from "../workspaceExecutionTools";

import {
  COMPUTER_SETUP_REQUIRED_ACTIVITY_KIND,
  COMPUTER_CONTROL_DENIED_ACTIVITY_KIND,
  CommandId,
  INLINE_VISUAL_ACTIVITY_KIND,
  CANVAS_TURN_ACTIVITY_KIND,
  EventId,
  SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION,
  SynaraSendMessageInput,
  MessageId,
  THREAD_GOAL_BLOCK_ATTEMPT_LIMIT,
  ProjectId,
  THREAD_GOAL_MAX_CHARS,
  ThreadId,
  TurnId,
  type ComputerBuildSignature,
  type ComputerPermission,
  type ComputerSetupRequiredPayload,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
  type ProviderApprovalDecision,
  type ProviderKind,
  type RuntimeMode,
  type TurnDispatchMode,
  type ServerProviderStatus,
} from "@synara/contracts";
import { PROVIDER_USAGE_PROVIDERS } from "@synara/shared/providerUsage";
import { runtimeModeEscalatesPrivilege } from "@synara/shared/runtimeMode";
import { INLINE_VISUALS_BETA_FEATURE } from "@synara/shared/betaFeatures";
import { pullRequestLinkKey, visiblePullRequestLinks } from "@synara/shared/threadPullRequestLinks";
import { deriveProviderInstances, isProviderKind } from "@synara/shared/providerInstances";
import { Cause, Clock, Effect, Layer, Option, Ref, Schedule, Schema } from "effect";

import { GitCore } from "../../git/Services/GitCore.ts";
import { GitManager } from "../../git/Services/GitManager.ts";
import { ServerConfig } from "../../config.ts";
import { MindService } from "../../mind/Services/MindService.ts";
import { COMMAND_PRODUCED_NO_EVENTS } from "../../orchestration/Errors.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { AutomationService } from "../../automation/Services/AutomationService.ts";
import { buildAutomationProposalActivity } from "../../automation/proposalActivity.ts";
import { ProjectAgentService } from "../../projectAgent/Services/ProjectAgentService.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationEventDeliveryRepository } from "../../persistence/Services/OrchestrationEventDeliveries.ts";
import { ProviderRuntimeEventRepository } from "../../persistence/Services/ProviderRuntimeEvents.ts";
import { ThreadDiagnosticsQuery } from "../../diagnostics/Services/ThreadDiagnosticsQuery.ts";
import { AgentGateway, type AgentGatewayShape } from "../Services/AgentGateway.ts";
import { AgentGatewayCredentials } from "../Services/AgentGatewayCredentials.ts";
import { AgentGatewayOperationRepository } from "../Services/AgentGatewayOperationRepository.ts";
import { AgentGatewayScanSignal } from "../Services/AgentGatewayScanSignal.ts";
import { ProviderDiscoveryService } from "../../provider/Services/ProviderDiscoveryService.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { TrapFastWorkerSlots } from "../Services/TrapFastWorkerSlots.ts";
import { readProviderUsageForAgents } from "../../providerUsage/agentReader.ts";
import { collectProviderUsageSnapshots, listProviderUsage } from "../../providerUsage/index.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { resolveClaudeAutoPool } from "../../provider/claudeAutoPool.ts";
import {
  AGENT_GATEWAY_TARGET_OPTIONS_DESCRIPTION,
  resolveAgentGatewayTarget,
  listDriverAccounts,
  type ClaudeAutoPoolProbe,
  pickDriverStatus,
  type AgentGatewayProviderAvailability,
  type AgentGatewayProviderInstanceAvailability,
} from "../targetResolver.ts";
import { mcpToolResultError, mcpToolResultJson } from "../protocol.ts";
import { gatewayIsoNow as isoNow, stableGatewayDigest } from "../creationUtils.ts";
import {
  MODEL_SELECTION_INPUT_SCHEMA,
  PROVIDER_KINDS,
  ToolInputError,
  buildModelSelection,
  decodeCreateThreadsInput,
  errorText,
  parseProviderKind,
  readBooleanArg,
  readRecordArg,
  readStringArg,
} from "../toolInput.ts";
import {
  GatewayToolError,
  gatewayToolErrorResult,
  WRITE_TOOL_ANNOTATIONS,
  type ToolContext,
  type ToolEntry,
} from "../toolRuntime.ts";
import { makeAgentGatewayMcpTransport } from "../mcpTransport.ts";
import {
  DEFAULT_FOLLOW_UP_MODE,
  FOLLOW_UP_DISPATCH_DESCRIPTION,
  FOLLOW_UP_MODE_DESCRIPTION,
  FOLLOW_UP_MODES,
  isFollowUpMode,
  resolveFollowUpDispatchMode,
} from "../followUpDispatchPolicy.ts";
import { makeAutoContinuationBudget } from "../autoContinuationBudget.ts";
import { deliverGatewayCompletions } from "../completionDelivery.ts";
import { makeAwaitRegistration, makeAwaitThreads } from "../awaitThreads.ts";
import { makeAwaitedDispatch } from "../awaitedDispatch.ts";
import { makeCoordinatorQuestions } from "../coordinatorQuestions.ts";
import { makeThreadCoordination } from "../threadCoordination.ts";
import { recoverInterruptedAgentGatewayOperations } from "../startupRecovery.ts";
import { appendThreadCreationRecap, makeCreateThreadsHandler } from "../creationCoordinator.ts";
import { makeHubWorkGateway } from "../hubWorkGateway";
import { makeOrchestraDelegateTool } from "../orchestraDelegateTool.ts";
import { makeOrchestraInlineWait } from "../orchestraInlineWait.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts";
import { QueuedTurnPromotionRepository } from "../../persistence/Services/QueuedTurnPromotions";
import { HubWorkRepository } from "../../persistence/Services/HubWorkRepository";
import { ProjectAgentRepository } from "../../persistence/Services/ProjectAgentRepository";
import { ManagedAttachmentRepository } from "../../persistence/Services/ManagedAttachments";
import { resolveHubWorkSource, renderHubWorkPrompt } from "../hubWorkSource";
import { cloneDelegatedAttachments } from "../delegatedAttachments";
import { LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL } from "../../managedAttachmentPrincipal";

import { makeAgentGatewayAutomationTools } from "../automationTools.ts";
import { makeAgentGatewayMemoryTools } from "../memoryTools.ts";
import { makeDecisionTools } from "../decisionTools.ts";
import { decisionRequestedCommand } from "../../decisions/activities.ts";
import { decisionRoleOf } from "../../decisions/Layers/DecisionService.ts";
import { DecisionRepository } from "../../decisions/Services/DecisionRepository.ts";
import {
  DecisionResolution,
  type DecisionRequester,
} from "../../decisions/Services/DecisionResolution.ts";
import { AgentesChatDecisionForwarder } from "../../decisions/forwardAgentesChat.ts";
import { DecisionService } from "../../decisions/Services/DecisionService.ts";
import { makeAgentGatewaySecretRequestTools } from "../secretRequestTools.ts";
import {
  SECRET_REQUESTS_DIRECTORY,
  SecretRequestService,
} from "../../secrets/SecretRequestService.ts";
import { SecretValueRegistry } from "../../secrets/secretValueRegistry.ts";
import { hasOpenOwnerSession } from "../../wsConnectionSessions.ts";
import { makeConnectorTools } from "../connectorTools.ts";
import { projectAgentConnectorIds } from "../../projectAgent/connectorAccess.ts";
import { McpConnectors } from "../../mcpConnectors/Services/McpConnectors.ts";
import { makeAgentGatewayBrowserTools } from "../browserTools.ts";
import { makeAgentGatewayComputerBrowserTools } from "../computerBrowserTools.ts";
import { computerApprovalDisplayArgs } from "../computerApprovalDisplay.ts";
import { makeAgentGatewayDeviceTools } from "../deviceTools.ts";
import { makeAgentGatewayMcpTools } from "../mcpTools.ts";
import { DeviceService } from "../../device/Services/DeviceService.ts";
import {
  COMPUTER_CONTROL_CAPABILITY,
  makeAgentGatewayComputerTools,
  type AgentGatewayComputerToolsOptions,
} from "../computerTools.ts";
import { isSynaraComputerToolFamilyName } from "../computerToolPermission.ts";
import { ComputerService } from "../../computer/Services/ComputerService.ts";
import { computerApprovalGate } from "../../computer/ComputerApprovalGate.ts";
import { makeComputerForegroundConsent } from "../computerForegroundConsent.ts";
import { BrowserAutomationHost } from "../../browserAutomation/Services/BrowserAutomationHost.ts";
import { makeBrowserAutomationHost } from "../../browserAutomation/Layers/BrowserAutomationHost.ts";
import { makeProjectAgentTools } from "../projectAgentTools.ts";
import { isServerGroupsEnabled } from "../../projectAgent/groupsBetaGate.ts";
import { makeThreadReadTools } from "../threadReadTools.ts";
import { makeThreadDiagnosticTools } from "../threadDiagnosticTools.ts";
import { makeAgentGatewayUsageTools } from "../usageTools.ts";
import { makeAgentGatewayKanbanTools } from "../kanbanTools.ts";
import { makeAgentGatewayTodoTools } from "../todoTools.ts";
import { makeSeedConversationTools } from "../seedConversationTools.ts";
import { makeAgentGatewayInlineVisualTools } from "../inlineVisualTools.ts";
import { makeAgentGatewaySecretTools } from "../secretTools.ts";
import { secretRequestGate } from "../../secrets/SecretRequestGate.ts";
import { makeAgentGatewayTurnPlanTools } from "../turnPlanTools.ts";
import { TodoService } from "../../todo/Services/TodoService.ts";
import { isServerBetaFeatureEnabled } from "../../betaFeatureGate.ts";
import { pruneProjectedArchivedManagedWorktrees } from "../../managedWorktrees.ts";
import { resolveThreadWorkspaceCwd } from "../../checkpointing/Utils.ts";
import { MateService } from "../../mates/Services/MateService.ts";
import { isServerMatesEnabled } from "../../mates/matesGate.ts";
import { makeMateTools } from "../mateTools.ts";

const providerInstanceAvailability = (
  instance: ReturnType<typeof deriveProviderInstances>[number],
  status: ServerProviderStatus | undefined,
): AgentGatewayProviderInstanceAvailability => {
  const result = {
    instanceId: instance.instanceId,
    displayName: instance.displayName,
    isDefault: instance.isDefault,
    enabled: instance.enabled,
  };
  return status === undefined
    ? result
    : {
        ...result,
        available: status.available,
        authStatus: status.authStatus,
      };
};

// Providers already receive the versioned host policy exactly once in their
// private prompt. MCP clients prepend initialize.instructions to every exposed
// tool definition, so repeating the full policy here adds tens of thousands of
// context characters per round without adding authority or safety.
const AGENT_GATEWAY_INSTRUCTIONS =
  "Synara tools are thread-scoped. Use browser_* only for Synara's shared in-app browser runtime; follow the provider-delivered <synara_host_context> for full policy.";

function readThreadGoalArg(args: Record<string, unknown>): string {
  if (!("goal" in args)) {
    throw new ToolInputError(`Missing required argument "goal".`);
  }
  const value = args.goal;
  if (value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new ToolInputError(`Argument "goal" must be a string or null.`);
  }
  const goal = value.trim();
  if (goal.length > THREAD_GOAL_MAX_CHARS) {
    throw new ToolInputError(
      `Argument "goal" must be at most ${THREAD_GOAL_MAX_CHARS} characters.`,
    );
  }
  return goal;
}

function agentCommandGuard(context: ToolContext) {
  if (context.callerTurnId === null) {
    throw new ToolInputError("Agent command requires an exact active caller turn.");
  }
  return {
    agentCallerThreadId: ThreadId.makeUnsafe(context.callerThreadId),
    agentCallerTurnId: TurnId.makeUnsafe(context.callerTurnId),
  } as const;
}

/** Run one scan step, logging any failure or defect so the remaining steps still run. */
export const superviseScanStep = <A, E, R>(label: string, step: Effect.Effect<A, E, R>) =>
  step.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning(label, { cause: Cause.pretty(cause) }),
    ),
  );

/**
 * Repeat a scan pass every second and record when each pass finished in `lastPassAt`.
 * `wake`, when given, starts the next pass early; the one-second tick stays as the safety net.
 * Anything that escapes the pass restarts the loop with capped exponential backoff.
 */
export const superviseScanLoop = <R>(
  label: string,
  pass: Effect.Effect<void, never, R>,
  lastPassAt: Ref.Ref<number | null>,
  wake?: Effect.Effect<void>,
) =>
  pass.pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.flatMap((now) => Ref.set(lastPassAt, now)),
    Effect.andThen(wake ? Effect.race(Effect.sleep(1000), wake) : Effect.sleep(1000)),
    Effect.forever,
    Effect.sandbox,
    Effect.tapError((cause) =>
      Effect.logError(`${label} loop restarting`, { cause: Cause.pretty(cause) }),
    ),
    Effect.retry({
      schedule: Schedule.exponential("1 second").pipe(
        Schedule.either(Schedule.spaced("30 seconds")),
      ),
      while: (cause) => !Cause.hasInterruptsOnly(cause),
    }),
  );

const lacksTarget = (spec: unknown) =>
  typeof spec === "object" && spec !== null && !("target" in spec);

export const makeAgentGateway = Effect.gen(function* () {
  const credentials = yield* AgentGatewayCredentials;
  const environment = Option.getOrUndefined(yield* Effect.serviceOption(ServerEnvironment));
  const connections = Option.getOrUndefined(
    yield* Effect.serviceOption(HostConnectionRegistryService),
  );
  const snapshotQuery = yield* ProjectionSnapshotQuery;
  const orchestrationEngine = yield* OrchestrationEngineService;
  const automationService = yield* AutomationService;
  const mindService = yield* MindService;
  const mcpConnectors = Option.getOrUndefined(yield* Effect.serviceOption(McpConnectors));
  const projectAgentService = yield* ProjectAgentService;
  // Mates (Beta): optional so gateway tests and Stable builds run without it.
  const mateService = Option.getOrUndefined(yield* Effect.serviceOption(MateService));
  const matesOn = () => mateService !== undefined && isServerMatesEnabled();
  const todoService = yield* TodoService;
  const git = yield* GitCore;
  const gitManager = yield* GitManager;
  const providerDiscovery = yield* ProviderDiscoveryService;
  const providerService = Option.getOrUndefined(yield* Effect.serviceOption(ProviderService));
  const providerHealth = yield* ProviderHealth;
  const serverSettings = yield* ServerSettingsService;
  const operationRepository = yield* AgentGatewayOperationRepository;
  const projectionTurns = yield* ProjectionTurnRepository;
  const eventStore = yield* OrchestrationEventStore;
  const eventDeliveries = yield* OrchestrationEventDeliveryRepository;
  const providerRuntimeEvents = yield* ProviderRuntimeEventRepository;
  const diagnostics = yield* ThreadDiagnosticsQuery;
  const serverConfig = yield* ServerConfig;
  const workspaceEntries = Option.getOrUndefined(yield* Effect.serviceOption(WorkspaceEntries));
  const workspaceFiles = Option.getOrUndefined(yield* Effect.serviceOption(WorkspaceFileSystem));
  const browserAutomationHost = Option.getOrElse(
    yield* Effect.serviceOption(BrowserAutomationHost),
    () => makeBrowserAutomationHost({}),
  );
  // Optional and platform-gated: off macOS (and in tests that do not provide
  // it) the agent never sees the device_* tools at all, rather than being
  // offered eleven tools that can only report an unsupported platform.
  const deviceService = Option.getOrUndefined(yield* Effect.serviceOption(DeviceService));
  const computerService = Option.getOrUndefined(yield* Effect.serviceOption(ComputerService));
  const loadProviderAvailabilities = Effect.gen(function* () {
    const [settings, statuses] = yield* Effect.all([
      serverSettings.getSettings,
      providerHealth.getStatuses,
    ]);
    const instances = deriveProviderInstances(settings);
    const statusByInstance = new Map<string, ServerProviderStatus>();
    for (const status of statuses) {
      const instanceId = status.instanceId ?? status.provider;
      statusByInstance.set(`${status.driver}\u0000${instanceId}`, status);
    }
    return new Map<ProviderKind, AgentGatewayProviderAvailability>(
      PROVIDER_KINDS.map((provider) => {
        const status = pickDriverStatus(statuses, provider);
        const accounts = listDriverAccounts(instances, statuses, provider);
        const providerInstances = instances.filter((instance) => instance.driver === provider);
        return [
          provider,
          {
            enabled: settings.providers[provider].enabled,
            ...(accounts.length > 0 ? { accounts } : {}),
            instances: providerInstances.map((instance) =>
              providerInstanceAvailability(
                instance,
                statusByInstance.get(`${instance.driver}\u0000${instance.instanceId}`),
              ),
            ),
            ...(status
              ? {
                  available: status.available,
                  authStatus: status.authStatus,
                  ...(status.message ? { message: status.message } : {}),
                }
              : {}),
          },
        ];
      }),
    );
  });
  // MOD-21: Claude Auto targets (threads, automations, hub workers) need a non-empty pool.
  const claudeAutoPool: ClaudeAutoPoolProbe = (instanceId) =>
    Effect.all([serverSettings.getSettings, providerHealth.getStatuses]).pipe(
      Effect.flatMap(([settings, statuses]) =>
        resolveClaudeAutoPool({ instanceId, settings, statuses, discovery: providerDiscovery }),
      ),
      Effect.catch(() => Effect.succeed({ slots: [], reasons: ["pool-unreadable"] })),
    );
  const loadProviderUsage = (provider?: ProviderKind, instanceId?: string) =>
    Effect.gen(function* () {
      const settings = yield* serverSettings.getSettings.pipe(Effect.timeout("3 seconds"));
      const enabledProviders = new Set(
        PROVIDER_USAGE_PROVIDERS.filter((kind) => settings.providers[kind].enabled),
      );
      return yield* readProviderUsageForAgents({
        providers: provider ? [provider] : [...enabledProviders],
        enabledProviders,
        loadSnapshot: (kind) =>
          instanceId && instanceId !== kind
            ? listProviderUsage({ provider: kind }).pipe(
                Effect.provideService(ServerConfig, serverConfig),
                Effect.provideService(ServerSettingsService, serverSettings),
                Effect.map(
                  (snapshots) =>
                    snapshots.find((snapshot) => snapshot.instanceId === instanceId) ?? null,
                ),
              )
            : Effect.promise(() =>
                collectProviderUsageSnapshots(
                  {
                    homeDir: serverConfig.homeDir,
                    env: process.env,
                    platform: process.platform,
                    nowMs: Date.now(),
                    claudeBinaryPath: settings.providers.claudeAgent.binaryPath,
                  },
                  { providers: [kind] },
                ),
              ).pipe(Effect.map((snapshots) => snapshots[0] ?? null)),
      });
    });

  yield* recoverInterruptedAgentGatewayOperations({
    operationRepository,
    snapshotQuery,
    orchestrationEngine,
    git,
  });

  const awaitedDispatch = yield* makeAwaitedDispatch({ snapshotQuery, orchestrationEngine });
  const awaitRegistration = yield* makeAwaitRegistration({ snapshotQuery, orchestrationEngine });
  const coordinatorQuestions = yield* makeCoordinatorQuestions({
    snapshotQuery,
    projectionTurns,
    completionRepository: operationRepository.completions,
    orchestrationEngine,
  });
  const awaitThreads = yield* makeAwaitThreads({
    snapshotQuery,
    projectionTurns,
    completionRepository: operationRepository.completions,
    orchestrationEngine,
    readDefaultDeadlineMinutes: serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.waitDeadlineMinutes),
    ),
    coordination: coordinatorQuestions,
  });
  const orchestraInlineWait = yield* makeOrchestraInlineWait({
    snapshotQuery,
    projectionTurns,
    completionRepository: operationRepository.completions,
  });
  const coordination = yield* makeThreadCoordination({
    snapshotQuery,
    orchestrationEngine,
    questions: coordinatorQuestions,
  });

  const autoBudget = yield* makeAutoContinuationBudget;
  const scanSignal = Option.getOrUndefined(yield* Effect.serviceOption(AgentGatewayScanSignal));

  // ponytail: last pass time is kept here only; expose it on the service when a diagnostic reads it.
  const lastGatewayScanAt = yield* Ref.make<number | null>(null);
  yield* Effect.forkScoped(
    superviseScanLoop(
      "gateway scan",
      Effect.all(
        [
          superviseScanStep(
            "gateway completion scan failed",
            deliverGatewayCompletions({
              repository: operationRepository.completions,
              snapshotQuery,
              projectionTurns,
              orchestrationEngine,
              autoBudget,
            }),
          ),
          superviseScanStep("awaited dispatch scan failed", awaitedDispatch.repairPending()),
          superviseScanStep(
            "coordinator question scan failed",
            coordinatorQuestions.deliverPending(),
          ),
          superviseScanStep(
            "orchestrator auto-wait scan failed",
            awaitThreads.armOrchestratorWaits(),
          ),
          superviseScanStep(
            "until=any continuation scan failed",
            awaitThreads.armUntilAnyContinuations(),
          ),
          superviseScanStep("gateway wait scan failed", awaitThreads.deliverPending()),
        ],
        { discard: true },
      ),
      lastGatewayScanAt,
      scanSignal?.wait,
    ),
  );

  const requireThreadShell = (threadId: string) =>
    snapshotQuery.getThreadShellById(ThreadId.makeUnsafe(threadId)).pipe(
      Effect.mapError((error) => new ToolInputError(errorText(error))),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new ToolInputError(`Thread "${threadId}" was not found.`)),
          onSome: (shell) => Effect.succeed(shell),
        }),
      ),
    );

  // Automation targets resolve like thread-creation targets: live provider availability
  // and model discovery, against the workspace of the project the automation belongs to.
  const resolveAutomationTarget = (input: {
    readonly target: ModelSelection;
    readonly projectId: ProjectId;
  }): Effect.Effect<ModelSelection, unknown> =>
    Effect.gen(function* () {
      const project = yield* snapshotQuery.getProjectShellById(input.projectId).pipe(
        Effect.mapError((error) => new ToolInputError(errorText(error))),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(new ToolInputError(`Project "${input.projectId}" was not found.`)),
            onSome: Effect.succeed,
          }),
        ),
      );
      const providerAvailabilities = yield* loadProviderAvailabilities;
      const availability = providerAvailabilities.get(input.target.provider);
      return yield* resolveAgentGatewayTarget({
        target: input.target,
        discovery: providerDiscovery,
        ...(availability !== undefined ? { availability } : {}),
        cwd: project.workspaceRoot,
        claudeAutoPool,
      });
    });

  // Fork (BOTN-S01): a mate's full control lifts only the ordinary ownership rule, and only for a
  // plain chat. Threads a fork hub manages (its coordinator, workers and members) and threads an
  // external bot created never enter the bypass; the ownership check decides those as usual.
  const mateFullControlCovers = (
    callerId: string,
    target: { readonly id: string; readonly creationSource?: string | null | undefined },
    callerTurnId: string | null,
  ) =>
    Effect.gen(function* () {
      if (!matesOn() || callerTurnId === null || callerId === target.id) return false;
      if (target.creationSource === "external_mcp") return false;
      const principal = yield* projectAgentService
        .resolvePrincipalForThread(ThreadId.makeUnsafe(target.id))
        .pipe(Effect.orElseSucceed(() => null));
      if (principal?.kind !== "unmanaged") return false;
      const control = yield* mateService!
        .fullControlFor({
          callerThreadId: ThreadId.makeUnsafe(callerId),
          callerTurnId,
          targetThreadId: ThreadId.makeUnsafe(target.id),
        })
        .pipe(Effect.orElseSucceed(() => null));
      return control !== null;
    });

  // Privilege boundary shared by every tool that makes another thread execute
  // work or mutates another thread's state: a caller must not drive a thread
  // that runs with more privileges than the user granted the caller itself —
  // otherwise an approval-required or worktree-isolated agent escalates by proxy.
  const assertCallerMayDriveThread = (
    caller: {
      readonly id?: string;
      readonly runtimeMode: RuntimeMode;
      readonly envMode?: string | null | undefined;
    },
    target: {
      readonly id: string;
      readonly runtimeMode: RuntimeMode;
      readonly envMode?: string | null | undefined;
      readonly creationSource?: string | null | undefined;
    },
    options?: {
      /** The caller's turn from the ToolContext; only a turn can carry a mate's full control. */
      readonly callerTurnId?: string | null | undefined;
    },
  ) =>
    Effect.gen(function* () {
      // Fork (BOTN-S01): upstream let a SynMate "full control" turn return here before every
      // check below. In the fork the privilege and worktree→local guards always run, for mates
      // too; full control can only lift the hub ownership rule further down.
      if (runtimeModeEscalatesPrivilege(caller.runtimeMode, target.runtimeMode)) {
        return yield* Effect.fail(
          new ToolInputError(
            `Thread "${target.id}" runs in "${target.runtimeMode}" mode but your thread runs in "${caller.runtimeMode}"; you cannot drive higher-privileged threads. Ask the user to do this or to elevate your thread.`,
          ),
        );
      }
      if (caller.envMode === "worktree" && (target.envMode ?? "local") === "local") {
        return yield* Effect.fail(
          new ToolInputError(
            `Thread "${target.id}" runs on the shared local checkout but your thread is isolated in a worktree; you cannot drive local-checkout threads. Ask the user to do this from a local thread.`,
          ),
        );
      }
      if (!caller.id) return; // Remote callers have no local coordinator identity.
      if (yield* mateFullControlCovers(caller.id, target, options?.callerTurnId ?? null)) return;
      yield* projectAgentService
        .assertCallerMayDriveManagedThread({
          callerThreadId: ThreadId.makeUnsafe(caller.id),
          targetThreadId: ThreadId.makeUnsafe(target.id),
        })
        .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
    });

  const readTools = makeThreadReadTools({
    snapshotQuery,
    projectionTurns,
    providerDiscovery,
    loadProviderAvailabilities,
    claudeAutoPool,
    requireThreadShell,
    workspacePaths: {
      homeDir: serverConfig.homeDir,
      chatWorkspaceRoot: serverConfig.chatWorkspaceRoot,
    },
    loadProviderUsage,
    markReadByCreator: operationRepository.completions.markReadByCreator,
  });
  const diagnosticTools = makeThreadDiagnosticTools({
    snapshotQuery,
    diagnostics,
    eventStore,
    providerRuntimeEvents,
    eventDeliveries,
    requireThreadShell,
    listRetiredWriteAuthorities: credentials.listRetiredWriteAuthorities,
  });

  // --- write tools ----------------------------------------------------------

  const projectRepository = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectAgentRepository),
  );
  // ORQ-34: optional; the Claude adapter publishes native subagent slots here.
  const trapFastWorkerSlots = Option.getOrUndefined(
    yield* Effect.serviceOption(TrapFastWorkerSlots),
  );
  const runCreateThreads = yield* makeCreateThreadsHandler({
    snapshotQuery,
    orchestrationEngine,
    git,
    providerDiscovery,
    operationRepository,
    projectionTurns,
    serverConfig,
    loadProviderAvailabilities,
    claudeAutoPool,
    ...(trapFastWorkerSlots ? { trapFastWorkerSlots } : {}),
    requireThreadShell,
    awaitedDispatch,
    announceWait: awaitRegistration.announceRegistration,
    authorizeManagedGoalCreation: (input) =>
      projectAgentService
        .authorizeManagedGoalCreation(input)
        .pipe(Effect.mapError((error) => new ToolInputError(error.message))),
    recordManagedWorkerThreads: (input) =>
      projectAgentService
        .recordManagedWorkerThreads(input)
        .pipe(Effect.mapError((error) => new ToolInputError(error.message))),
    assertCreateTargetProject: (input) =>
      projectAgentService
        .assertCallerMayCreateThreadInProject({
          callerThreadId: ThreadId.makeUnsafe(input.callerThreadId),
          targetProjectId: input.targetProjectId,
        })
        .pipe(Effect.mapError((error) => new ToolInputError(error.message))),
    ...(projectRepository
      ? {
          resolveHubWorkerAutoCompactWindow: (callerThreadId: string) =>
            Effect.gen(function* () {
              const principal = yield* projectAgentService.resolvePrincipalForThread(
                ThreadId.makeUnsafe(callerThreadId),
              );
              if (principal.kind !== "coordinator") return undefined;
              const config = yield* projectRepository.getConfig(principal.projectId);
              return Option.getOrUndefined(config)?.workerRouting?.autoCompactWindow;
            }).pipe(Effect.catch(() => Effect.succeed(undefined))),
        }
      : {}),
  });

  const hubRepository = Option.getOrUndefined(yield* Effect.serviceOption(HubWorkRepository));
  const attachmentRepository = Option.getOrUndefined(
    yield* Effect.serviceOption(ManagedAttachmentRepository),
  );
  const queuedTurnPromotions = Option.getOrUndefined(
    yield* Effect.serviceOption(QueuedTurnPromotionRepository),
  );
  const commandReceipts = Option.getOrUndefined(
    yield* Effect.serviceOption(OrchestrationCommandReceiptRepository),
  );
  const hubMessages = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectionThreadMessageRepository),
  );
  const hubGateway =
    hubRepository && projectRepository && attachmentRepository
      ? makeHubWorkGateway({
          repository: hubRepository,
          creationOperations: operationRepository,
          ...(hubMessages ? { messages: hubMessages } : {}),
          projectAgentRepository: projectRepository,
          projectAgentService,
          snapshotQuery,
          projectionTurns,
          git,
          ...(commandReceipts ? { commandReceipts } : {}),
          ...(queuedTurnPromotions ? { queuedTurnPromotions } : {}),
          attachments: attachmentRepository,
          serverConfig,
          createThreads: runCreateThreads,
          ...(mateService
            ? {
                delegatedSources: mateService.delegatedSources,
                isMateProject: mateService.isMateProject,
                ownerNote: mateService.ownerNote,
                selfStartRefusal: mateService.selfStartRefusal,
              }
            : {}),
        })
      : null;
  if (hubGateway && projectRepository && isServerGroupsEnabled()) {
    yield* hubGateway.recover;
    yield* Effect.forkScoped(
      superviseScanLoop(
        "hub work scan",
        superviseScanStep("hub work scan failed", hubGateway.tick),
        yield* Ref.make<number | null>(null),
      ),
    );
  }
  const createWithHubQueue = (
    input: Parameters<typeof runCreateThreads>[0],
    context: ToolContext,
  ) =>
    Effect.gen(function* () {
      const hubResult =
        hubGateway && !context.remoteCaller ? yield* hubGateway.submit(input, context) : null;
      if (hubResult) return hubResult;
      const result = yield* runCreateThreads(input, {
        kind: "provider-session",
        callerThreadId: context.callerThreadId,
        callerTurnId: context.callerTurnId,
        assertAuthority: context.assertCallerTurnActive,
        prepareWait: () => awaitRegistration.prepareRegistration(context),
        ...(context.remoteCaller ? { remoteCaller: context.remoteCaller } : {}),
      });
      return result;
    });
  // A Hub coordinator may omit a worker's target: it gets the Hub's
  // workerRouting.modelSelection. Everyone else keeps the required-target error.
  const fillHubWorkerTargets = (args: Record<string, unknown>, context: ToolContext) =>
    Effect.gen(function* () {
      const threads = Array.isArray(args.threads) ? (args.threads as unknown[]) : [];
      if (
        !threads.some(lacksTarget) ||
        !projectRepository ||
        context.remoteCaller ||
        !isServerGroupsEnabled()
      )
        return args;
      const principal = yield* projectAgentService.resolvePrincipalForThread(
        ThreadId.makeUnsafe(context.callerThreadId),
      );
      if (principal.kind !== "coordinator") return args;
      const config = yield* projectRepository.getConfig(principal.projectId);
      const target = Option.getOrUndefined(config)?.workerRouting?.modelSelection;
      if (!target) return args;
      return {
        ...args,
        threads: threads.map((spec) =>
          lacksTarget(spec) ? Object.assign({}, spec, { target }) : spec,
        ),
      };
    }).pipe(Effect.catch(() => Effect.succeed(args)));
  const contextMessageIdsSchema = {
    type: "array",
    maxItems: 16,
    items: { type: "string" },
    description:
      "IDs of original human messages in this coordinator conversation. Omit only when delegating the current human turn. Synara forwards their canonical text and attachments.",
  };
  const taskKeySchema = {
    type: "string",
    maxLength: 128,
    description:
      "Stable identity of this task inside the request. In a Hub, pass one short lowercase key per task (letters, digits, '.', '_', ':', '-'). Synara freezes the key at the first decision, so retrying or restarting with the same key reuses the same worker instead of creating a second one, while a new key adds a new task from the same original message. Ignore this outside Hubs.",
  };
  const routingReasonSchema = {
    type: "string",
    maxLength: 500,
    description:
      "One short sentence explaining to the user why this task is routed to a worker. Recorded with the task card; it grants no permission.",
  };

  const trapFastModeSchema = {
    type: "boolean",
    description:
      "Trap fast mode for the created thread. Omit to copy the creating thread's current value once; later changes to the creator do not propagate.",
  };

  const createThreads: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_create_threads",
      description:
        "Create an exact batch of 1–20 standalone Synara threads. Hub coordinators may omit target to use the hub's worker default. For a Claude target, model `auto` lets Synara pick model and effort when synara_capabilities lists it. Hub coordinators instead submit durable workItems to the Hub queue: accepted does not mean started, and workerThreadId is available after admission. Give each Hub task a stable taskKey: the Hub freezes that key at the first decision, so a retry after a crash or a restart replays the same worker, while a new key from the same original message adds another task. Worktree threads start on a Synara-managed temporary branch pinned at baseRef (or the selected checkout's HEAD) and copy local checkout changes plus .worktreeinclude files when the ref is that checkout's HEAD; on the first turn Synara may rename the branch after the prompt and publish it. Validation/preflight failures create nothing and may be corrected with the same requestId; durable retries replay the exact operation. Each created thread's result includes a ready-to-use link (`thread://<threadId>`); when you mention a thread in a message to the user, write it as a markdown link like [title](thread://<threadId>).",
      inputSchema: {
        type: "object",
        properties: {
          requestId: {
            type: "string",
            maxLength: 256,
            description: "Stable id for this exact user-requested creation plan.",
          },
          awaitResult: {
            type: "boolean",
            description:
              "Durably wait for this batch's exact initial messages and continue the creator once with all results. Returns immediately; finish your response when independent work is done. Each entry may override this setting.",
          },
          resumeCreatorOnComplete: {
            type: "boolean",
            description:
              "Resume this same local thread once all initial runs finish, if the creating turn still owns it. On by default for a batch this thread creates for itself from a human-started turn; the result's completion.next says whether it is armed. Pass false to keep the results out of a later turn, for example when this turn waits for them or the threads are independent work the user will follow.",
          },
          threads: {
            type: "array",
            minItems: 1,
            maxItems: SYNARA_GATEWAY_MAX_THREADS_PER_OPERATION,
            items: {
              type: "object",
              properties: {
                awaitResult: {
                  type: "boolean",
                  description: "Override the batch awaitResult setting for this entry.",
                },
                notifyCreatorOnComplete: {
                  type: "boolean",
                  description:
                    "Passively return the initial run result to this creating thread on its next turn instead of resuming it; goal runs are unsupported.",
                },
                contextMessageIds: contextMessageIdsSchema,
                taskKey: taskKeySchema,
                routingReason: routingReasonSchema,
                prompt: { type: "string" },
                title: { type: "string" },
                target: {
                  ...MODEL_SELECTION_INPUT_SCHEMA,
                },
                projectId: { type: "string" },
                environment: { type: "string", enum: ["local", "worktree"] },
                baseRef: {
                  type: "string",
                  description:
                    "Local Git revision, #PR, or GitHub pull-request URL the worktree is pinned at. Defaults to the selected checkout's HEAD.",
                },
                runtimeMode: {
                  type: "string",
                  enum: ["approval-required", "full-access"],
                  description:
                    "Omit to inherit the creating Hub coordinator's approval mode, including Approve for me. An explicit mode takes precedence.",
                },
                trapFastMode: trapFastModeSchema,
              },
              required: ["prompt"],
              additionalProperties: false,
            },
          },
        },
        required: ["requestId", "threads"],
        additionalProperties: false,
      },
      annotations: {
        title: "Create Synara threads",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    handler: (args, context) =>
      fillHubWorkerTargets(args, context).pipe(
        Effect.flatMap((filled) => createWithHubQueue(decodeCreateThreadsInput(filled), context)),
      ),
  };

  const createThread: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_create_thread",
      description:
        "Create exactly one standalone Synara thread. Hub coordinators may omit target to use the hub's worker default. For a Claude target, model `auto` lets Synara pick model and effort when synara_capabilities lists it. Hub coordinators receive a durable workItems entry that can remain queued until a worker slot is available; pass a stable taskKey so a retry after a crash or restart reuses the same worker. Worktree threads start on a Synara-managed temporary branch pinned at baseRef; on the first turn Synara may rename the branch after the prompt and publish it. For two or more threads use one synara_create_threads call instead. The result includes a ready-to-use link (`thread://<threadId>`); when you mention the thread in a message to the user, write it as a markdown link like [title](thread://<threadId>).",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string", maxLength: 256 },
          awaitResult: {
            type: "boolean",
            description:
              "Durably wait for this exact initial message and continue this creator once with the result. Returns immediately; finish this response when independent work is done.",
          },
          resumeCreatorOnComplete: {
            type: "boolean",
            description:
              "Resume this same local thread once the initial run finishes. On by default for a thread this thread creates for itself from a human-started turn; the result's completion.next says whether it is armed. Pass false to keep the result out of a later turn, for example when this turn waits for it or the thread is independent work the user will follow.",
          },
          notifyCreatorOnComplete: {
            type: "boolean",
            description:
              "Passively return the initial run result to this creating thread on its next turn instead of resuming it; goal runs are unsupported.",
          },
          contextMessageIds: contextMessageIdsSchema,
          taskKey: taskKeySchema,
          routingReason: routingReasonSchema,
          prompt: { type: "string" },
          title: { type: "string" },
          target: {
            ...MODEL_SELECTION_INPUT_SCHEMA,
          },
          provider: { type: "string", enum: [...PROVIDER_KINDS] },
          model: { type: "string" },
          options: {
            type: "object",
            description: AGENT_GATEWAY_TARGET_OPTIONS_DESCRIPTION,
          },
          projectId: { type: "string" },
          environment: { type: "string", enum: ["local", "worktree"] },
          baseRef: {
            type: "string",
            description:
              "Local Git revision, #PR, or GitHub pull-request URL the worktree is pinned at. Defaults to the selected checkout's HEAD.",
          },
          runtimeMode: {
            type: "string",
            enum: ["approval-required", "full-access"],
            description:
              "Omit to inherit the creating Hub coordinator's approval mode, including Approve for me. An explicit mode takes precedence.",
          },
          trapFastMode: trapFastModeSchema,
        },
        required: ["requestId", "prompt"],
        additionalProperties: false,
      },
      annotations: {
        title: "Create a Synara thread",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    handler: (args, context) =>
      Effect.suspend(() => {
        const explicitTarget = readRecordArg(args, "target");
        let target: Record<string, unknown> | undefined;
        if (explicitTarget) {
          target = explicitTarget;
        } else if (args.provider !== undefined) {
          const provider = parseProviderKind(readStringArg(args, "provider", { required: true })!);
          const modelSelection = buildModelSelection(provider, readStringArg(args, "model"));
          const options = readRecordArg(args, "options");
          target = {
            ...modelSelection,
            ...(options ? { options } : {}),
          };
        }
        const spec: Record<string, unknown> = {
          prompt: readStringArg(args, "prompt", { required: true })!,
          ...(target ? { target } : {}),
        };
        for (const key of [
          "title",
          "contextMessageIds",
          "taskKey",
          "routingReason",
          "projectId",
          "environment",
          "baseRef",
          "baseBranch",
          "branchName",
          "runtimeMode",
          "trapFastMode",
          "notifyCreatorOnComplete",
          "awaitResult",
        ]) {
          const value = args[key];
          if (value !== undefined) spec[key] = value;
        }
        const input = {
          requestId: readStringArg(args, "requestId", { required: true }),
          ...(args.resumeCreatorOnComplete === undefined
            ? {}
            : { resumeCreatorOnComplete: args.resumeCreatorOnComplete }),
          threads: [spec],
        };
        return fillHubWorkerTargets(input, context).pipe(
          Effect.flatMap((filled) => {
            // No target, no provider and no Hub default: keep the existing error.
            if (!("target" in (filled.threads as Array<object>)[0]!))
              readStringArg(args, "provider", { required: true });
            return createWithHubQueue(decodeCreateThreadsInput(filled), context);
          }),
          Effect.map((result) => {
            if (result.isError) return result;
            const content = result.content[0];
            const parsed = JSON.parse(content?.type === "text" ? content.text : "{}");
            if (parsed.workItems) return result;
            const batch = parsed as {
              operationId?: string;
              requestId?: string;
              instruction?: string;
              threads?: Array<Record<string, unknown>>;
              completion?: Record<string, unknown>;
            };
            return mcpToolResultJson({
              operationId: batch.operationId,
              requestId: batch.requestId,
              ...(batch.threads?.[0] ?? {}),
              ...(batch.instruction ? { instruction: batch.instruction } : {}),
              ...(batch.completion ? { completion: batch.completion } : {}),
            });
          }),
        );
      }).pipe(Effect.catchDefect((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const sendMessage: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_send_message",
      description: FOLLOW_UP_DISPATCH_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "Target thread." },
          message: { type: "string", description: "Message text." },
          contextMessageIds: contextMessageIdsSchema,
          mode: {
            type: "string",
            enum: [...FOLLOW_UP_MODES],
            description: FOLLOW_UP_MODE_DESCRIPTION,
          },
          awaitResult: {
            type: "boolean",
            description:
              "With queue mode and a stable requestId, durably await this exact message and continue this caller once with all delegated results. Returns immediately; finish your response when independent work is done. Awaited steering is unsupported.",
          },
          requestId: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            description:
              "Required when awaitResult is true. Reuse this exact id and message for retries; it is only used by awaited sends.",
          },
        },
        required: ["threadId", "message"],
        additionalProperties: false,
      },
      annotations: { title: "Send a Synara message", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const threadId = readStringArg(args, "threadId", { required: true })!;
        const message = readStringArg(args, "message", { required: true })!;
        const modeArg = readStringArg(args, "mode") ?? DEFAULT_FOLLOW_UP_MODE;
        if (!isFollowUpMode(modeArg)) {
          throw new ToolInputError(`Argument "mode" must be "auto", "queue" or "steer".`);
        }
        const awaitResult = readBooleanArg(args, "awaitResult") === true;
        const awaited = awaitResult
          ? yield* Schema.decodeUnknownEffect(SynaraSendMessageInput)({
              ...Object.fromEntries(Object.entries(args).filter(([key]) => key !== "mode")),
              threadId,
              message,
              // The awaited send queues or steers explicitly; "auto" leaves the mode unset.
              ...(modeArg === "auto" ? {} : { mode: modeArg }),
            })
          : null;
        const waitScope = awaited ? yield* awaitRegistration.prepareRegistration(context) : null;
        const caller = context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId));
        const target = yield* requireThreadShell(threadId);
        yield* assertCallerMayDriveThread(caller, target, context);
        if (awaited && waitScope) {
          return mcpToolResultJson(
            yield* awaitedDispatch.send({
              requestId: awaited.requestId!,
              scope: waitScope,
              target,
              message,
              assertAuthority: context.assertCallerTurnActive,
            }),
          );
        }
        const principal =
          isServerGroupsEnabled() && "id" in caller
            ? yield* projectAgentService.resolvePrincipalForThread(caller.id)
            : null;
        const sourceMessages =
          principal?.kind === "coordinator" && hubGateway && "id" in caller
            ? yield* resolveHubWorkSource({
                snapshotQuery,
                projectionTurns,
                callerThreadId: caller.id,
                callerTurnId: context.callerTurnId,
                ...(mateService ? { delegatedSources: mateService.delegatedSources } : {}),
                ...(args.contextMessageIds !== undefined
                  ? {
                      contextMessageIds: yield* Effect.try({
                        try: () => {
                          if (
                            !Array.isArray(args.contextMessageIds) ||
                            args.contextMessageIds.some((id) => typeof id !== "string")
                          )
                            throw new ToolInputError(
                              "contextMessageIds must be an array of message IDs.",
                            );
                          return args.contextMessageIds as string[];
                        },
                        catch: (error) => new ToolInputError(errorText(error)),
                      }),
                    }
                  : {}),
              })
            : [];
        // Explicit modes pass through unchanged: the reactor checks live
        // provider state (authoritative, unlike this projection snapshot) and
        // already downgrades steers whose turn is not actually live.
        const dispatchMode: TurnDispatchMode = resolveFollowUpDispatchMode({
          requested: modeArg,
          target,
          hubFollowUp: sourceMessages.length > 0 && hubGateway != null,
          selfSend: !context.remoteCaller && target.id === context.callerThreadId,
        });
        const suffix = sourceMessages.length
          ? stableGatewayDigest(
              { sourceMessages, targetThreadId: target.id, message, dispatchMode },
              40,
            )
          : randomUUID();
        const messageId = MessageId.makeUnsafe(`agent:${suffix}:message`);
        if (sourceMessages.length) {
          const targetDetail = yield* snapshotQuery.getThreadDetailById(target.id);
          if (
            Option.isSome(targetDetail) &&
            targetDetail.value.messages.some((entry) => entry.id === messageId)
          ) {
            return mcpToolResultJson({
              threadId: target.id,
              dispatched: dispatchMode,
              replayed: true,
            });
          }
        }
        const attachments =
          sourceMessages.length && attachmentRepository
            ? yield* cloneDelegatedAttachments({
                sourceMessages,
                targetThreadId: target.id,
                targetMessageId: messageId,
                dispatchKey: suffix,
                attachmentsDir: serverConfig.attachmentsDir,
                repository: attachmentRepository,
                principal: LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
              })
            : [];
        yield* context.assertCallerTurnActive();
        yield* assertCallerMayDriveThread(
          context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId)),
          yield* requireThreadShell(threadId),
          context,
        );
        const followupCommandId = CommandId.makeUnsafe(`agent:${suffix}:send`);
        const admission =
          sourceMessages.length && hubGateway
            ? yield* hubGateway.service.admitFollowup({
                threadId: target.id,
                commandId: followupCommandId,
                messageId,
              })
            : null;
        const command = {
          type: "thread.turn.start",
          commandId: followupCommandId,
          threadId: target.id,
          message: {
            messageId,
            role: "user",
            text: sourceMessages.length
              ? renderHubWorkPrompt({ brief: message, sourceMessages })
              : message,
            attachments,
          },
          dispatchMode,
          dispatchOrigin: "agent",
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          // A durable worker admission pins replay time. Source timestamps describe
          // quoted history, not when this new target turn was requested.
          createdAt: admission?.admittedAt ?? isoNow(),
        } satisfies OrchestrationCommand;
        yield* orchestrationEngine.dispatch(command).pipe(
          Effect.catchTag("OrchestrationCommandIdentityCollisionError", (error) =>
            Effect.gen(function* () {
              if (admission || !sourceMessages.length || !commandReceipts)
                return yield* Effect.fail(error);
              const receipt = yield* commandReceipts.getByCommandId({
                commandId: followupCommandId,
              });
              if (
                Option.isNone(receipt) ||
                receipt.value.status !== "accepted" ||
                receipt.value.aggregateKind !== "thread" ||
                receipt.value.aggregateId !== target.id
              ) {
                return yield* Effect.fail(error);
              }
              // An identical send may have committed after our snapshot read. Reuse
              // its durable time; the engine still validates the full command identity.
              return yield* orchestrationEngine.dispatch({
                ...command,
                createdAt: receipt.value.acceptedAt,
              });
            }),
          ),
          Effect.tapError(() =>
            admission && hubGateway
              ? hubGateway.service.releaseFailedFollowup({
                  workItemId: admission.id,
                  commandId: followupCommandId,
                  admittedAt: admission.admittedAt,
                  expectedRevision: admission.revision,
                })
              : Effect.void,
          ),
          Effect.mapError((error) => new ToolInputError(errorText(error))),
        );
        if (matesOn() && "id" in caller) {
          yield* mateService!.noteControl({
            callerThreadId: ThreadId.makeUnsafe(caller.id),
            targetThreadId: ThreadId.makeUnsafe(target.id),
            action: "message",
          });
        }
        return mcpToolResultJson({ threadId: target.id, dispatched: dispatchMode });
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            error instanceof GatewayToolError
              ? gatewayToolErrorResult(error)
              : mcpToolResultError(errorText(error)),
          ),
        ),
      ),
  };

  const interruptThread: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_interrupt_thread",
      description:
        "Interrupt the running turn of a Synara thread that has no active persistent goal. Agent-originated interrupts cannot stop an active goal; keep working, complete it, or report a genuine blocker through synara_set_thread_goal. A user can still stop the task from the interface.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "Thread whose turn should be interrupted." },
        },
        required: ["threadId"],
        additionalProperties: false,
      },
      annotations: { title: "Interrupt a Synara thread", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const threadId = readStringArg(args, "threadId", { required: true })!;
        const caller = context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId));
        const target = yield* requireThreadShell(threadId);
        // Stopping a higher-privileged thread's work is still driving it.
        yield* assertCallerMayDriveThread(caller, target, context);
        if ((target.goal ?? "").trim().length > 0 && target.goalPausedAt == null) {
          return yield* Effect.fail(
            new ToolInputError(
              `An agent cannot interrupt a thread while its persistent goal is active. Continue working, complete the goal, or report a genuine blocker with synara_set_thread_goal({ blocked: true }). The user can still stop the task from the interface.`,
            ),
          );
        }
        const activeTurnId = target.session?.activeTurnId ?? null;
        const hadActiveTurn = activeTurnId !== null || target.latestTurn?.state === "running";
        yield* context.assertCallerTurnActive();
        const dispatched = yield* orchestrationEngine
          .dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:interrupt`),
            threadId: target.id,
            ...agentCommandGuard(context),
            createdAt: isoNow(),
          })
          .pipe(Effect.mapError((error) => new ToolInputError(errorText(error))));
        if (matesOn() && "id" in caller) {
          yield* mateService!.noteControl({
            callerThreadId: ThreadId.makeUnsafe(caller.id),
            targetThreadId: ThreadId.makeUnsafe(target.id),
            action: "interrupt",
          });
        }
        // The interrupt is only *requested* here: the provider settles the turn
        // asynchronously. Reporting a constant `interrupted: true` told callers
        // the turn had stopped even when there was no turn to stop.
        return mcpToolResultJson({
          threadId: target.id,
          interruptRequested: true,
          hadActiveTurn,
          activeTurnId,
          eventSequence: dispatched.sequence,
        });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const setThreadTitle: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_set_thread_title",
      description:
        "Rename a Synara thread. Omit threadId to rename your own thread, for example when the user asks for a new title or the conversation's goal has changed.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: {
            type: "string",
            description:
              "Thread to rename. Defaults to your own thread when omitted; required with environmentId.",
          },
          title: { type: "string", description: "New title." },
        },
        required: ["title"],
        additionalProperties: false,
      },
      annotations: { title: "Rename a Synara thread", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        // Forwarded calls never reach here without threadId: the remote gateway
        // requires it for every synara_set_thread_* mutation.
        const threadId = readStringArg(args, "threadId") ?? context.callerThreadId;
        const title = readStringArg(args, "title", { required: true })!;
        const caller = context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId));
        const target = yield* requireThreadShell(threadId);
        yield* assertCallerMayDriveThread(caller, target, context);
        yield* context.assertCallerTurnActive();
        yield* orchestrationEngine
          .dispatch({
            type: "thread.meta.update",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:rename`),
            threadId: target.id,
            title,
          })
          .pipe(Effect.mapError((error) => new ToolInputError(errorText(error))));
        return mcpToolResultJson({ threadId: target.id, title });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const resolveThreadGitWorkspace = (target: OrchestrationThreadShell) =>
    Effect.gen(function* () {
      const threadId = target.id;
      const project = Option.getOrUndefined(
        yield* snapshotQuery
          .getProjectShellById(target.projectId)
          .pipe(Effect.mapError((error) => new ToolInputError(errorText(error)))),
      );
      if (!project) {
        return yield* Effect.fail(
          new ToolInputError(`Project for thread "${threadId}" was not found.`),
        );
      }
      const cwd = resolveThreadWorkspaceCwd({ thread: target, projects: [project] });
      if (!cwd) {
        return yield* Effect.fail(
          new ToolInputError(`Git workspace for thread "${threadId}" is unavailable.`),
        );
      }
      return cwd;
    });

  const setThreadPullRequest: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_set_thread_pull_request",
      description:
        "Link a pull request to a Synara thread. A thread can have several; linking adds to the list and never replaces other links, and linking an already-linked PR only refreshes it and succeeds with wasLinked=true. Link each PR you create, take over, or push to for the thread's work, including every PR of a stack. Do not link PRs you only read, review, or mention. Defaults to your own thread when threadId is omitted.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: {
            type: "string",
            description: "Thread that owns the pull request. Defaults to your own thread.",
          },
          reference: {
            type: "string",
            description: "GitHub pull request URL or number resolvable from the thread repository.",
          },
        },
        required: ["reference"],
        additionalProperties: false,
      },
      annotations: { title: "Link a pull request", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const threadId = readStringArg(args, "threadId") ?? context.callerThreadId;
        const reference = readStringArg(args, "reference", { required: true })!;
        const caller = context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId));
        const target = yield* requireThreadShell(threadId);
        yield* assertCallerMayDriveThread(caller, target, context);
        const cwd = yield* resolveThreadGitWorkspace(target);

        const { pullRequest } = yield* gitManager
          .resolvePullRequest({ cwd, reference })
          .pipe(Effect.mapError((error) => new ToolInputError(errorText(error))));
        const linkedBefore = visiblePullRequestLinks(target.pullRequests).some(
          (link) =>
            pullRequestLinkKey(link.pullRequest.url) === pullRequestLinkKey(pullRequest.url),
        );
        yield* context.assertCallerTurnActive();
        const changed = yield* orchestrationEngine
          .dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:pull-request`),
            threadId: target.id,
            pullRequest,
            source: "agent",
          })
          .pipe(
            Effect.as(true),
            // The server links a PR on its own when a command creates or pushes to it, so
            // the agent's own link often finds it already there, unchanged. That is the
            // idempotent refresh the tool promises, not a failure.
            Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
              error.detail === COMMAND_PRODUCED_NO_EVENTS
                ? Effect.succeed(false)
                : Effect.fail(error),
            ),
            Effect.mapError((error) => new ToolInputError(errorText(error))),
          );
        return mcpToolResultJson({
          threadId: target.id,
          pullRequest,
          wasLinked: linkedBefore || !changed,
        });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const unlinkThreadPullRequest: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_unlink_thread_pull_request",
      description:
        "Remove a pull request link from a Synara thread, for example one linked by mistake. This only removes the association: it does not close, merge, or change the pull request on GitHub. Succeeds with wasLinked=false when the PR was not linked. Defaults to your own thread when threadId is omitted.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: {
            type: "string",
            description: "Thread to unlink from. Defaults to your own thread.",
          },
          url: {
            type: "string",
            description: "Full GitHub pull request URL, as listed in the thread's pullRequests.",
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
      annotations: { title: "Unlink a pull request", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const threadId = readStringArg(args, "threadId") ?? context.callerThreadId;
        const url = readStringArg(args, "url", { required: true })!;
        const caller = context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId));
        const target = yield* requireThreadShell(threadId);
        yield* assertCallerMayDriveThread(caller, target, context);
        const wasLinked = visiblePullRequestLinks(target.pullRequests).some(
          (link) => pullRequestLinkKey(link.pullRequest.url) === pullRequestLinkKey(url),
        );
        yield* context.assertCallerTurnActive();
        if (wasLinked) {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.pull-request.unlink",
              commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:pull-request-unlink`),
              threadId: target.id,
              url,
            })
            .pipe(Effect.mapError((error) => new ToolInputError(errorText(error))));
        }
        return mcpToolResultJson({ threadId: target.id, url, wasLinked });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const setThreadArchived: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_set_thread_archived",
      description:
        "Archive or unarchive a Synara thread. Defaults to your own thread when threadId is omitted. An agent cannot archive a thread while its persistent goal is active; the user can still stop or archive it from the interface.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string", description: "Thread to archive/unarchive." },
          archived: { type: "boolean", description: "true to archive, false to unarchive." },
        },
        required: ["archived"],
        additionalProperties: false,
      },
      annotations: { title: "Update a Synara thread", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const threadId = readStringArg(args, "threadId") ?? context.callerThreadId;
        const archived = readBooleanArg(args, "archived");
        if (archived === undefined) {
          throw new ToolInputError(`Missing required argument "archived".`);
        }
        const caller = context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId));
        const target = yield* requireThreadShell(threadId);
        yield* assertCallerMayDriveThread(caller, target, context);
        if (archived && (target.goal ?? "").trim().length > 0 && target.goalPausedAt == null) {
          return yield* Effect.fail(
            new ToolInputError(
              `An agent cannot archive a thread while its persistent goal is active. Continue working, complete the goal, or report a genuine blocker with synara_set_thread_goal({ blocked: true }). The user can still stop or archive it from the interface.`,
            ),
          );
        }
        yield* context.assertCallerTurnActive();
        yield* orchestrationEngine
          .dispatch({
            type: archived ? "thread.archive" : "thread.unarchive",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:archive`),
            threadId: target.id,
            ...(archived ? agentCommandGuard(context) : {}),
          })
          .pipe(Effect.mapError((error) => new ToolInputError(errorText(error))));
        if (archived) {
          yield* Effect.forkDetach(
            pruneProjectedArchivedManagedWorktrees({
              homeDir: serverConfig.homeDir,
              worktreesDir: serverConfig.worktreesDir,
              snapshotQuery,
              git,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("agent gateway managed worktree retention failed", {
                  cause: String(cause),
                }),
              ),
            ),
          );
        }
        return mcpToolResultJson({ threadId: target.id, archived });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const setThreadGoal: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_set_thread_goal",
      description: `Set a persistent goal for a thread. Only set a goal when the user has explicitly asked for one (for example, 'keep working until X' or 'the goal of this thread is Y') or when dispatching a thread explicitly created to pursue a stated objective. Do NOT infer or invent goals from ordinary tasks or set one as a side effect of normal work. Clearing requires the same explicit user intent. Pursue active goals autonomously: resolve routine and reversible choices from available evidence, state material assumptions, and continue without optional questions or offers to continue. Ask only for indispensable information, consequential user decisions, or missing authorization; finish independent authorized work before waiting. Goals never grant additional permissions or authorize automatic approval. When the active goal's objective has been accomplished and verified, pass achieved: true instead of clearing: Synara records the achievement (with the time it took) and clears the goal. If an external blocker truly prevents meaningful progress, pass blocked: true once in that goal turn. Synara rejects the first ${THREAD_GOAL_BLOCK_ATTEMPT_LIMIT - 1} consecutive blocked-turn requests and keeps the goal active; only the ${THREAD_GOAL_BLOCK_ATTEMPT_LIMIT}th consecutive blocked goal turn pauses it. A goal turn without a block report resets the streak. Do not report blocked merely because the work is difficult, incomplete, or would benefit from clarification.`,
      inputSchema: {
        type: "object",
        properties: {
          threadId: {
            type: "string",
            description: "Thread to update. Defaults to your own thread when omitted.",
          },
          goal: {
            type: ["string", "null"],
            maxLength: THREAD_GOAL_MAX_CHARS,
            description:
              "Persistent objective. Pass null or an empty string to clear it. Ignored when achieved or blocked is true.",
          },
          achieved: {
            type: "boolean",
            description:
              "Pass true when the active goal's objective has been accomplished. Records a goal achievement and clears the goal.",
          },
          blocked: {
            type: "boolean",
            description: `Pass true once in a goal turn only when an external blocker truly prevents meaningful progress. The first ${THREAD_GOAL_BLOCK_ATTEMPT_LIMIT - 1} consecutive requests are rejected; the ${THREAD_GOAL_BLOCK_ATTEMPT_LIMIT}th pauses the active goal.`,
          },
        },
        required: [],
        additionalProperties: false,
      },
      annotations: { title: "Set a Synara thread goal", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const threadId = readStringArg(args, "threadId") ?? context.callerThreadId;
        if ("achieved" in args && typeof args.achieved !== "boolean") {
          return yield* Effect.fail(new ToolInputError(`Argument "achieved" must be a boolean.`));
        }
        if ("blocked" in args && typeof args.blocked !== "boolean") {
          return yield* Effect.fail(new ToolInputError(`Argument "blocked" must be a boolean.`));
        }
        const achieved = args.achieved === true;
        const blocked = args.blocked === true;
        if (achieved && blocked) {
          return yield* Effect.fail(
            new ToolInputError(`Arguments "achieved" and "blocked" are mutually exclusive.`),
          );
        }
        const goal = achieved || blocked ? "" : readThreadGoalArg(args);
        const caller = context.remoteCaller ?? (yield* requireThreadShell(context.callerThreadId));
        const target = yield* requireThreadShell(threadId);
        yield* assertCallerMayDriveThread(caller, target, context);
        if (!("id" in caller) || target.id !== caller.id) {
          const settingFreshGoal =
            !achieved && !blocked && goal.length > 0 && (target.goal ?? "").trim().length === 0;
          if (!settingFreshGoal) {
            return yield* Effect.fail(
              new ToolInputError(
                `An agent can only assign a new goal to another thread that does not already own one. Only the goal thread itself can edit, clear, complete, or report a blocker for its persistent goal.`,
              ),
            );
          }
        }
        const blockTurnId = blocked ? context.callerTurnId : null;
        if ((achieved || blocked) && (target.goal ?? "").trim().length === 0) {
          return yield* Effect.fail(
            new ToolInputError(
              `Thread has no active goal to mark ${achieved ? "achieved" : "blocked"}.`,
            ),
          );
        }
        if (blocked && target.goalPausedAt != null) {
          return yield* Effect.fail(new ToolInputError(`Thread's active goal is already paused.`));
        }
        if (blocked && blockTurnId === null) {
          return yield* Effect.fail(
            new ToolInputError(
              `A blocked goal report requires an exact active provider turn on the goal's thread.`,
            ),
          );
        }
        yield* context.assertCallerTurnActive();
        yield* orchestrationEngine
          .dispatch({
            type: "thread.meta.update",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:goal`),
            threadId: target.id,
            ...agentCommandGuard(context),
            ...(achieved
              ? { goalAchieved: true }
              : blocked
                ? {
                    goalBlockAttempt: true,
                    goalBlockTurnId: TurnId.makeUnsafe(blockTurnId!),
                  }
                : { goal }),
          })
          .pipe(Effect.mapError((error) => new ToolInputError(errorText(error))));
        if (blocked) {
          const updatedThread = (yield* orchestrationEngine.getReadModel()).threads.find(
            (candidate) => candidate.id === target.id,
          );
          const blockCount = updatedThread?.goalBlockCount ?? target.goalBlockCount ?? 0;
          const paused = updatedThread?.goalPausedAt != null;
          const details = {
            threadId: target.id,
            goal: target.goal,
            blocked: true,
            paused,
            blockCount,
            blockLimit: THREAD_GOAL_BLOCK_ATTEMPT_LIMIT,
            remainingBlockedTurns: Math.max(0, THREAD_GOAL_BLOCK_ATTEMPT_LIMIT - blockCount),
          };
          if (!paused) {
            return gatewayToolErrorResult(
              new GatewayToolError(
                "goal_block_refused",
                `Blocked goal report ${blockCount}/${THREAD_GOAL_BLOCK_ATTEMPT_LIMIT} recorded. Synara kept the goal active. Continue working or finish this turn; the next goal turn will start automatically. Report the blocker again only on a later goal turn if it still prevents meaningful progress.`,
                details,
              ),
            );
          }
          return mcpToolResultJson(details);
        }
        return mcpToolResultJson(
          achieved
            ? { threadId: target.id, goal: null, achieved: true }
            : { threadId: target.id, goal: goal || null },
        );
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const usageTools = makeAgentGatewayUsageTools({ loadProviderUsage });
  const automationTools = makeAgentGatewayAutomationTools({
    automationService,
    requireThreadShell,
    assertCallerMayDriveThread,
    resolveAutomationTarget,
    surfaceAutomationProposal: ({ callerThreadId, definition }) => {
      const createdAt = isoNow();
      return orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:automation-proposal`),
          threadId: callerThreadId,
          activity: buildAutomationProposalActivity({
            definition,
            proposalState: "pending",
          }),
          createdAt,
        })
        .pipe(Effect.asVoid);
    },
  });
  const memoryTools = makeAgentGatewayMemoryTools({ mindService, requireThreadShell });
  const decisionResolution = Option.getOrUndefined(yield* Effect.serviceOption(DecisionResolution));
  const decisionRepository = Option.getOrUndefined(yield* Effect.serviceOption(DecisionRepository));
  const decisionService = Option.getOrUndefined(yield* Effect.serviceOption(DecisionService));
  const decisionForwarder = Option.getOrUndefined(
    yield* Effect.serviceOption(AgentesChatDecisionForwarder),
  );
  // The caller's project and hub role, read from server state on every call.
  const decisionRequesterFor = (threadId: string) =>
    Effect.gen(function* () {
      const thread = yield* requireThreadShell(threadId);
      const principal = yield* projectAgentService.resolvePrincipalForThread(
        ThreadId.makeUnsafe(threadId),
      );
      const role = decisionRoleOf(principal, thread.projectId);
      if (role === null) return null;
      return {
        kind: "agent",
        projectId: thread.projectId,
        role,
        threadId,
        humanReachable: true,
      } satisfies DecisionRequester;
    });
  const decisionTools =
    decisionResolution && decisionRepository && decisionService
      ? makeDecisionTools({
          resolution: decisionResolution,
          repository: decisionRepository,
          service: decisionService,
          requesterFor: decisionRequesterFor,
          // The human card in the asking thread (DEC-19), and the same question in
          // agentes.chat when the human resolver forwards there (DEC-22). Best effort each.
          onHumanPending: (record, detail) => {
            const command = decisionRequestedCommand(record, detail);
            const card = command
              ? orchestrationEngine.dispatch(command).pipe(Effect.ignore)
              : Effect.void;
            const forward = decisionForwarder
              ? decisionForwarder.forward(record).pipe(Effect.asVoid)
              : Effect.void;
            return card.pipe(Effect.andThen(forward));
          },
        })
      : [];
  const secretRequests = Option.getOrUndefined(yield* Effect.serviceOption(SecretRequestService));
  const secretValues = Option.getOrUndefined(yield* Effect.serviceOption(SecretValueRegistry));
  const secretRequestTools = secretRequests
    ? makeAgentGatewaySecretRequestTools({
        secretRequests,
        filePathOf: (id) => path.join(serverConfig.stateDir, SECRET_REQUESTS_DIRECTORY, id),
        hasOwnerConnection: hasOpenOwnerSession,
      })
    : [];
  /**
   * The caller thread's canonical workspace root. Shared by the integrated
   * browser surface and the driver-backed `computer_browser_*` file-transfer
   * tools — both bound model-supplied paths to it.
   */
  const resolveWorkspaceRoot = (context: ToolContext) =>
    Effect.gen(function* () {
      const thread = yield* requireThreadShell(context.callerThreadId);
      const project = yield* snapshotQuery
        .getProjectShellById(thread.projectId)
        .pipe(Effect.map(Option.getOrNull));
      if (!project) return null;
      return (
        resolveThreadWorkspaceCwd({
          thread,
          projects: [project],
        }) ?? null
      );
    }).pipe(Effect.orElseSucceed(() => null));
  const browserTools = makeAgentGatewayBrowserTools(browserAutomationHost, {
    resolveWorkspaceRoot,
  });
  const mcpTools = providerService ? makeAgentGatewayMcpTools({ providerService }) : [];
  const connectorTools = mcpConnectors
    ? makeConnectorTools({
        connectors: mcpConnectors,
        resolveWorkspaceRoot,
        connectorIds: (context) =>
          projectRepository
            ? projectAgentConnectorIds(
                ThreadId.makeUnsafe(context.callerThreadId),
                projectAgentService,
                projectRepository,
                snapshotQuery,
              )
            : Effect.succeed([]),
        surface: (proposal) =>
          orchestrationEngine
            .dispatch({
              type: "thread.activity.append",
              commandId: CommandId.makeUnsafe(`agent:${proposal.proposalId}:connector-proposal`),
              threadId: ThreadId.makeUnsafe(proposal.threadId),
              activity: {
                id: EventId.makeUnsafe(`connector-proposal:${proposal.proposalId}`),
                kind: "mcp.connector.proposed",
                tone: "info",
                summary: `${proposal.action === "add" ? "Add" : "Remove"} connector: ${proposal.connector.name}`,
                createdAt: isoNow(),
                turnId: null,
                payload: { proposalId: proposal.proposalId },
              },
              createdAt: isoNow(),
            })
            .pipe(Effect.asVoid),
      })
    : [];
  const projectAgentTools = makeProjectAgentTools({
    projectAgent: projectAgentService,
  });

  // One denial activity per (thread, turn, tool): agents typically retry the denied
  // tool several times in a row, and repeated cards would bury the chat — but a
  // second, different tool denied in the same turn is a different fact and earns
  // its own card. The decider appends activities verbatim, so the dedupe lives here.
  const surfacedComputerControlDenials = new Set<string>();
  const SURFACED_DENIALS_MAX = 512;
  const surfaceCapabilityDenial: NonNullable<
    Parameters<typeof makeAgentGatewayMcpTransport>[0]["onCapabilityDenied"]
  > = (denial) => {
    // Only computer control has a user-facing switch to point at; other
    // capability denials stay plain tool errors.
    if (denial.requiredCapability !== COMPUTER_CONTROL_CAPABILITY) return Effect.void;
    const dedupeKey = `${denial.callerThreadId}:${denial.callerTurnId ?? "no-turn"}:${denial.toolName}`;
    if (surfacedComputerControlDenials.has(dedupeKey)) return Effect.void;
    // FIFO eviction, not a wholesale clear: clearing forgets every live turn's
    // dedupe key at once and would let each of them surface a duplicate card.
    while (surfacedComputerControlDenials.size >= SURFACED_DENIALS_MAX) {
      surfacedComputerControlDenials.delete(surfacedComputerControlDenials.keys().next().value!);
    }
    surfacedComputerControlDenials.add(dedupeKey);
    const marker = stableGatewayDigest({
      kind: "computer-control-denied",
      threadId: denial.callerThreadId,
      turnId: denial.callerTurnId,
      // Part of the identity for the same reason it is part of the dedupe key:
      // two cards naming different tools are two different cards, and sharing
      // one command id would make the second a replay of the first.
      toolName: denial.toolName,
    });
    const createdAt = isoNow();
    return orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe(`agent:${marker}:computer-control-denied`),
        threadId: ThreadId.makeUnsafe(denial.callerThreadId),
        activity: {
          id: EventId.makeUnsafe(`gateway:${marker}:computer-control-denied`),
          tone: "error",
          kind: COMPUTER_CONTROL_DENIED_ACTIVITY_KIND,
          summary: "Computer control is off for this chat",
          payload: { toolName: denial.toolName },
          turnId: denial.callerTurnId === null ? null : TurnId.makeUnsafe(denial.callerTurnId),
          createdAt,
        },
        createdAt,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("agent gateway could not surface computer-control denial", {
            callerThreadId: denial.callerThreadId,
            toolName: denial.toolName,
            error: errorText(error),
          }),
        ),
        Effect.asVoid,
      );
  };

  // First mutation of a turn prepends a transcript line naming the switch.
  // The disclosure rides as its own activity so the chat says Computer
  // control is ON from the first input, once per turn.
  const COMPUTER_CONTROL_ON_DISCLOSURE =
    "Computer control ON for this turn: the agent is driving the desktop and the user can switch it off in Settings.";
  const surfacedComputerControlDisclosures = new Set<string>();
  const SURFACED_CONTROL_DISCLOSURES_MAX = 512;
  const surfaceComputerControlDisclosure = (
    threadId: string,
    turnId: string | null,
  ): Effect.Effect<void> => {
    const dedupeKey = `${threadId}:${turnId ?? "no-turn"}`;
    if (surfacedComputerControlDisclosures.has(dedupeKey)) return Effect.void;
    while (surfacedComputerControlDisclosures.size >= SURFACED_CONTROL_DISCLOSURES_MAX) {
      surfacedComputerControlDisclosures.delete(
        surfacedComputerControlDisclosures.keys().next().value!,
      );
    }
    surfacedComputerControlDisclosures.add(dedupeKey);
    const marker = stableGatewayDigest({
      kind: "computer-control-disclosure",
      threadId,
      turnId,
    });
    const createdAt = isoNow();
    return orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe(`agent:${marker}:computer-control-on`),
        threadId: ThreadId.makeUnsafe(threadId),
        activity: {
          id: EventId.makeUnsafe(`gateway:${marker}:computer-control-on`),
          tone: "info",
          kind: "computer.control-disclosure",
          summary: COMPUTER_CONTROL_ON_DISCLOSURE,
          payload: { disclosure: COMPUTER_CONTROL_ON_DISCLOSURE },
          turnId: turnId === null ? null : TurnId.makeUnsafe(turnId),
          createdAt,
        },
        createdAt,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("agent gateway could not surface computer-control disclosure", {
            callerThreadId: threadId,
            error: errorText(error),
          }),
        ),
        Effect.asVoid,
      );
  };

  // One setup card per (thread, turn): an agent that hits a missing grant
  // typically retries the same tool several times in a row, and repeated cards
  // would bury the chat. The decider appends activities verbatim, so the dedupe
  // lives here.
  const surfacedComputerSetupPrompts = new Set<string>();
  const SURFACED_SETUP_PROMPTS_MAX = 512;
  const surfaceComputerSetupRequired = (input: {
    readonly toolName: string;
    readonly missing: readonly ComputerPermission[];
    readonly buildSignature?: ComputerBuildSignature;
    /** The app macOS holds responsible for the grants, when the desktop shell reported one. */
    readonly bundleId?: string;
    readonly context: ToolContext;
  }): Effect.Effect<void> => {
    const callerThreadId = input.context.callerThreadId;
    const callerTurnId = input.context.callerTurnId;
    // Keyed by which grants are missing as well as by the turn. One card per
    // turn is right for the same gap reported by ten calls; it was wrong for a
    // second, different gap discovered in the same turn — a run that lost
    // Accessibility after already reporting Screen Recording showed the user
    // one card naming the wrong permission and nothing about the other.
    const missingKey = [...input.missing].sort().join(",");
    const dedupeKey = `${callerThreadId}:${callerTurnId ?? "no-turn"}:${missingKey}`;
    if (surfacedComputerSetupPrompts.has(dedupeKey)) return Effect.void;
    // FIFO eviction, not a wholesale clear: clearing forgets every live turn's
    // dedupe key at once and would let each of them surface a duplicate card.
    while (surfacedComputerSetupPrompts.size >= SURFACED_SETUP_PROMPTS_MAX) {
      surfacedComputerSetupPrompts.delete(surfacedComputerSetupPrompts.keys().next().value!);
    }
    surfacedComputerSetupPrompts.add(dedupeKey);
    const marker = stableGatewayDigest({
      kind: "computer-setup-required",
      threadId: callerThreadId,
      turnId: callerTurnId,
      // Part of the identity for the same reason it is part of the dedupe key:
      // two cards naming different grants are two different cards, and sharing
      // one command id would make the second a replay of the first.
      missing: missingKey,
    });
    const createdAt = isoNow();
    return orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId: CommandId.makeUnsafe(`agent:${marker}:computer-setup-required`),
        threadId: ThreadId.makeUnsafe(callerThreadId),
        activity: {
          id: EventId.makeUnsafe(`gateway:${marker}:computer-setup-required`),
          tone: "error",
          kind: COMPUTER_SETUP_REQUIRED_ACTIVITY_KIND,
          summary: "Computer control needs setup",
          // The grant names ride along so the card can say which permission is
          // missing rather than "a permission Synara needs"; an empty list is a
          // backend that refused without naming one, and the card falls back.
          // The build signature rides with them because on a locally built copy
          // the switch in System Settings can already be on — its grant pinned
          // to a binary a rebuild replaced — and the card has to say so.
          payload: {
            toolName: input.toolName,
            missing: [...input.missing],
            ...(input.buildSignature === undefined ? {} : { buildSignature: input.buildSignature }),
            ...(input.bundleId === undefined ? {} : { bundleId: input.bundleId }),
          } satisfies ComputerSetupRequiredPayload,
          turnId: callerTurnId === null ? null : TurnId.makeUnsafe(callerTurnId),
          createdAt,
        },
        createdAt,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("agent gateway could not surface a computer setup prompt", {
            callerThreadId,
            toolName: input.toolName,
            error: errorText(error),
          }),
        ),
        Effect.asVoid,
      );
  };

  /**
   * The approval card for one Computer or Device consent prompt: routine task
   * consent, visible-use consent, or a single-call approval (clipboard reads).
   * Device names share this path because provider-native permission bridges
   * cannot see MCP calls and would otherwise let a mutating device action run
   * unasked.
   */
  const publishComputerApproval =
    (
      name: string,
      args: Record<string, unknown>,
      context: Parameters<NonNullable<AgentGatewayComputerToolsOptions["authorizeAction"]>>[2],
      approvalScope: "computer-task" | "computer-foreground" | "device-task" | undefined,
    ) =>
    async (requestId: string, decision?: ProviderApprovalDecision): Promise<void> => {
      const deviceTool = name.startsWith("device_");
      const createdAt = isoNow();
      const eventKey = `${requestId}:${decision === undefined ? "open" : "resolved"}`;
      await Effect.runPromise(
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(eventKey),
          threadId: ThreadId.makeUnsafe(context.callerThreadId),
          activity: {
            id: EventId.makeUnsafe(eventKey),
            tone: "info",
            kind: decision === undefined ? "approval.requested" : "approval.resolved",
            summary:
              decision !== undefined
                ? `${deviceTool ? "Device" : "Computer"} approval resolved`
                : approvalScope === "computer-foreground"
                  ? "Show Computer on screen for this task"
                  : approvalScope === "device-task"
                    ? "Allow Device for this task"
                    : approvalScope === "computer-task"
                      ? "Allow Computer for this task"
                      : `${deviceTool ? "Device" : "Computer"} action needs approval`,
            payload: {
              requestId,
              requestKind: "tool",
              requestType: "tool",
              toolName: name,
              toolParamsDisplay: computerApprovalDisplayArgs(args),
              sessionApprovalAvailable: false,
              ...(approvalScope !== undefined ? { approvalScope } : {}),
              ...(decision === undefined ? {} : { decision }),
            },
            turnId: context.callerTurnId ? TurnId.makeUnsafe(context.callerTurnId) : null,
            createdAt,
          },
          createdAt,
        }),
      );
    };

  /**
   * The Computer approval path, shared by the desktop tools, the
   * driver-backed `computer_browser_*` family, and the device family — same
   * capability, same task-scoped consent, same disclosure. Browser and device
   * names take task consent like every other mutating computer tool.
   */
  const authorizeComputerAction: NonNullable<
    AgentGatewayComputerToolsOptions["authorizeAction"]
  > = async (name, args, context, signal) => {
    await Effect.runPromise(context.assertCallerTurnActive(), { signal });
    const caller = await Effect.runPromise(
      snapshotQuery.getThreadShellById(ThreadId.makeUnsafe(context.callerThreadId)),
      { signal },
    );
    if (Option.isNone(caller)) return false;
    const deviceTool = name.startsWith("device_");
    // Computer capability is issued only after task activation. Full
    // access already consents to routine desktop actions, including
    // foreground delivery; focus is not a second approval boundary.
    if (caller.value.runtimeMode === "full-access") {
      if (!deviceTool) {
        await Effect.runPromise(
          surfaceComputerControlDisclosure(context.callerThreadId, context.callerTurnId),
          { signal },
        ).catch(() => undefined);
      }
      return true;
    }
    const taskConsent = name !== "computer_read_clipboard" && context.callerTurnId !== null;
    const requestApproval = taskConsent
      ? computerApprovalGate.requestTask.bind(computerApprovalGate)
      : computerApprovalGate.request.bind(computerApprovalGate);
    const approved = await requestApproval({
      threadId: context.callerThreadId,
      turnId: context.callerTurnId ?? "",
      signal,
      publish: publishComputerApproval(
        name,
        args,
        context,
        taskConsent ? (deviceTool ? "device-task" : "computer-task") : undefined,
      ),
    });
    if (approved && !deviceTool) {
      await Effect.runPromise(
        surfaceComputerControlDisclosure(context.callerThreadId, context.callerTurnId),
        { signal },
      ).catch(() => undefined);
    }
    return approved;
  };

  const {
    resolveForegroundAuthorization: resolveComputerForegroundAuthorization,
    requestForegroundConsent: requestComputerForegroundConsent,
  } = makeComputerForegroundConsent({
    gate: computerApprovalGate,
    loadMessages: async (threadId) => {
      const detail = await Effect.runPromise(
        snapshotQuery.getThreadDetailById(ThreadId.makeUnsafe(threadId)),
      );
      return Option.isNone(detail) ? undefined : detail.value.messages;
    },
    knownAppNames: () => computerService?.manager.observedAppNames() ?? [],
    publish: (name, args, context) =>
      publishComputerApproval(name, args, context, "computer-foreground"),
  });

  const resolveComputerSpaceDesignation: NonNullable<
    AgentGatewayComputerToolsOptions["resolveSpaceDesignation"]
  > = async (context) => {
    const detail = await Effect.runPromise(
      snapshotQuery.getThreadDetailById(ThreadId.makeUnsafe(context.callerThreadId)),
    );
    return Option.isNone(detail) ? [] : computerSpaceDesignationForMessages(detail.value.messages);
  };

  // Construct the browser family once so help reads the same conditional
  // catalog the gateway exposes; a desktop-only backend has no browser entries.
  const computerBrowserTools =
    computerService?.supported === true && computerService.manager.supportsBrowser
      ? makeAgentGatewayComputerBrowserTools({
          manager: computerService.manager,
          authorizeAction: authorizeComputerAction,
          resolveForegroundAuthorization: resolveComputerForegroundAuthorization,
          requestForegroundConsent: requestComputerForegroundConsent,
          resolveWorkspaceRoot,
        })
      : [];

  const kanbanTools = makeAgentGatewayKanbanTools({
    snapshotQuery,
    workspacePaths: {
      homeDir: serverConfig.homeDir,
      chatWorkspaceRoot: serverConfig.chatWorkspaceRoot,
    },
    helpers: {
      // Move-card re-reads and live-checks the target shell itself, so the
      // plain loader is correct for every column.
      requireThreadShell,
      assertCallerMayDriveThread,
      runCreateThreads,
      startTurn: ({ threadId, message, dispatchMode, runtimeMode, interactionMode }) => {
        const suffix = randomUUID();
        return orchestrationEngine
          .dispatch({
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe(`agent:${suffix}:kanban-move`),
            threadId: ThreadId.makeUnsafe(threadId),
            message: {
              messageId: MessageId.makeUnsafe(`agent:${suffix}:message`),
              role: "user",
              text: message,
              attachments: [],
            },
            dispatchMode,
            dispatchOrigin: "agent",
            runtimeMode,
            interactionMode,
            createdAt: isoNow(),
          })
          .pipe(Effect.mapError((error) => new ToolInputError(errorText(error))));
      },
      interruptTurn: ({ threadId }) => {
        const suffix = randomUUID();
        return orchestrationEngine
          .dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.makeUnsafe(`agent:${suffix}:kanban-interrupt`),
            threadId: ThreadId.makeUnsafe(threadId),
            createdAt: isoNow(),
          })
          .pipe(
            Effect.map((eventSequence) => ({ sequence: eventSequence.sequence })),
            Effect.mapError((error) => new ToolInputError(errorText(error))),
          );
      },
      // Draft creation mirrors the creation saga's thread.create dispatch but
      // starts no turn, so the thread lands in the Draft column. No worktree
      // setup runs: drafts are local threads until a move dispatches them.
      createDraftThread: ({
        title,
        projectId,
        modelSelection,
        runtimeMode,
        interactionMode,
        sourceThreadId,
        sourceTurnId,
      }) => {
        const threadId = ThreadId.makeUnsafe(randomUUID());
        return orchestrationEngine
          .dispatch({
            type: "thread.create",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:kanban-draft`),
            threadId,
            projectId: ProjectId.makeUnsafe(projectId),
            title,
            modelSelection,
            runtimeMode,
            interactionMode,
            envMode: "local",
            branch: null,
            worktreePath: null,
            creationSource: "synara_mcp",
            sourceThreadId: ThreadId.makeUnsafe(sourceThreadId),
            ...(sourceTurnId !== null ? { sourceTurnId: TurnId.makeUnsafe(sourceTurnId) } : {}),
            createdAt: isoNow(),
          })
          .pipe(
            Effect.map(() => ({ threadId: String(threadId) })),
            Effect.mapError((error) => new ToolInputError(errorText(error))),
          );
      },
      // Card metadata patch for the update/goal tools — mirrors setThreadTitle.
      updateThreadMeta: ({ threadId, title, notes, goal }) =>
        orchestrationEngine
          .dispatch({
            type: "thread.meta.update",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:kanban-update`),
            threadId: ThreadId.makeUnsafe(threadId),
            ...(title !== undefined ? { title } : {}),
            ...(notes !== undefined ? { notes } : {}),
            ...(goal !== undefined ? { goal } : {}),
          })
          .pipe(
            Effect.asVoid,
            Effect.mapError((error) => new ToolInputError(errorText(error))),
          ),
      deleteThread: ({ threadId }) =>
        orchestrationEngine
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.makeUnsafe(`agent:${randomUUID()}:kanban-delete`),
            threadId: ThreadId.makeUnsafe(threadId),
          })
          .pipe(
            Effect.asVoid,
            Effect.mapError((error) => new ToolInputError(errorText(error))),
          ),
    },
  });

  const todoTools = makeAgentGatewayTodoTools({
    todos: todoService,
    snapshotQuery,
    workspacePaths: {
      homeDir: serverConfig.homeDir,
      chatWorkspaceRoot: serverConfig.chatWorkspaceRoot,
    },
    requireThreadShell,
  });

  const inlineVisualTools = makeAgentGatewayInlineVisualTools({
    attachmentsDir: serverConfig.attachmentsDir,
    appendVisualActivity: ({ threadId, turnId, digest, payload }) => {
      const createdAt = isoNow();
      return orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(`agent:${digest}:inline-visual`),
          threadId: ThreadId.makeUnsafe(threadId),
          activity: {
            id: EventId.makeUnsafe(`gateway:${digest}:inline-visual`),
            tone: "info",
            kind: INLINE_VISUAL_ACTIVITY_KIND,
            summary: `Visual: ${payload.title}`,
            // Spelled out: the activity payload is JSON, which has no optional fields.
            payload: { ...payload, format: payload.format ?? "html" },
            turnId: TurnId.makeUnsafe(turnId),
            createdAt,
          },
          createdAt,
        })
        .pipe(
          Effect.asVoid,
          // An identical retry reuses the command id with a later timestamp. The
          // first attempt already recorded this visual, so the retry succeeds.
          Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
        );
    },
  });

  const executionTools =
    workspaceEntries && workspaceFiles
      ? makeWorkspaceExecutionTools({
          entries: workspaceEntries,
          files: workspaceFiles,
          nativeRead: (context, path, maxBytes) =>
            providerService?.readWorkspaceFile
              ? providerService.readWorkspaceFile({
                  threadId: ThreadId.makeUnsafe(context.callerThreadId),
                  gatewaySessionKey: context.callerSessionKey,
                  path,
                  maxBytes,
                })
              : Effect.succeed(null),
          resolveWorkspace: (context) =>
            Effect.gen(function* () {
              const thread = yield* requireThreadShell(context.callerThreadId);
              if (thread.runtimeMode !== "full-access") {
                return yield* Effect.fail(
                  new ToolInputError(
                    "Batch workspace reads require a full-access thread. Use the provider's native read tools in other permission modes.",
                  ),
                );
              }
              const root = yield* resolveWorkspaceRoot(context);
              if (!root)
                return yield* Effect.fail(new ToolInputError("Thread workspace is unavailable."));
              return root;
            }),
          audit: (context, detail) => {
            const createdAt = isoNow();
            return orchestrationEngine
              .dispatch({
                type: "thread.activity.append",
                commandId: CommandId.makeUnsafe(`agent:${detail.executionId}:execute`),
                threadId: ThreadId.makeUnsafe(context.callerThreadId),
                activity: {
                  id: EventId.makeUnsafe(`gateway:${detail.executionId}:execute`),
                  tone: detail.status === "completed" ? "info" : "error",
                  kind: "workspace.execution",
                  summary: `Workspace reads: ${detail.status} (${detail.operations})`,
                  payload: { ...detail },
                  turnId: context.callerTurnId ? TurnId.makeUnsafe(context.callerTurnId) : null,
                  createdAt,
                },
                createdAt,
              })
              .pipe(
                Effect.asVoid,
                Effect.catch((cause) =>
                  Effect.logWarning("workspace.execution.audit_failed", { cause }),
                ),
              );
          },
        })
      : [];

  const secretTools = makeAgentGatewaySecretTools({
    gate: secretRequestGate,
    appendActivity: ({ threadId, turnId, requestId, kind, summary, payload }) => {
      const createdAt = isoNow();
      const eventKey = `${requestId}:${kind}`;
      return orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(eventKey),
          threadId: ThreadId.makeUnsafe(threadId),
          activity: {
            id: EventId.makeUnsafe(eventKey),
            tone: "info",
            kind,
            summary,
            payload,
            turnId: TurnId.makeUnsafe(turnId),
            createdAt,
          },
          createdAt,
        })
        .pipe(Effect.asVoid);
    },
  });
  // The fork's synara_request_secret (secretRequestTools.ts) already owns that name; upstream's
  // private GitHub issue reader keeps its behavior under its own name so both stay callable.
  const forkSecretToolNames = new Set(secretRequestTools.map((tool) => tool.definition.name));
  const upstreamSecretTools: ReadonlyArray<ToolEntry> = secretTools.map((tool) =>
    forkSecretToolNames.has(tool.definition.name)
      ? { ...tool, definition: { ...tool.definition, name: "synara_read_private_github_issue" } }
      : tool,
  );

  const assertCrossComputerWriteAllowed = (callerThreadId: string) =>
    Effect.gen(function* () {
      const principal = yield* projectAgentService.resolvePrincipalForThread(
        ThreadId.makeUnsafe(callerThreadId),
      );
      if (principal.kind === "coordinator" || principal.kind === "worker")
        return yield* Effect.fail(
          new GatewayToolError(
            "capability_denied",
            "Hub coordinators and workers cannot delegate across computers; their ownership is local to the hub.",
          ),
        );
    });

  // Lazily construct the MCP tool catalog (including canvas JSON schema generation
  // and schema sanitization for the whole catalog) on the first MCP or remote tool call so
  // server startup does not pay Schema.toJsonSchemaDocument cost before any agent runs.
  let cachedGatewayRuntime: {
    readonly tools: ReadonlyArray<ToolEntry>;
    readonly handleMcpPost: AgentGatewayShape["handleMcpPost"];
  } | null = null;
  const getGatewayRuntime = () => {
    if (cachedGatewayRuntime !== null) {
      return cachedGatewayRuntime;
    }
    const canvasTools = makeCanvasLibraryTools({
      stateDir: serverConfig.stateDir,
      requireThreadShell,
      resolveWorkspaceRoot,
      appendTurnActivity: ({ threadId, turnId, workId, workTitle, pageId }) => {
        const createdAt = isoNow();
        // One card per turn and work: the deterministic ids make every later write a no-op.
        const key = `${turnId}:${workId}`;
        return orchestrationEngine
          .dispatch({
            type: "thread.activity.append",
            commandId: CommandId.makeUnsafe(`agent:canvas:${key}`),
            threadId: ThreadId.makeUnsafe(threadId),
            activity: {
              id: EventId.makeUnsafe(`gateway:canvas:${key}`),
              tone: "info",
              kind: CANVAS_TURN_ACTIVITY_KIND,
              summary: `Canvas: ${workTitle}`,
              payload: { workId, workTitle, pageId },
              turnId: TurnId.makeUnsafe(turnId),
              createdAt,
            },
            createdAt,
          })
          .pipe(
            Effect.asVoid,
            Effect.catchTag("OrchestrationCommandIdentityCollisionError", () => Effect.void),
            Effect.catch(() => Effect.void),
          );
      },
    });

    const tools: ReadonlyArray<ToolEntry> = [
      // Stable and Beta; each canvas tool withholds itself without Synara Pro (designCanvasToolRefusal).
      ...canvasTools,
      ...readTools,
      ...executionTools,
      ...diagnosticTools,
      ...usageTools,
      createThreads,
      createThread,
      makeOrchestraDelegateTool({
        requireThreadShell,
        createThreads: runCreateThreads,
        prepareWait: awaitRegistration.prepareRegistration,
        waitInline: orchestraInlineWait,
      }),
      awaitThreads.tool,
      ...coordinatorQuestions.tools,
      sendMessage,
      interruptThread,
      setThreadTitle,
      setThreadPullRequest,
      unlinkThreadPullRequest,
      setThreadArchived,
      setThreadGoal,
      ...automationTools,
      ...memoryTools,
      ...decisionTools,
      ...secretRequestTools,
      ...upstreamSecretTools,
      ...connectorTools,
      ...browserTools,
      ...mcpTools,
      ...kanbanTools,
      ...makeSeedConversationTools({ snapshotQuery, requireThreadShell }),
      // Same switch as the todo.* RPCs: a build without Tasks offers agents no to-do tools.
      ...(isServerBetaFeatureEnabled("tasks") ? todoTools : []),
      // Shared policy enables inline visuals in both Stable and Beta.
      ...(isServerBetaFeatureEnabled(INLINE_VISUALS_BETA_FEATURE) ? inlineVisualTools : []),
      // Advertised only to sessions holding `turn:plan` (Claude; see sessionLease.ts).
      ...makeAgentGatewayTurnPlanTools(),
      ...(deviceService?.supported === true
        ? makeAgentGatewayDeviceTools({
            manager: deviceService.manager,
            authorizeAction: authorizeComputerAction,
          })
        : []),
      ...(computerService?.supported === true
        ? makeAgentGatewayComputerTools({
            manager: computerService.manager,
            resolveWorkspaceRoot,
            onSetupRequired: surfaceComputerSetupRequired,
            authorizeAction: authorizeComputerAction,
            resolveForegroundAuthorization: resolveComputerForegroundAuthorization,
            requestForegroundConsent: requestComputerForegroundConsent,
            resolveSpaceDesignation: resolveComputerSpaceDesignation,
            relatedTools: computerBrowserTools,
          })
        : []),
      ...computerBrowserTools,
      // Offer Hub tools only when the authoritative shared feature policy enables them.
      ...(isServerGroupsEnabled() ? [...projectAgentTools, ...(hubGateway?.tools ?? [])] : []),
      // SynMate tools are advertised only to mate chats (see mateTools.ts).
      ...(mateService && isServerMatesEnabled() ? makeMateTools({ mates: mateService }) : []),
    ];

    const computerToolNames = new Set(
      tools
        .filter((tool) => tool.requiredCapability === COMPUTER_CONTROL_CAPABILITY)
        .map((tool) => tool.definition.name),
    );

    const handleMcpPost = makeAgentGatewayMcpTransport({
      credentials,
      snapshotQuery,
      tools: makePeerAwareTools({
        tools:
          environment && connections
            ? makeRemoteAwareTools({
                tools,
                environment,
                connections,
                requireThreadShell,
                appendThreadCreationRecap: (input) =>
                  appendThreadCreationRecap(orchestrationEngine, input),
                assertRemoteWriteAllowed: assertCrossComputerWriteAllowed,
              })
            : tools,
        // DEV-75: the companion's per-computer "agents may work here", read on every call.
        permission: makeCompanionPeerAgentPermission(
          makeDefaultCompanionAdmin(serverConfig.baseDir),
        ),
        bridge: makePeerAgentBridge(makeDefaultPeerBridgeTarget(serverConfig.baseDir), (reason) =>
          Effect.runFork(Effect.logWarning("Peer agent bridge refused", { reason })),
        ),
        // Paired computers appear in synara_list_connections and answer to their environmentId.
        directory: makeCompanionPeerAgentDirectory(makeDefaultCompanionAdmin(serverConfig.baseDir)),
        builtInEnvironmentIds: () =>
          environment && connections
            ? environment.getDescriptor.pipe(
                Effect.map(
                  (local) =>
                    new Set<string>([
                      local.environmentId,
                      ...connections
                        .list()
                        .flatMap((host) => (host.environmentId ? [host.environmentId] : [])),
                    ]),
                ),
                Effect.orElseSucceed(() => new Set<string>()),
              )
            : Effect.succeed(new Set<string>()),
        assertPeerWriteAllowed: assertCrossComputerWriteAllowed,
      }),
      onCapabilityDenied: surfaceCapabilityDenial,
      ...(secretValues ? { scrubSecrets: secretValues.scrubKnownSecrets } : {}),
      // Namespace-insensitive: a session that never saw the catalog reaches
      // for prefixed spellings (synara_computer_click,
      // mcp__synara__computer_click). Those must deny with the card, never die
      // as Unknown-tool. The exact set stays as a backstop for any catalog
      // computer name outside the static family list.
      isComputerToolName: (toolName) =>
        computerToolNames.has(toolName) || isSynaraComputerToolFamilyName(toolName),
      computerControlCapability: COMPUTER_CONTROL_CAPABILITY,
      instructions: AGENT_GATEWAY_INSTRUCTIONS,
      requireThreadShell,
    });

    cachedGatewayRuntime = { tools, handleMcpPost };
    return cachedGatewayRuntime;
  };

  return {
    coordination,
    ...(environment
      ? {
          handleRemoteTool: (call, peerOwnerId) =>
            receiveRemoteTool({
              call,
              peerOwnerId,
              environment,
              tools: getGatewayRuntime().tools,
            }),
        }
      : {}),
    handleMcpPost: (request) => getGatewayRuntime().handleMcpPost(request),
  } satisfies AgentGatewayShape;
});

export const AgentGatewayLive = Layer.effect(AgentGateway, makeAgentGateway);
