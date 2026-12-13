import { RemoteHostTrustRepositoryLive } from "./persistence/Layers/RemoteHostTrust";
import { RemoteDeviceTrustRepositoryLive } from "./persistence/Layers/RemoteDeviceTrust";
import { ProjectionThreadMessageRepositoryLive } from "./persistence/Layers/ProjectionThreadMessages";
import { OrchestrationCommandReceiptRepositoryLive } from "./persistence/Layers/OrchestrationCommandReceipts";
import { QueuedTurnPromotionRepositoryLive } from "./persistence/Layers/QueuedTurnPromotions";
import { HubWorkRepositoryLive } from "./persistence/Layers/HubWorkRepository";
import { ProjectAgentProposalRepositoryLive } from "./persistence/Layers/ProjectAgentProposalRepository";
import { ManagedAttachmentRepositoryLive } from "./persistence/Layers/ManagedAttachments";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";

import { AgentGatewayLive } from "./agentGateway/Layers/AgentGateway";
import { AgentGatewayScanSignalLive } from "./agentGateway/Layers/AgentGatewayScanSignal";
import { SecretRequestServiceLive } from "./secrets/SecretRequestService";
import { SecretValueRegistryLive } from "./secrets/secretValueRegistry";
import { AgentGatewayOperationRepositoryLive } from "./agentGateway/Layers/AgentGatewayOperationRepository";
import { TrapFastWorkerSlotsLive } from "./agentGateway/Layers/TrapFastWorkerSlots";
import { AgentGatewayCredentialsWithSecretsLive } from "./agentGateway/Layers/AgentGatewayCredentials";
import { BrowserAutomationHostLive } from "./browserAutomation/Layers/BrowserAutomationHost";
import { AutomationRunReactorLive } from "./automation/Layers/AutomationRunReactor";
import { AutomationSchedulerLive } from "./automation/Layers/AutomationScheduler";
import { AutomationServiceLive } from "./automation/Layers/AutomationService";
import { AutomationWatchGatesLive } from "./automation/Layers/AutomationWatchGates";
import { CheckpointDiffQueryLive } from "./checkpointing/Layers/CheckpointDiffQuery";
import { CheckpointStoreLive } from "./checkpointing/Layers/CheckpointStore";
import { CheckpointReactorLive } from "./orchestration/Layers/CheckpointReactor";
import { OrchestrationReactorLive } from "./orchestration/Layers/OrchestrationReactor";
import { HubOutputReactorLive } from "./orchestration/Layers/HubOutputReactor";
import { ThreadGitMetadataReactorLive } from "./orchestration/Layers/ThreadGitMetadataReactor";
import { ProviderCommandReactorLive } from "./orchestration/Layers/ProviderCommandReactor";
import { ProviderRuntimeIngestionLive } from "./orchestration/Layers/ProviderRuntimeIngestion";
import { RuntimeReceiptBusLive } from "./orchestration/Layers/RuntimeReceiptBus";
import { SidechatExpiryReactorLive } from "./orchestration/Layers/SidechatExpiryReactor";
import { ThreadSnoozeReactorLive } from "./orchestration/Layers/ThreadSnoozeReactor";
import { UsageLimitRecoveryReactorLive } from "./orchestration/Layers/UsageLimitRecoveryReactor";
import { ThreadDeletionReactorLive } from "./orchestration/Layers/ThreadDeletionReactor";
import { TurnCheckpointCoordinatorLive } from "./orchestration/Layers/TurnCheckpointCoordinator";
import { OrchestrationLayerLive } from "./orchestration/runtimeLayer";

import { DevServerManagerLive } from "./devServerManager";
import { DeviceServiceLive } from "./device/Layers/DeviceService";
import type { DeviceService } from "./device/Services/DeviceService";
import { ComputerServiceLive } from "./computer/Layers/ComputerService";
import { KeybindingsLive } from "./keybindings";
import { MindServiceLive } from "./mind/Layers/MindService";
import { GitCoreLive } from "./git/Layers/GitCore";
import { GitLayerLive, TextGenerationLayerLive } from "./git/runtimeLayer";
import { TerminalLayerLive } from "./terminal/runtimeLayer";
import { AuthControlPlaneLive } from "./auth/Layers/AuthControlPlane";
import { BootstrapCredentialServiceLive } from "./auth/Layers/BootstrapCredentialService";
import { ServerAuthLive } from "./auth/Layers/ServerAuth";
import { ServerAuthPolicyLive } from "./auth/Layers/ServerAuthPolicy";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore";
import { SessionCredentialServiceLive } from "./auth/Layers/SessionCredentialService";
import { ProfileStatsQueryLive } from "./profileStats";
import { RecapStatsQueryLive } from "./recapStats";
import { UsageAnalyticsQueryLive } from "./usageAnalyticsStats";
import { ThreadSearchQueryLive } from "./threadSearch";
import { ProfileStatsArchiveLive } from "./profileStatsArchive";
import { ServerEventLoopMonitorLive } from "./eventLoopMonitor";
import { ServerLifecycleEventsLive } from "./serverLifecycleEvents";
import { ServerRuntimeStartupLive } from "./serverRuntimeStartup";
import { KeepAwakeLive } from "./keepAwake";
import { ServerSettingsLive, ServerSettingsService } from "./serverSettings";
import { WorkspaceLayerLive } from "./workspace/runtimeLayer";
import { ProjectFaviconResolverLive } from "./project/Layers/ProjectFaviconResolver";
import { ExternalMcpRepositoryLive } from "./externalMcp/Layers/ExternalMcpRepository";
import { DecisionRepositoryLive } from "./decisions/Layers/DecisionRepository";
import { AgentesChatDecisionForwarderLive } from "./decisions/forwardAgentesChat";
import { DecisionServiceLive } from "./decisions/Layers/DecisionService";
import { DecisionDeliveryLive } from "./decisions/delivery";
import { makeDecisionResolution } from "./decisions/resolution";
import { DecisionResolution } from "./decisions/Services/DecisionResolution";
import { ExternalMcpServiceLive } from "./externalMcp/Layers/ExternalMcpService";
import { ExternalMcpGatewayLive } from "./externalMcp/Layers/ExternalMcpGateway";
import { PushConsumerLive } from "./externalMcp/push/pushConsumer";
import { PushOutboxLive } from "./externalMcp/push/pushOutbox";
import { PushSenderLive } from "./externalMcp/push/pushSender";
import { ExternalMcpPushLive } from "./externalMcp/push/pushWiring";
import { PushDestinationsLive } from "./externalMcp/push/destinations";
import { McpConnectorsLive } from "./mcpConnectors/Layers/McpConnectors";
import { ServerEnvironmentLive } from "./environment/Layers/ServerEnvironment";
import { AutomationRepositoryLive } from "./persistence/Layers/AutomationRepository";
import { MindRepositoryLive } from "./persistence/Layers/MindRepository";
import { TodoRepositoryLive } from "./persistence/Layers/TodoRepository";
import { TodoResultReactorLive } from "./todo/Layers/TodoResultReactor";
import { TodoServiceLive } from "./todo/Layers/TodoService";
import { ProjectAgentRepositoryLive } from "./persistence/Layers/ProjectAgentRepository";
import { ProjectAgentReactorLive } from "./projectAgent/Layers/ProjectAgentReactor";
import { ProjectAgentServiceLive } from "./projectAgent/Layers/ProjectAgentService";
import { MateReactorLive } from "./mates/Layers/MateReactor";
import { MateServiceLive } from "./mates/Layers/MateService";
import { MateRepositoryLive } from "./persistence/Layers/MateRepository";
import { ProjectPullRequestPinsLive } from "./persistence/Layers/ProjectPullRequestPins";
import { ProjectionTurnRepositoryLive } from "./persistence/Layers/ProjectionTurns";
import { OrchestrationEventDeliveryRepositoryLive } from "./persistence/Layers/OrchestrationEventDeliveries";
import { ProviderRuntimeEventRepositoryLive } from "./persistence/Layers/ProviderRuntimeEvents";
import { ThreadDiagnosticsQueryLive } from "./diagnostics/Layers/ThreadDiagnosticsQuery";
import { ManagedAttachmentCleanupLive } from "./managedAttachmentCleanup";
import { PullRequestServiceLive } from "./pullRequests/Layers/PullRequestService";
import { PullRequestAutoFixRepositoryLive } from "./persistence/Layers/PullRequestAutoFixRepository";
import { PullRequestAutoFixServiceLive } from "./pullRequestAutoFix/Layers/PullRequestAutoFixService";
import { ComposerPredictionServiceLive } from "./composerPrediction/Layers/ComposerPredictionService";
import { ChatRecapServiceLive } from "./chatRecaps/Layers/ChatRecapService";
import { GitHubInboxServiceLive } from "./githubInbox/Layers/GitHubInboxService";
import { ProviderHealthLive } from "./provider/Layers/ProviderHealth";
import { makeServerProviderLayer } from "./provider/runtimeLayer";
import {
  ChatGptConnectorLive,
  type ProvidedChatGptConnectorLayer,
} from "./provider/chatgptConnector/Layers/ChatGptConnector";
import {
  ChatGptExternalBrowserLive,
  type ChatGptExternalBrowserLayer,
} from "./provider/chatgptConnector/Layers/ChatGptExternalBrowser";
import { ProviderCredentialsLive } from "./providerCredentials";
import { ProviderAdapterRegistry } from "./provider/Services/ProviderAdapterRegistry";
import { ProviderDiscoveryService } from "./provider/Services/ProviderDiscoveryService";
import { ProviderService } from "./provider/Services/ProviderService";
import { ProviderSessionDirectory } from "./provider/Services/ProviderSessionDirectory";

type ServerProviderServices =
  | ProviderAdapterRegistry
  | ProviderDiscoveryService
  | ProviderService
  | ProviderSessionDirectory
  | ServerSettingsService;
import { RemoteSessionRegistryLive } from "./remoteSessions/sessionRegistry";
import { HostConnectionRegistryLive } from "./hostConnections/registry";

export { makeServerProviderLayer } from "./provider/runtimeLayer";

export function provideThreadDeletionReactorDeviceService<
  ReactorServices,
  ReactorError,
  ReactorRequirements,
  DeviceError,
  DeviceRequirements,
>(
  reactorLayer: Layer.Layer<ReactorServices, ReactorError, ReactorRequirements>,
  deviceServiceLayer: Layer.Layer<DeviceService, DeviceError, DeviceRequirements>,
) {
  return reactorLayer.pipe(Layer.provideMerge(deviceServiceLayer));
}

export function makeServerRuntimeServicesLayer(
  options: {
    readonly agentGatewayCredentialsLayer?: typeof AgentGatewayCredentialsWithSecretsLive;
    /** Provide the live provider service so provider-native gateway tools are registered. */
    readonly providerLayer?: Layer.Layer<ServerProviderServices, unknown, unknown>;
    /** Shared ChatGPT connector layer (built once in makeServerApplicationLayers). */
    readonly chatGptConnectorLayer?: ProvidedChatGptConnectorLayer;
    /** Shared default-browser bridge (built once in makeServerApplicationLayers). */
    readonly chatGptExternalBrowserLayer?: ChatGptExternalBrowserLayer;
  } = {},
) {
  const agentGatewayCredentialsLayer =
    options.agentGatewayCredentialsLayer ?? AgentGatewayCredentialsWithSecretsLive;
  const serverSettingsLayer = ServerSettingsLive;
  const fallbackChatGptConnectorLayer: ProvidedChatGptConnectorLayer = ChatGptConnectorLive.pipe(
    Layer.provide(Layer.orDie(ProviderCredentialsLive)),
  );
  const chatGptConnectorLayer: ProvidedChatGptConnectorLayer =
    options.chatGptConnectorLayer ?? fallbackChatGptConnectorLayer;
  const chatGptExternalBrowserLayer: ChatGptExternalBrowserLayer =
    options.chatGptExternalBrowserLayer ??
    ChatGptExternalBrowserLive.pipe(Layer.provide(agentGatewayCredentialsLayer));
  const providerHealthLayer = ProviderHealthLive.pipe(
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(chatGptConnectorLayer),
  );
  const checkpointStoreLayer = CheckpointStoreLive.pipe(Layer.provide(GitCoreLive));

  const checkpointDiffQueryLayer = CheckpointDiffQueryLive.pipe(
    Layer.provideMerge(OrchestrationLayerLive),
    Layer.provideMerge(checkpointStoreLayer),
    Layer.provide(ProviderRuntimeEventRepositoryLive),
  );

  const runtimeServicesLayer = Layer.mergeAll(
    OrchestrationLayerLive,
    checkpointStoreLayer,
    checkpointDiffQueryLayer,
    RuntimeReceiptBusLive,
    TurnCheckpointCoordinatorLive,
  );
  const managedAttachmentCleanupLayer = ManagedAttachmentCleanupLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const runtimeIngestionLayer = ProviderRuntimeIngestionLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
    // Known secret values for scrubbing (#267); follows the settings below.
    Layer.provideMerge(SecretValueRegistryLive),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(GitCoreLive),
    // Share the gateway/deletion manager; a sibling layer cannot satisfy optional services.
    Layer.provideMerge(DeviceServiceLive),
    Layer.provideMerge(ComputerServiceLive),
    // One in-memory instance for the gateway tool and the owner's secretRequest.* RPCs.
    Layer.provideMerge(SecretRequestServiceLive),
  );
  const hubOutputReactorLayer = HubOutputReactorLive.pipe(Layer.provideMerge(runtimeServicesLayer));
  const threadGitMetadataReactorLayer = ThreadGitMetadataReactorLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(GitLayerLive),
  );
  const automationServiceLayer = AutomationServiceLive.pipe(
    Layer.provideMerge(AutomationRepositoryLive),
    // Mate automations read their mate's profile and Hub config (upstream 2.2.0).
    Layer.provideMerge(MateRepositoryLive),
    Layer.provideMerge(ProjectAgentRepositoryLive),
    Layer.provideMerge(ProjectionTurnRepositoryLive),
    Layer.provideMerge(GitCoreLive),
    Layer.provideMerge(TextGenerationLayerLive),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(runtimeServicesLayer),
  );
  const projectAgentServiceLayer = ProjectAgentServiceLive.pipe(
    Layer.provideMerge(agentGatewayCredentialsLayer),
    // Optional: tells the common hub tools which hubs belong to Mates (BOTN-04).
    Layer.provideMerge(MateRepositoryLive),
    Layer.provideMerge(HubWorkRepositoryLive),
    Layer.provideMerge(ProjectAgentProposalRepositoryLive),
    Layer.provideMerge(ProjectAgentRepositoryLive),
    Layer.provideMerge(automationServiceLayer),
    Layer.provideMerge(TextGenerationLayerLive),
    Layer.provideMerge(GitCoreLive),
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(providerHealthLayer),
  );
  // The inbox owns the repository inventory, GitHub read queue, and snapshots; the pull request
  // service shares them so detail reads and mutations stay consistent with the list.
  const githubInboxServiceLayer = GitHubInboxServiceLive.pipe(
    Layer.provideMerge(GitLayerLive),
    Layer.provideMerge(ProjectPullRequestPinsLive),
    Layer.provideMerge(OrchestrationLayerLive),
    Layer.provideMerge(ServerSettingsLive),
  );
  const pullRequestServiceLayer = PullRequestServiceLive.pipe(
    Layer.provideMerge(githubInboxServiceLayer),
  );
  // SynMate (upstream Mates): shares the Hub and pull request services with the runtime.
  const mateServiceLayer = MateServiceLive.pipe(
    Layer.provideMerge(MateRepositoryLive),
    Layer.provideMerge(QueuedTurnPromotionRepositoryLive),
    Layer.provideMerge(HubWorkRepositoryLive),
    Layer.provideMerge(projectAgentServiceLayer),
    Layer.provideMerge(ProjectAgentRepositoryLive),
    Layer.provideMerge(pullRequestServiceLayer),
    Layer.provideMerge(ProjectionTurnRepositoryLive),
    Layer.provideMerge(GitCoreLive),
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(providerHealthLayer),
  );
  const mateReactorLayer = MateReactorLive.pipe(
    Layer.provideMerge(mateServiceLayer),
    Layer.provideMerge(runtimeServicesLayer),
  );
  // Inbox chat recaps (upstream): listens for finished turns; inert where the feature is off.
  const chatRecapServiceLayer = ChatRecapServiceLive.pipe(
    Layer.provideMerge(TextGenerationLayerLive),
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(serverSettingsLayer),
  );
  // Owner-registered decision resolvers and the resolution engine; secrets live
  // only in the secret store.
  // The engine reads the owner's default resolver from server settings on every decision.
  const decisionResolutionLayer = Layer.effect(
    DecisionResolution,
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService;
      return yield* makeDecisionResolution({
        defaultResolverId: settings.getSettings.pipe(
          Effect.map((current) => current.decisionDefaultResolverId || undefined),
          Effect.orElseSucceed(() => undefined),
        ),
      });
    }),
  ).pipe(Layer.provide(serverSettingsLayer));
  const decisionServiceLayer = decisionResolutionLayer.pipe(
    Layer.provideMerge(DecisionServiceLive),
    Layer.provideMerge(DecisionRepositoryLive),
    Layer.provide(ServerSecretStoreLive),
  );
  const providerCommandReactorLayer = ProviderCommandReactorLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(providerHealthLayer),
    Layer.provideMerge(OrchestrationEventDeliveryRepositoryLive),
    Layer.provideMerge(hubOutputReactorLayer),
    Layer.provideMerge(GitCoreLive),
    Layer.provideMerge(TextGenerationLayerLive),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(AgentGatewayOperationRepositoryLive),
    // The same layer value as the gateway's, so the reactor wakes that scan.
    Layer.provideMerge(AgentGatewayScanSignalLive),
    Layer.provideMerge(projectAgentServiceLayer),
    // SynMate hand-offs; an optional service, so a sibling layer cannot satisfy it.
    Layer.provideMerge(mateServiceLayer),
    // Claude Auto's optional Decisions-resolver judge; an optional service, so it is provided here.
    Layer.provideMerge(decisionServiceLayer),
    // Persistence-level only: the reactor must recognize coordinator threads to
    // pre-approve Synara group tools — the same first lookup the project agent
    // service's principal resolver performs, without going through the service.
    Layer.provideMerge(ProjectAgentRepositoryLive),
  );
  const checkpointReactorLayer = CheckpointReactorLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const sidechatExpiryReactorLayer = SidechatExpiryReactorLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
  );
  const threadSnoozeReactorLayer = ThreadSnoozeReactorLive.pipe(
    Layer.provideMerge(OrchestrationLayerLive),
  );
  const usageLimitRecoveryReactorLayer = UsageLimitRecoveryReactorLive.pipe(
    Layer.provideMerge(providerCommandReactorLayer),
    Layer.provideMerge(OrchestrationLayerLive),
    Layer.provideMerge(serverSettingsLayer),
  );
  const profileStatsArchiveLayer = ProfileStatsArchiveLive.pipe(
    Layer.provideMerge(checkpointStoreLayer),
  );
  const orchestrationReactorLayer = OrchestrationReactorLive.pipe(
    Layer.provideMerge(runtimeIngestionLayer),
    Layer.provideMerge(providerCommandReactorLayer),
    Layer.provideMerge(checkpointReactorLayer),
    Layer.provideMerge(hubOutputReactorLayer),
    Layer.provideMerge(threadGitMetadataReactorLayer),
    Layer.provideMerge(sidechatExpiryReactorLayer),
  );
  const threadDeletionReactorLayer = provideThreadDeletionReactorDeviceService(
    ThreadDeletionReactorLive.pipe(
      Layer.provideMerge(profileStatsArchiveLayer),
      Layer.provideMerge(OrchestrationLayerLive),
      Layer.provideMerge(TerminalLayerLive),
      Layer.provideMerge(GitCoreLive),
    ),
    DeviceServiceLive,
  );
  // Shares the single memoized TerminalManager with the top-level TerminalLayerLive.
  const devServerManagerLayer = DevServerManagerLive.pipe(Layer.provide(TerminalLayerLive));
  const sessionCredentialLayer = SessionCredentialServiceLive.pipe(
    Layer.provide(ServerSecretStoreLive),
  );
  const authControlPlaneLayer = AuthControlPlaneLive.pipe(
    Layer.provide(BootstrapCredentialServiceLive),
    Layer.provide(sessionCredentialLayer),
  );
  const serverAuthLayer = ServerAuthLive.pipe(
    Layer.provide(RemoteSessionRegistryLive),
    Layer.provide(ServerAuthPolicyLive),
    Layer.provide(BootstrapCredentialServiceLive),
    Layer.provide(sessionCredentialLayer),
    Layer.provide(authControlPlaneLayer),
  );
  const authServicesLayer = Layer.mergeAll(
    ServerAuthPolicyLive,
    ServerSecretStoreLive,
    BootstrapCredentialServiceLive,
    sessionCredentialLayer,
    authControlPlaneLayer,
    serverAuthLayer,
  );
  // Mind domain service over its repository; the SQL client is provided upstream.
  const mindServiceLayer = MindServiceLive.pipe(Layer.provideMerge(MindRepositoryLive));
  const todoServiceLayer = TodoServiceLive.pipe(Layer.provideMerge(TodoRepositoryLive));
  // Delivers settled human decisions to their caller threads (DEC-15).
  const decisionDeliveryLayer = DecisionDeliveryLive.pipe(
    Layer.provideMerge(decisionServiceLayer),
    Layer.provideMerge(runtimeServicesLayer),
  );
  const todoResultReactorLayer = TodoResultReactorLive.pipe(
    Layer.provideMerge(todoServiceLayer),
    Layer.provideMerge(runtimeServicesLayer),
  );
  // The automation scheduler hands each due pass the watch gate checker, which reads pull
  // requests, git and the project read model (upstream).
  const automationWatchGatesLayer = AutomationWatchGatesLive.pipe(
    Layer.provideMerge(pullRequestServiceLayer),
    Layer.provideMerge(ProjectAgentRepositoryLive),
    Layer.provideMerge(GitCoreLive),
    Layer.provideMerge(runtimeServicesLayer),
  );
  const automationSchedulerLayer = AutomationSchedulerLive.pipe(
    Layer.provideMerge(automationServiceLayer),
    Layer.provideMerge(AutomationRepositoryLive),
    Layer.provideMerge(automationWatchGatesLayer),
  );
  const automationRunReactorLayer = AutomationRunReactorLive.pipe(
    Layer.provideMerge(automationServiceLayer),
  );
  const projectAgentReactorLayer = ProjectAgentReactorLive.pipe(
    Layer.provideMerge(projectAgentServiceLayer),
    Layer.provideMerge(runtimeServicesLayer),
  );
  const externalMcpServiceLayer = ExternalMcpServiceLive.pipe(
    Layer.provideMerge(ExternalMcpRepositoryLive),
    Layer.provideMerge(ServerSecretStoreLive),
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(providerHealthLayer),
    Layer.provideMerge(ServerSecretStoreLive),
  );
  // Owner-managed push destinations behind the owner-only WS RPCs (BOT-37).
  const pushDestinationsLayer = PushDestinationsLive.pipe(
    Layer.provide(externalMcpServiceLayer),
    Layer.provide(ExternalMcpRepositoryLive),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(serverSettingsLayer),
    Layer.provide(runtimeServicesLayer),
  );
  // DEC-22: forwards human decisions to bound agentes.chat bots. The agent gateway calls it
  // from DecisionResolution's onHumanPending hook, next to the transcript card (DEC-19).
  const decisionForwarderLayer = AgentesChatDecisionForwarderLive.pipe(
    Layer.provide(pushDestinationsLayer),
    Layer.provide(PushOutboxLive),
    Layer.provide(ExternalMcpRepositoryLive),
    Layer.provide(DecisionRepositoryLive),
    Layer.provide(runtimeServicesLayer),
  );
  const externalMcpGatewayLayer = ExternalMcpGatewayLive.pipe(
    // One outbox instance (memoized) backs `synara_ack_events` and the push loop.
    Layer.provideMerge(PushOutboxLive),
    Layer.provideMerge(externalMcpServiceLayer),
    Layer.provideMerge(projectAgentServiceLayer),
    Layer.provideMerge(automationServiceLayer),
    Layer.provideMerge(OrchestrationCommandReceiptRepositoryLive),
    Layer.provideMerge(ExternalMcpRepositoryLive),
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(GitCoreLive),
    Layer.provideMerge(ProjectionTurnRepositoryLive),
    Layer.provideMerge(AgentGatewayOperationRepositoryLive),
    Layer.provideMerge(ManagedAttachmentRepositoryLive),
    Layer.provideMerge(ThreadDiagnosticsQueryLive),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(providerHealthLayer),
    // Signs the opaque pagination cursors of external tools.
    Layer.provideMerge(ServerSecretStoreLive),
    Layer.provideMerge(mindServiceLayer),
    // Bots decide through the same resolvers and audit as agents (DEC-21), and answer
    // forwarded human decisions, delivered to the asking thread (DEC-22, DEC-15).
    Layer.provideMerge(decisionDeliveryLayer),
    // A bot's human decision is forwarded like an agent's (DEC-21, DEC-22).
    Layer.provideMerge(decisionForwarderLayer),
  );
  // Push consumer + sender fibers, scoped to the server; off unless loopback-only (BOT-49).
  const externalMcpPushLayer = ExternalMcpPushLive.pipe(
    Layer.provide(PushConsumerLive),
    Layer.provide(PushSenderLive),
    Layer.provide(PushOutboxLive),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(runtimeServicesLayer),
  );
  // Connectors publish their proxies into the same credential registry the
  // provider adapters read, so new sessions pick them up.
  const mcpConnectorsLayer = McpConnectorsLive.pipe(
    Layer.provideMerge(ServerSecretStoreLive),
    // Settings name the hosted workspace, whose connector asks only for `read`.
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(agentGatewayCredentialsLayer),
  );
  const agentGatewayBaseLayer = AgentGatewayLive.pipe(
    Layer.provideMerge(WorkspaceLayerLive),
    Layer.provideMerge(mcpConnectorsLayer),
    Layer.provideMerge(ServerEnvironmentLive),
    Layer.provideMerge(HostConnectionRegistryLive),
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectionThreadMessageRepositoryLive,
        OrchestrationCommandReceiptRepositoryLive,
        // The same instance the todo.* RPCs use, so a to-do an agent adds reaches open windows.
        todoServiceLayer,
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        QueuedTurnPromotionRepositoryLive,
        HubWorkRepositoryLive,
        ProjectAgentRepositoryLive,
        ManagedAttachmentRepositoryLive,
      ),
    ),
    Layer.provideMerge(agentGatewayCredentialsLayer),
  )
    .pipe(
      // ORQ-34: same layer value as the Claude adapter's, so one shared registry.
      Layer.provideMerge(TrapFastWorkerSlotsLive),
      Layer.provideMerge(automationServiceLayer),
      Layer.provideMerge(projectAgentServiceLayer),
      // synara_* mate tools read SynMate as an optional service.
      Layer.provideMerge(mateServiceLayer),
      // The gateway serves the synara_* memory tools over the shared Mind service.
      Layer.provideMerge(mindServiceLayer),
      // synara_decide and its siblings (DEC-14) read these as optional services, which a
      // sibling layer cannot satisfy; the forwarder runs on a human hand-off (DEC-22).
      Layer.provideMerge(decisionDeliveryLayer),
      Layer.provideMerge(decisionForwarderLayer),
      Layer.provideMerge(runtimeServicesLayer),
      Layer.provideMerge(GitLayerLive),
      Layer.provideMerge(ProjectionTurnRepositoryLive),
      Layer.provideMerge(AgentGatewayOperationRepositoryLive),
      Layer.provideMerge(AgentGatewayScanSignalLive),
      Layer.provideMerge(OrchestrationEventDeliveryRepositoryLive),
      Layer.provideMerge(ProviderRuntimeEventRepositoryLive),
      Layer.provideMerge(ThreadDiagnosticsQueryLive),
      // A sibling layer cannot satisfy the gateway's optional services. Same layer
      // values as runtimeIngestionLayer, so Effect shares one instance of each.
      Layer.provideMerge(SecretRequestServiceLive),
      Layer.provideMerge(SecretValueRegistryLive),
    )
    .pipe(
      Layer.provideMerge(serverSettingsLayer),
      Layer.provideMerge(providerHealthLayer),
      Layer.provideMerge(BrowserAutomationHostLive),
      // The gateway exposes device_* tools only where a backend can exist, but it
      // resolves the service on every platform to make that decision.
      Layer.provideMerge(DeviceServiceLive),
      Layer.provideMerge(ComputerServiceLive),
    );
  // The optional provider layer is loosely typed; keep the gateway graph's own
  // types so callers without it still see their exact requirements.
  const agentGatewayLayer = options.providerLayer
    ? (agentGatewayBaseLayer.pipe(
        Layer.provideMerge(options.providerLayer),
      ) as unknown as typeof agentGatewayBaseLayer)
    : agentGatewayBaseLayer;
  const pullRequestAutoFixLayer = PullRequestAutoFixServiceLive.pipe(
    Layer.provideMerge(PullRequestAutoFixRepositoryLive),
    Layer.provideMerge(GitLayerLive),
    Layer.provideMerge(runtimeServicesLayer),
  );
  const composerPredictionLayer = ComposerPredictionServiceLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(TextGenerationLayerLive),
    Layer.provideMerge(serverSettingsLayer),
  );
  const keepAwakeLayer = KeepAwakeLive.pipe(
    Layer.provideMerge(runtimeServicesLayer),
    Layer.provideMerge(ServerSettingsLive),
  );

  return Layer.mergeAll(
    agentGatewayCredentialsLayer,
    agentGatewayLayer,
    chatGptExternalBrowserLayer,
    BrowserAutomationHostLive,
    automationServiceLayer,
    automationSchedulerLayer,
    automationRunReactorLayer,
    mindServiceLayer,
    todoServiceLayer,
    decisionServiceLayer,
    decisionDeliveryLayer,
    todoResultReactorLayer,
    ProjectAgentRepositoryLive,
    projectAgentServiceLayer,
    projectAgentReactorLayer,
    mateServiceLayer,
    mateReactorLayer,
    chatRecapServiceLayer,
    managedAttachmentCleanupLayer,
    AutomationRepositoryLive,
    AgentGatewayOperationRepositoryLive,
    ExternalMcpRepositoryLive,
    externalMcpServiceLayer,
    externalMcpGatewayLayer,
    externalMcpPushLayer,
    pushDestinationsLayer,
    decisionForwarderLayer,
    mcpConnectorsLayer,
    providerHealthLayer,
    ProjectPullRequestPinsLive,
    pullRequestServiceLayer,
    pullRequestAutoFixLayer,
    composerPredictionLayer,
    orchestrationReactorLayer,
    providerCommandReactorLayer,
    sidechatExpiryReactorLayer,
    threadSnoozeReactorLayer,
    usageLimitRecoveryReactorLayer,
    threadGitMetadataReactorLayer,
    threadDeletionReactorLayer,
    devServerManagerLayer,
    DeviceServiceLive,
    ComputerServiceLive,
    GitLayerLive,
    TextGenerationLayerLive,
    TerminalLayerLive,
    KeybindingsLive,
    keepAwakeLayer,
    ServerEnvironmentLive,
    ProfileStatsQueryLive,
    RecapStatsQueryLive,
    UsageAnalyticsQueryLive,
    ThreadSearchQueryLive,
    authServicesLayer,
    ServerLifecycleEventsLive,
    ServerEventLoopMonitorLive,
    ServerRuntimeStartupLive,
    WorkspaceLayerLive,
    ProjectFaviconResolverLive,
    RemoteSessionRegistryLive,
    RemoteDeviceTrustRepositoryLive,
    RemoteHostTrustRepositoryLive,
    HostConnectionRegistryLive,
  ).pipe(Layer.provideMerge(serverSettingsLayer), Layer.provideMerge(NodeServices.layer));
}

/**
 * Compose the two top-level server graphs around one credential layer. Provider
 * adapters issue tokens from this registry and the HTTP gateway verifies those
 * same tokens, so constructing them independently would break scoped MCP.
 */
export function makeServerApplicationLayers() {
  const agentGatewayCredentialsLayer = AgentGatewayCredentialsWithSecretsLive;
  // One connector instance owns the ChatGPT path secret and tunnel; provider
  // health and the provider adapter must observe the same instance, so the
  // layer is built here and threaded into both graphs (Effect memoizes it).
  // ProviderCredentials is provided here because the application graph never
  // exports it (ServerSettings consumes its own instance internally).
  const chatGptConnectorLayer: ProvidedChatGptConnectorLayer = ChatGptConnectorLive.pipe(
    Layer.provide(Layer.orDie(ProviderCredentialsLive)),
  );
  const chatGptExternalBrowserLayer: ChatGptExternalBrowserLayer = ChatGptExternalBrowserLive.pipe(
    Layer.provide(agentGatewayCredentialsLayer),
  );
  // Provider start/discovery gates must observe the same settings instance as
  // the RPC layer. Reusing this layer in the final graph lets Effect memoize a
  // single ServerSettings service instead of capturing private defaults.
  const providerLayer = makeServerProviderLayer({
    agentGatewayCredentialsLayer,
    chatGptConnectorLayer,
    chatGptExternalBrowserLayer,
  }).pipe(Layer.provideMerge(ServerSettingsLive));
  const runtimeServicesLayer = makeServerRuntimeServicesLayer({
    agentGatewayCredentialsLayer,
    providerLayer,
    chatGptConnectorLayer,
    chatGptExternalBrowserLayer,
  });
  return {
    runtimeServicesLayer,
    providerLayer,
  } as const;
}
