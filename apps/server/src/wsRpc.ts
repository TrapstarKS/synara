import { MateService, MateServiceError, type MateServiceShape } from "./mates/Services/MateService";
import {
  CHAT_RECAPS_UNAVAILABLE_MESSAGE,
  ChatRecapService,
  ChatRecapServiceError,
  type ChatRecapServiceShape,
} from "./chatRecaps/Services/ChatRecapService";
import { MATES_UNAVAILABLE_MESSAGE } from "./mates/matesGate";
import { convertLocalWebsite } from "./agentGateway/artifactTools";
import { inlineVisualActivityId, makeVisualInputs } from "./agentGateway/visualInputs";
import {
  artifactDeviceForSession,
  artifactDeviceAllowed,
  hasArtifactDevice,
} from "./artifactSessions";
import { previewWebsite } from "./websitePreview";
import { artifactAccess, handleArtifactRequest } from "./artifacts";
import { onProEntitlementChange } from "./proEntitlementRegistry";
import { designCanvasAccess } from "./designCanvasAccess";
import { makeCanvasRpcHandlers, projectExistsFrom } from "./wsCanvasRpc";
import { AgentGateway } from "./agentGateway/Services/AgentGateway";
import {
  desktopUpdateAuthorityForSession,
  hasDesktopUpdateProviderWork,
  localConnectionDesktopUpdateAuthority,
  makeDesktopUpdateRpcHandlers,
  readDesktopUpdateActiveWork,
} from "./desktopUpdateRpc";
import { QueuedTurnPromotionRepository } from "./persistence/Services/QueuedTurnPromotions";
import { AutomationRepository } from "./persistence/Services/AutomationRepository";
import { assertPreUpdateBackupSpace, createPreUpdateBackup } from "./persistence/MigrationBackup";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  ALTO_ACCESS_ERROR_CODES,
  RemoteAgentResult,
  type MatesAddRuleInput,
  type MatesApplyLocalInput,
  type MatesCancelDelegationInput,
  type MatesCardActionInput,
  type MatesCreateInput,
  type MatesEnsureMainInput,
  type MatesMarkReadInput,
  type MatesMergeInput,
  type MatesMergeProofInput,
  type MatesReactInput,
  type MatesRemoveInput,
  type MatesRemoveRuleInput,
  type MatesStopAllInput,
  type MatesSuggestInput,
  type MatesUpdateBranchInput,
  type MatesUpdateInput,
  type MatesUpdateSettingsInput,
  type ProjectAgentListProposalsInput,
  type ProjectAgentResolveProposalInput,
} from "@synara/contracts";
import { parseComputerInvocation } from "@synara/shared/computerInvocation";
import { normalizeHostedWorkspaceOrigin } from "@synara/shared/hostedWorkspace";
import { superviseHostConnections } from "./hostConnections/supervisor";
import { threadSeenHub } from "./threadSeenSignal";
import { remoteConnectionsUnavailableReason } from "./remoteFeaturePolicy";
import { accountStateDirectory } from "./accountAuth";
import { REMOTE_NATIVE_UNAVAILABLE } from "@synara/shared/remoteCapabilities";
import { AuthControlPlane } from "./auth/Services/AuthControlPlane";
import { RemoteDeviceTrustRepository } from "./persistence/Services/RemoteDeviceTrust";
import { makeRemoteAccessManagement, remotePairingChannel } from "./remotePairing/management";
import { RemoteHostTrustRepository } from "./persistence/Services/RemoteHostTrust";
import { readAccountCredentials, accountApiIssuer } from "./accountAuth";
import { EditorDebugService } from "./editor/debugService";
import type { EditorLanguageService } from "./editor/languageService";
import { requireNativeEditor } from "./editor/nativeEditorGate";
import { readEventLoopStatus } from "./eventLoopMonitor";
import { makeGitActionRunner } from "./git/gitActionRunner";
import {
  createDetachedWorktreeForSetup,
  makeDetachedWorktreeSetupStream,
} from "./git/worktreeSetupStream";
import {
  pullRequestFromGitActionResult,
  refreshReopenedThreadPullRequest,
} from "./git/gitActionPullRequest";
import { AgentGatewaySessionRegistry } from "./agentGateway/Services/AgentGatewaySessionRegistry";
import { execFile } from "node:child_process";
import { isPathInside } from "@synara/shared/pathContainment";
import { makeStorageManagement } from "./storageManagement";

import {
  CommandId,
  COORDINATION_WS_METHODS,
  COMPUTER_WS_METHODS,
  DEFAULT_TERMINAL_ID,
  DEVICE_WS_METHODS,
  ORCHESTRATION_WS_METHODS,
  ORCHESTRATION_STREAM_OVERFLOW_CODE,
  REMOTE_THREAD_HANDOFF_COMMAND_PREFIX,
  ThreadId,
  WS_BOOTSTRAP_METHOD,
  WS_BOOTSTRAP_PATH,
  WS_FEATURE_PATH,
  WS_NEGOTIATE_HTTP_PATH,
  WS_METHODS,
  WsBootstrapRpcGroup,
  WsCompatibilityError,
  WsComputerRpcGroup,
  WsDecisionRpcGroup,
  WsDeviceRpcGroup,
  WsExternalCliSessionRpcGroup,
  WsMatesRpcGroup,
  WsInboxRecapsRpcGroup,
  WsFeatureRpcGroup,
  WsProjectAgentRpcGroup,
  WsSecretRequestRpcGroup,
  WsPeersRpcGroup,
  WsRpcError,
  PullRequestsUnavailableError,
  type DeviceEvent,
  type ComputerEvent,
  type GitRemoveWorktreeInput,
  type GitRunStackedActionResult,
  type GitHubProjectProvisionProgressEvent,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type ProjectDevServerEvent,
  type ProviderPrewarmDraft,
  type ProviderStartOptions,
  type OrchestrationShellStreamEvent,
  type OrchestrationShellStreamItem,
  type MindCreateInput,
  type ProjectId,
  type OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadPullRequest,
  type OrchestrationThreadStreamItem,
  type ServerConfigStreamEvent,
  type ServerDiagnosticsResult,
  type ServerLifecycleStreamEvent,
  type ServerProviderStatus,
  type ServerSettings,
  type ServerUpdateSettingsInput,
  type HostedBotsReadInput,
  type HostedBotsReadResult,
  type HostedWorkspaceOverview,
  WS_PEER_ACTOR_AGENT,
  WS_PEER_ACTOR_HEADER,
  WS_PEER_ACTOR_HUMAN,
  WS_PEER_ROUTE_HEADER,
  WS_SESSION_SCOPE_HEADER,
  WS_SESSION_SCOPE_PEER,
  type WsPeerActor,
} from "@synara/contracts";
import { clamp } from "effect/Number";
import {
  Cause,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { type Rpc, type RpcGroup, RpcSerialization, RpcServer } from "effect/unstable/rpc";

import { createAccountSession } from "./accountSession";
import { AutomationService } from "./automation/Services/AutomationService";
import { TodoService } from "./todo/Services/TodoService";
import { makeTodoRpcHandlers } from "./wsTodoRpc";
import { isServerBetaFeatureEnabled, SERVER_DESKTOP_FLAVOR } from "./betaFeatureGate";
import { readInlineVisual } from "./inlineVisualStore";
import { INLINE_VISUALS_BETA_FEATURE } from "@synara/shared/betaFeatures";
import {
  ProjectAgentService,
  type ProjectAgentServiceShape,
} from "./projectAgent/Services/ProjectAgentService";
import { isGroupCoordinatorHostProject } from "./projectAgent/groupCoordinatorHost";
import {
  GROUPS_BETA_ONLY_MESSAGE,
  isGroupProjectCommand,
  isServerGroupsEnabled,
} from "./projectAgent/groupsBetaGate";
import {
  assertLibraryRootLocation,
  createLibraryDirectory,
  deleteLibraryEntry,
  ensureLibraryRepo,
  listLibraryEntries,
  searchLibraryEntries,
  normalizeLibraryRelativePath,
  renameLibraryEntry,
  resolveLibraryRoot,
} from "./projectAgent/libraryStore";
import {
  commitLibraryChange,
  libraryHistory,
  pushLibraryIfConfigured,
  readLibraryPushStatus,
  restoreLibraryEntry,
  withLibraryQueue,
  withLibraryRootLock,
} from "./projectAgent/libraryGit";
import { ProjectAgentRepository } from "./persistence/Services/ProjectAgentRepository";
import { authErrorResponse, makeEffectAuthRequest } from "./auth/effectHttp";
import { MindService, type MindServiceShape } from "./mind/Services/MindService";
import {
  decideWithBillingPolicy,
  isTrustedLocalServerToken,
  runWithRemoteAdmission,
} from "./auth/remoteAccess";
import { readAttachmentImage, readFileImage } from "./attachmentRead";
import { ManagedAttachmentRepository } from "./persistence/Services/ManagedAttachments";
import {
  ServerAuth,
  AuthError,
  type AuthRequest,
  type AuthenticatedSession,
  type ServerAuthShape,
} from "./auth/Services/ServerAuth";
import {
  SessionCapacityError,
  SessionCredentialError,
  SessionCredentialService,
} from "./auth/Services/SessionCredentialService";
import { CheckpointDiffQuery } from "./checkpointing/Services/CheckpointDiffQuery";
import { resolveThreadWorkspaceCwd } from "./checkpointing/Utils";
import { buildProviderUsageSummary } from "./providerUsageSummary";
import {
  resolveThreadRecapRequest,
  THREAD_RECAP_NEEDS_WORKSPACE_MESSAGE,
} from "./threadRecapRequest";
import { ServerConfig, type ServerConfigShape } from "./config";
import { realpathNearestExisting } from "./realpathNearestExisting";
import { isGroupContainerKind } from "@synara/shared/projectContainers";
import { workspaceRootsEqual } from "@synara/shared/threadWorkspace";
import { resolveThreadWorkspaceState } from "@synara/shared/threadEnvironment";
import { WORKSPACE_FILE_WRITE_CONFLICT_CODE } from "@synara/shared/workspaceFileWrite";
import {
  LOCAL_PREVIEW_PATH_IS_DIRECTORY_CODE,
  WORKSPACE_PATH_IS_DIRECTORY_CODE,
} from "@synara/shared/workspacePathErrors";
import {
  mergeProviderStartOptions,
  providerStartOptionsFromInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@synara/shared/providerInstances";
import {
  isThreadDetailEventFor,
  THREAD_DETAIL_EVENT_TYPES,
} from "@synara/shared/threadDetailEvents";
import { listStudioThreadOutputs } from "./studioOutputs";
import {
  ensureStudioWorkspaceInstructionsFiles,
  STUDIO_WORKSPACE_SUBDIRECTORIES,
} from "./studioWorkspaceScaffold";
import { ensureGroupWorkspaceInstructionsFiles } from "./groupWorkspaceScaffold";
import { DevServerManager, findProjectDevServerForLocalServer } from "./devServerManager";
import { DeviceService } from "./device/Services/DeviceService";
import { makeWsDeviceHandlers } from "./device/wsDeviceHandlers";
import { makeDeviceFrameRouteLayer } from "./device/deviceFrameRoute";
import { ComputerService } from "./computer/Services/ComputerService";
import { makeWsComputerHandlers } from "./computer/wsComputerHandlers";
import { makeComputerFrameRouteLayer } from "./computer/computerFrameRoute";
import { ComputerEventInterests } from "./computer/computerEventInterests";
import { GitCore } from "./git/Services/GitCore";
import { GitHubCli } from "./git/Services/GitHubCli";
import { GitManager } from "./git/Services/GitManager";
import { GitHubCliError, GitLabCliError } from "./git/Errors";
import { GitStatusBroadcaster } from "./git/Services/GitStatusBroadcaster";
import { TextGeneration } from "./git/Services/TextGeneration";
import {
  beginGitHandoff,
  completeGitHandoff,
  discardPendingGitHandoff,
  gitHandoffMetadataCommand,
  recordGitHandoffResult,
} from "./gitHandoffOperations";
import { DEFAULT_RESOLVED_KEYBINDINGS, Keybindings } from "./keybindings";
import { createLocalPreviewGrant, LocalPreviewPathIsDirectoryError } from "./localImageFiles";
import { findLocalServerForStop, listLocalServers, stopLocalServer } from "./localServerMonitor";
import {
  archivedWorktreeHasNoOtherOwners,
  discardEmptyManagedWorktreeParent,
  discardManagedWorktreeResidue,
  isManagedWorktreePathCanonical,
  listManagedWorktrees,
  managedWorktreeSnapshotsDir,
  pruneProjectedArchivedManagedWorktrees,
} from "./managedWorktrees";
import {
  attachmentPrincipalForSession,
  CurrentManagedAttachmentPrincipal,
  LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
  type ManagedAttachmentPrincipal,
} from "./managedAttachmentPrincipal";
import { Open } from "./open";
import { makeEditorDiscovery } from "./editorDiscovery";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
  ProviderDeliveryRecoveryError,
} from "./orchestration/Errors";
import {
  makeDispatchCommandNormalizer,
  stripPeerDispatchCommandPrivileges,
  withoutRemoteResumeComputerGrant,
} from "./orchestration/dispatchCommandNormalization";
import { makeRemoteThreadHandoffHandlers } from "./orchestration/remoteThreadHandoff";
import { OrchestrationCommandReceiptRepository } from "./persistence/Services/OrchestrationCommandReceipts";
import { sanitizeOrchestrationEventProviderOptions } from "./orchestration/providerOptionsSecurity";
import { prepareQuitResume } from "./orchestration/quitResume";
import { UPDATE_RESUME_RECORD_ID_PREFIX } from "./orchestration/startupTurnReconciliation";
import { makeImportThreadHandler } from "./orchestration/importThreadRoute";
import { makeProjectImportHandlers } from "./orchestration/projectImportRoute";
import { makeProjectImportRepository } from "./persistence/projectImportRepository";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine";
import { ProjectionPendingInteractionRepository } from "./persistence/Services/ProjectionPendingInteractions";
import { ProviderCommandReactor } from "./orchestration/Services/ProviderCommandReactor";
import { SidechatExpiryReactor } from "./orchestration/Services/SidechatExpiryReactor";
import { ProjectionStateIncompleteError } from "./persistence/Errors";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import { shouldPublishThreadShellForEvent } from "./orchestration/threadShellEvents";
import { draftSessionStartInput } from "./provider/draftSessionPrewarm";
import { ProviderDiscoveryService } from "./provider/Services/ProviderDiscoveryService";
import { withClaudeAutoAvailability } from "./provider/claudeAutoPool";
import { discoverSkillsCatalog, synaraSkillsDir } from "./provider/skillsCatalog";
import { recoverUnregisteredGitHubCheckout } from "./project/githubProjectRegistration";
import { ProviderAdapterRegistry } from "./provider/Services/ProviderAdapterRegistry";
import { ProviderHealth } from "./provider/Services/ProviderHealth";
import { ProviderService } from "./provider/Services/ProviderService";
import { consumeCodexResetCreditEffect, listProviderUsage } from "./providerUsage";
import { getProviderUsageSnapshot } from "./providerUsageSnapshot";
import { ProfileStatsQuery } from "./profileStats";
import { RecapStatsQuery } from "./recapStats";
import { UsageAnalyticsQuery } from "./usageAnalyticsStats";
import { ThreadSearchQuery } from "./threadSearch";
import { buildComposerCatalog } from "./composerCatalog";
import { uploadPeerAttachment } from "./peerAttachmentUpload";
import { keepPeerTurnRuntimeMode, makePeerThreadRuntimeModeLookup } from "./peerTurnRuntimeMode";
import { redactSensitiveProcessArgs } from "./processArgumentRedaction";
import { SecretRequestError, secretRequestGate } from "./secrets/SecretRequestGate.ts";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment";
import {
  ExternalMcpError,
  ExternalMcpService,
  type ExternalMcpServiceShape,
} from "./externalMcp/Services/ExternalMcpService";
import {
  McpConnectorError,
  type McpConnectorsShape,
  McpConnectors,
} from "./mcpConnectors/Services/McpConnectors";
import { ServerLifecycleEvents } from "./serverLifecycleEvents";
import { ServerRuntimeStartup } from "./serverRuntimeStartup";
import { KeepAwakeService } from "./keepAwake";
import { type ServerSettingsShape, ServerSettingsService } from "./serverSettings";
import { withReadResponseSecretScrub } from "./secrets/scrubReadRpcResponses";
import { SecretValueRegistry } from "./secrets/secretValueRegistry";
import { ChatGptConnector } from "./provider/chatgptConnector/Services/ChatGptConnector";
import { openChatGptLogin } from "./provider/chatgptConnector/login";
import { ChatGptExternalBrowser } from "./provider/chatgptConnector/Services/ChatGptExternalBrowser";
import { externalMcpLoopbackGateCode, isLoopbackHost } from "./startupAccess";
import { TerminalManager } from "./terminal/Services/Manager";
import { TerminalThreadTitleTracker } from "./terminal/terminalThreadTitleTracker";
import { resolveOutOfRootFileReference } from "./workspace/outOfRootFileReference";
import { listLocalPreviewWorktreeRoots } from "./workspace/localPreviewWorktrees";
import { watchWorkspaceFile } from "./workspaceFileChanges";
import { WorkspaceEntries } from "./workspace/Services/WorkspaceEntries";
import {
  WorkspaceFileConflictError,
  WorkspaceFileDeletedError,
  WorkspaceFileSystem,
  WorkspacePathIsDirectoryError,
} from "./workspace/Services/WorkspaceFileSystem";
import {
  MAX_STREAMS_PER_RPC_CLIENT,
  MAX_THREAD_STREAMS_PER_RPC_CLIENT,
  makeWsStreamAdmission,
} from "./wsStreamAdmission";
import { ThreadDiagnosticsQuery } from "./diagnostics/Services/ThreadDiagnosticsQuery";
import { makeOwnerThreadDiagnosticReader } from "./diagnostics/ownerThreadDiagnostics";
import { OrchestrationEventStore } from "./persistence/Services/OrchestrationEventStore";
import { ProviderRuntimeEventRepository } from "./persistence/Services/ProviderRuntimeEvents";
import {
  requireUsageAnalyticsAccess,
  requireWsOwnerOrPeerSession,
  requireWsOwnerSession,
  withHubPausePermission,
} from "./wsOwnerAuthorization";
import {
  WsRequestAdmissionMiddleware,
  PeerMaintenanceGrants,
  wsRequestAdmissionMiddlewareLayer,
} from "./wsRequestAdmission";
import {
  makeMaintenanceAuditFileSink,
  makeMaintenanceRelayGuard,
  PeerMaintenanceRelayGuard,
} from "./maintenanceAudit";
import { voiceUploadAdmissionGate } from "./voiceUploadAdmission";
import {
  CurrentWsPeerActor,
  CurrentWsSessionRole,
  withoutWsConnectionSessionHeaders,
  WS_CONNECTION_SESSION_HEADER,
  WsConnectionSessions,
  WsConnectionSessionsLive,
  type WsConnectionSession,
  type WsSessionRole,
} from "./wsConnectionSessions";
import { makeExternalMcpBotRpcHandlers } from "./wsExternalMcpBotRpc";
import { makeAccountRpcHandlers } from "./wsAccountRpc";
import { makeDecisionRpcHandlers } from "./decisions/rpc";
import { DecisionRepository } from "./decisions/Services/DecisionRepository";
import { DecisionService } from "./decisions/Services/DecisionService";
import { DecisionDelivery } from "./decisions/Services/DecisionDelivery";
import { makeMcpConnectorRpcHandlers } from "./wsMcpConnectorRpc";
import { makeHostsRpcHandlers } from "./wsHostsRpc";
import { PushDestinations } from "./externalMcp/push/destinations";
import { PushOutbox } from "./externalMcp/push/pushOutbox";
import { makeExternalMcpPushRpcHandlers } from "./wsExternalMcpPushRpc";
import {
  companionDirectory,
  companionMaintenanceGrants,
  makeCompanionAdmin,
  makePeersRpcHandlers,
} from "./wsPeersRpc";
import {
  RemoteSessionRegistryService,
  type RemoteSessionRegistry,
} from "./remoteSessions/sessionRegistry";
import { HostConnectionRegistryService } from "./hostConnections/registry";
import { makeHostConnectionsPort } from "./hostConnections/port";
import {
  isOwnerOnlyMatesCardOption,
  isOwnerRole,
  importExternalCliSession,
  listExternalCliSessions,
  projectProviderStatusesForWsSession,
  requireOwnerForProviderUpdate,
  requireOwnerRole,
  streamExternalCliSessions,
  type ExternalCliSessionsDeps,
} from "./wsOwnerOnly";
import {
  isPeerMethodAllowed,
  limitPeerSettleCommand,
  makePeerMateCardKindLookup,
  type PeerMateCardKindLookup,
  requirePeerCommandTypeAllowed,
  requirePeerMateCardActionAllowed,
  sanitizePeerDispatchCommand,
} from "./peerSessionPolicy";
import {
  makeExternalCliSessionScanner,
  ownedSessionIdsFromBindings,
} from "./provider/externalCliSessions/scanner";
import { ProviderSessionDirectory } from "./provider/Services/ProviderSessionDirectory";
import { defaultTranscriptRoots } from "./transcriptUsage";
import { makeSecretRequestRpcHandlers } from "./wsSecretRequestRpc";
import { SecretRequestService } from "./secrets/SecretRequestService";
import { makeSshHostRuntime } from "./hostConnections/sshHostRuntime";
import { version as serverVersion } from "../package.json" with { type: "json" };
import {
  negotiateWsCompatibility,
  parseWsNegotiateSearchParams,
  validateWsFeatureCompatibility,
} from "./wsCompatibility";
import {
  isTrustedAppOrigin,
  normalizeCorsOrigin,
  requiresWebSocketAuthentication,
  shouldRejectUntrustedRequestOrigin,
} from "./trustedOrigins";
import {
  bufferLiveUiStream,
  failLiveUiStreamForSnapshotResync,
  type LiveUiStreamDropReport,
} from "./wsStreamBackpressure";
import {
  makeCursorSafeSnapshotLiveStream,
  makeResnapshotEscalationTracker,
} from "./wsSnapshotLiveStream";
import { PullRequestService } from "./pullRequests/Services/PullRequestService";
import { PullRequestAutoFixService } from "./pullRequestAutoFix/Services/PullRequestAutoFixService";
import { ComposerPredictionService } from "./composerPrediction/Services/ComposerPredictionService";
import {
  GitHubInboxRateLimitedError,
  GitHubInboxService,
} from "./githubInbox/Services/GitHubInboxService";
import { resolveGitHubRepository } from "./pullRequests/repositoryResolution";
import {
  GitHubProjectProvisioningError,
  makeGitHubProjectProvisioner,
} from "./project/githubProjectProvisioning";

export function canManageExternalMcp(role: WsSessionRole): boolean {
  return isOwnerRole(role);
}

/**
 * Owner-only save from the Mind UI. A paired client must not write the owner's
 * project memory; the service applies the secret filter and per-project cap.
 */
export function createMindMemory(
  mindService: Pick<MindServiceShape, "remember">,
  input: MindCreateInput,
) {
  return requireWsOwnerSession.pipe(
    Effect.andThen(() =>
      mindService.remember({
        projectId: input.projectId,
        text: input.text,
        type: input.type ?? "semantic",
        // The UI has no thread context; journal actor is the plain user.
        actor: { kind: "user" },
        threadId: null,
        turnId: null,
      }),
    ),
    Effect.map(({ memoryId, created }) => ({ memoryId, created })),
    Effect.mapError((cause) => toWsRpcError(cause, "Failed to save memory")),
  );
}

/**
 * Hub proposals resolve only from the owner's authenticated session, always as
 * the user principal (HMCP-08). No agent gateway tool reaches resolveHubProposal.
 */
export function resolveHubProposalAsOwner(
  service: Pick<ProjectAgentServiceShape, "resolveHubProposal">,
  input: ProjectAgentResolveProposalInput,
) {
  return requireWsOwnerOrPeerSession.pipe(
    Effect.andThen(() => service.resolveHubProposal(input, { kind: "user" })),
    Effect.mapError((cause) => toWsRpcError(cause, "Failed to resolve hub proposal")),
  );
}

export function listHubProposalsAsOwner(
  service: Pick<ProjectAgentServiceShape, "listHubProposals">,
  input: ProjectAgentListProposalsInput,
) {
  return requireWsOwnerOrPeerSession.pipe(
    Effect.andThen(() => service.listHubProposals(input, { kind: "user" })),
    Effect.mapError((cause) => toWsRpcError(cause, "Failed to list hub proposals")),
  );
}

/**
 * Mates RPCs other than the event stream (BOTN-S06). Anything that changes what the mates are
 * or may do on this machine is owner-only: settings (which hold "control without asking"),
 * creating and editing mates, removing one, merging, updating a task branch, applying a task to
 * the local checkout, adding an approval rule, and card answers that create mates or run
 * `git init`. A paired `client` or `peer` session may still read, chat and stop: stopping,
 * reactions, read marks, cancelling a delegation and removing a rule only take power away.
 * `ensureMain` stays open because the Mates screen calls it on open; it only creates SynMate
 * once with fixed defaults.
 */
export function makeMatesRpcHandlers(
  mateService: MateServiceShape | undefined,
  peerMateCardKindLookup?: PeerMateCardKindLookup,
) {
  const withMates = <A>(
    use: (mates: MateServiceShape) => Effect.Effect<A, unknown>,
    fallbackMessage: string,
  ) =>
    (mateService
      ? use(mateService)
      : Effect.fail(
          new MateServiceError({ message: MATES_UNAVAILABLE_MESSAGE, code: "unavailable" }),
        )
    ).pipe(Effect.mapError((cause) => toWsRpcError(cause, fallbackMessage)));
  const ownerOnly = <A>(
    use: (mates: MateServiceShape) => Effect.Effect<A, unknown>,
    fallbackMessage: string,
  ) => requireOwnerRole.pipe(Effect.andThen(withMates(use, fallbackMessage)));

  return {
    [WS_METHODS.matesList]: () => withMates((mates) => mates.snapshot(), "Failed to load mates"),
    [WS_METHODS.matesEnsureMain]: (input: MatesEnsureMainInput) =>
      withMates((mates) => mates.ensureMain(input), "Failed to set up Mates"),
    [WS_METHODS.matesCreate]: (input: MatesCreateInput) =>
      ownerOnly((mates) => mates.create(input), "Failed to create the mate"),
    [WS_METHODS.matesUpdate]: (input: MatesUpdateInput) =>
      ownerOnly((mates) => mates.update(input), "Failed to update the mate"),
    // A mate is a Hub: removing it deletes that Hub (as `projectAgentDeleteGroup`).
    [WS_METHODS.matesRemove]: (input: MatesRemoveInput) =>
      ownerOnly((mates) => mates.remove(input), "Failed to remove the mate"),
    [WS_METHODS.matesUpdateSettings]: (input: MatesUpdateSettingsInput) =>
      ownerOnly((mates) => mates.updateSettings(input), "Failed to save Mates settings"),
    // A paired computer answers only delegation cards (BOTN-D08); the rest is management.
    [WS_METHODS.matesCardAction]: (input: MatesCardActionInput) =>
      isOwnerOnlyMatesCardOption(input.optionId)
        ? ownerOnly((mates) => mates.cardAction(input), "Failed to answer the card")
        : requirePeerMateCardActionAllowed(input, peerMateCardKindLookup).pipe(
            Effect.andThen(
              withMates((mates) => mates.cardAction(input), "Failed to answer the card"),
            ),
          ),
    [WS_METHODS.matesSuggest]: (input: MatesSuggestInput) =>
      withMates((mates) => mates.suggest(input), "Failed to suggest mates"),
    [WS_METHODS.matesCancelDelegation]: (input: MatesCancelDelegationInput) =>
      withMates((mates) => mates.cancelDelegation(input), "Failed to stop the delegation"),
    [WS_METHODS.matesMergeProof]: (input: MatesMergeProofInput) =>
      withMates((mates) => mates.mergeProof(input), "Failed to check the merge proof"),
    // Merging is the user's decision: only the owner session may press Merge.
    [WS_METHODS.matesMerge]: (input: MatesMergeInput) =>
      ownerOnly((mates) => mates.merge(input), "Failed to merge"),
    [WS_METHODS.matesUpdateBranch]: (input: MatesUpdateBranchInput) =>
      ownerOnly((mates) => mates.updateBranch(input), "Failed to update the branch"),
    // Applying runs `git merge` of the task branch into the local checkout.
    [WS_METHODS.matesApplyLocal]: (input: MatesApplyLocalInput) =>
      ownerOnly((mates) => mates.applyLocal(input), "Failed to apply the task locally"),
    [WS_METHODS.matesStopAll]: (input: MatesStopAllInput) =>
      withMates((mates) => mates.stopAll(input), "Failed to stop the mates"),
    [WS_METHODS.matesReact]: (input: MatesReactInput) =>
      withMates((mates) => mates.react(input), "Failed to save the reaction"),
    [WS_METHODS.matesMarkRead]: (input: MatesMarkReadInput) =>
      withMates((mates) => mates.markRead(input), "Failed to update the read mark"),
    // A rule approves commands without asking: only the owner session may make one.
    [WS_METHODS.matesAddRule]: (input: MatesAddRuleInput) =>
      ownerOnly((mates) => mates.addRule(input), "Failed to add the rule"),
    [WS_METHODS.matesRemoveRule]: (input: MatesRemoveRuleInput) =>
      withMates((mates) => mates.removeRule(input), "Failed to remove the rule"),
  };
}

const hostedWorkspaceUnavailable = () =>
  new WsRpcError({ message: "Workspace access is unavailable.", retryable: false });

/**
 * Authorizes a paired remote device to read one hosted workspace connector.
 * The device may only use the existing HTTP connector whose origin matches the
 * shared `hostedWorkspaceUrl` and whose path is `/mcp`. Returns the reading
 * principal; every refusal is the same opaque error, without the connector URL.
 */
export function requireConfiguredHostedConnector(
  connectorId: string,
  settings: Pick<ServerSettingsShape, "getSettings">,
  connectors: Pick<McpConnectorsShape, "enabled" | "list">,
): Effect.Effect<ManagedAttachmentPrincipal, WsRpcError> {
  return Effect.gen(function* () {
    // This identity comes only from a server-issued paired-device lease.
    const principal = yield* CurrentManagedAttachmentPrincipal;
    if (principal.ownerKind !== "session" || !principal.ownerId.startsWith("remote-device:"))
      return yield* Effect.fail(hostedWorkspaceUnavailable());
    if (!connectors.enabled) return yield* Effect.fail(hostedWorkspaceUnavailable());
    const configured = (yield* settings.getSettings).hostedWorkspaceUrl;
    const origin = configured ? normalizeHostedWorkspaceOrigin(configured) : null;
    if (!origin) return yield* Effect.fail(hostedWorkspaceUnavailable());
    const connector = (yield* connectors.list()).find((entry) => entry.connectorId === connectorId);
    if (!connector || connector.transport === "stdio")
      return yield* Effect.fail(hostedWorkspaceUnavailable());
    let endpoint: URL;
    try {
      endpoint = new URL(connector.url);
    } catch {
      return yield* Effect.fail(hostedWorkspaceUnavailable());
    }
    if (
      endpoint.origin !== origin ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname.replace(/\/$/, "") !== "/mcp"
    ) {
      return yield* Effect.fail(hostedWorkspaceUnavailable());
    }
    return principal;
  }).pipe(Effect.mapError(hostedWorkspaceUnavailable));
}

export function readConfiguredHostedWorkspace(
  connectorId: string,
  settings: Pick<ServerSettingsShape, "getSettings">,
  connectors: Pick<McpConnectorsShape, "enabled" | "list" | "readHostedWorkspace">,
): Effect.Effect<HostedWorkspaceOverview, WsRpcError> {
  return requireConfiguredHostedConnector(connectorId, settings, connectors).pipe(
    Effect.andThen(() => connectors.readHostedWorkspace(connectorId)),
    Effect.mapError(hostedWorkspaceUnavailable),
  );
}

/** The only views `server.readHostedBots` serves; all of them are reads. */
const HOSTED_BOTS_READ_VIEWS: ReadonlySet<string> = new Set([
  "overview",
  "conversation",
  "wikiList",
  "wikiPage",
  "synaraThreads",
]);

/** Upper bound for the Bots screen's "Synara threads" list (BOT-63). */
export const HOSTED_BOTS_SYNARA_THREADS_LIMIT = 50;

/** Fixed owner-facing messages; connector URLs and tokens never reach the client. */
function hostedBotsReadError(cause: unknown): WsRpcError {
  const code = cause instanceof McpConnectorError ? cause.code : undefined;
  if (code === "hosted_read_timeout") {
    return new WsRpcError({
      message: "The workspace did not answer in time.",
      code,
      retryable: true,
    });
  }
  if (code === "hosted_invalid_id") {
    return new WsRpcError({ message: "Choose a valid workspace item.", code, retryable: false });
  }
  return new WsRpcError({ message: "Could not read the workspace.", retryable: false });
}

/**
 * `server.readHostedBots`: the owner reads any connector it names; a paired
 * remote device reads only the configured workspace connector. Reads go
 * through the per-principal cache in the connectors service.
 */
export function readHostedBotsForSession(
  input: HostedBotsReadInput,
  isOwner: boolean,
  settings: Pick<ServerSettingsShape, "getSettings">,
  connectors: Pick<McpConnectorsShape, "enabled" | "list" | "readHostedBots">,
  externalMcp: Pick<ExternalMcpServiceShape, "listIntegrationThreads">,
): Effect.Effect<HostedBotsReadResult, WsRpcError> {
  return Effect.gen(function* () {
    if (!HOSTED_BOTS_READ_VIEWS.has(input.view)) {
      return yield* Effect.fail(
        isOwner
          ? new WsRpcError({ message: "This workspace view is not available.", retryable: false })
          : hostedWorkspaceUnavailable(),
      );
    }
    if (input.view === "synaraThreads") {
      // Synara's own records, not a connector read; a remote device still has to
      // name the configured workspace connector before it sees them.
      if (!isOwner) {
        yield* requireConfiguredHostedConnector(input.connectorId, settings, connectors);
      }
      const data = yield* externalMcp
        .listIntegrationThreads({ limit: HOSTED_BOTS_SYNARA_THREADS_LIMIT })
        .pipe(
          Effect.mapError((cause) =>
            isOwner ? hostedBotsReadError(cause) : hostedWorkspaceUnavailable(),
          ),
        );
      return { view: "synaraThreads", data };
    }
    if (isOwner) {
      const principal = yield* CurrentManagedAttachmentPrincipal;
      return yield* connectors
        .readHostedBots(input, principal)
        .pipe(Effect.mapError(hostedBotsReadError));
    }
    const principal = yield* requireConfiguredHostedConnector(
      input.connectorId,
      settings,
      connectors,
    );
    return yield* connectors
      .readHostedBots(input, principal)
      .pipe(Effect.mapError(hostedWorkspaceUnavailable));
  });
}

export function updateServerSettingsForSession(
  input: ServerUpdateSettingsInput,
  settings: Pick<ServerSettingsShape, "updateSettingsView">,
) {
  return Effect.gen(function* () {
    // Only owners may authorize installs or resume automatic installation
    // through the update-check switch, import providers or share CLI history.
    if (
      input.hostedWorkspaceUrl !== undefined ||
      input.externalCliSessionsEnabled !== undefined ||
      input.autoUpdateProviderClis !== undefined ||
      input.enableProviderUpdateChecks !== undefined ||
      input.legacyProviders !== undefined ||
      input.legacyProviderInstances !== undefined
    ) {
      yield* requireWsOwnerSession;
    }
    return yield* settings.updateSettingsView(input);
  });
}

const MAX_DIAGNOSTIC_CHILD_PROCESSES = 80;
const MAX_DIAGNOSTIC_ARGS_CHARS = 500;

// Bounded window a thread subscription waits for the projector to commit the
// thread's detail read model before failing with THREAD_SNAPSHOT_NOT_FOUND.
// Covers subscribe-vs-projection races on freshly created threads; a thread
// that truly does not exist still fails, just this much later.
const THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_TIMEOUT_MS = 5_000;
const THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_INITIAL_POLL_MS = 100;
const THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_MAX_POLL_MS = 1_000;

// Optional device, computer, project-agent and decision groups are served on the
// same socket: one connection, one admission middleware, one exhaustive
// handler map.
const AdmittedWsFeatureRpcGroup = WsFeatureRpcGroup.merge(WsDeviceRpcGroup)
  .merge(WsComputerRpcGroup)
  .merge(WsProjectAgentRpcGroup)
  .merge(WsDecisionRpcGroup)
  .merge(WsExternalCliSessionRpcGroup)
  .merge(WsSecretRequestRpcGroup)
  .merge(WsPeersRpcGroup)
  .merge(WsMatesRpcGroup)
  .merge(WsInboxRecapsRpcGroup)
  .middleware(WsRequestAdmissionMiddleware);

// Relative subdirectories scaffolded under a freshly created chat container workspace root.
// The Studio layout lives in studioWorkspaceScaffold.ts alongside its instruction files.
const CHAT_WORKSPACE_SUBDIRECTORIES = ["work", "outputs"] as const;

interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssBytes: number;
  readonly virtualSizeBytes: number;
  readonly command: string;
  readonly args: string;
}

function redactAndTruncateProcessArgs(args: string): string {
  const redacted = redactSensitiveProcessArgs(args, {
    truncateSensitiveEnvironmentRemainder: true,
  });
  return redacted.length > MAX_DIAGNOSTIC_ARGS_CHARS
    ? `${redacted.slice(0, Math.max(0, MAX_DIAGNOSTIC_ARGS_CHARS - 15))}... [truncated]`
    : redacted;
}

function parseProcessTable(output: string): ProcessTableRow[] {
  const rows: ProcessTableRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
    if (!match) {
      continue;
    }
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssBytes: Number(match[3]) * 1024,
      virtualSizeBytes: Number(match[4]) * 1024,
      command: match[5] ?? "",
      args: redactAndTruncateProcessArgs(match[6] ?? ""),
    });
  }
  return rows;
}

function collectDescendantProcesses(
  rows: readonly ProcessTableRow[],
  rootPid: number,
): ProcessTableRow[] {
  const childrenByParent = new Map<number, ProcessTableRow[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row);
    childrenByParent.set(row.ppid, children);
  }

  const descendants: ProcessTableRow[] = [];
  const stack = [...(childrenByParent.get(rootPid) ?? [])];
  while (stack.length > 0) {
    const row = stack.pop()!;
    descendants.push(row);
    stack.push(...(childrenByParent.get(row.pid) ?? []));
  }
  return descendants.toSorted((left, right) => right.rssBytes - left.rssBytes);
}

function readDescendantProcesses(rootPid: number): Promise<ProcessTableRow[]> {
  if (process.platform === "win32") {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid=,rss=,vsz=,comm=,args="],
      { maxBuffer: 2 * 1024 * 1024 },
      (_error, stdout) => {
        resolve(collectDescendantProcesses(parseProcessTable(stdout), rootPid));
      },
    );
  });
}

export function toWsRpcError(cause: unknown, fallbackMessage: string) {
  if (Schema.is(WsRpcError)(cause)) {
    return cause;
  }
  if (cause instanceof ProviderDeliveryRecoveryError) {
    return new WsRpcError({
      message: cause.message,
      code:
        cause.reason === "stop-required"
          ? "PROVIDER_DELIVERY_STOP_REQUIRED"
          : "PROVIDER_DELIVERY_STOP_UNCONFIRMED",
      retryable: false,
      cause,
    });
  }
  if (
    cause instanceof OrchestrationCommandInvariantError ||
    cause instanceof OrchestrationCommandPreviouslyRejectedError
  ) {
    return new WsRpcError({
      message: cause.message,
      code: "ORCHESTRATION_COMMAND_REJECTED",
      retryable: false,
      cause,
    });
  }
  // Mates and chat recaps gates: hosts without them refuse with FEATURE_UNAVAILABLE; Stable
  // without Alto refuses with SUBSCRIPTION_REQUIRED. Both are non-retryable terminal admission codes.
  if (cause instanceof MateServiceError && cause.code === "unavailable") {
    return new WsRpcError({
      message: cause.message,
      code: "FEATURE_UNAVAILABLE",
      retryable: false,
      cause,
    });
  }
  if (cause instanceof ChatRecapServiceError && cause.code === "unavailable") {
    return new WsRpcError({
      message: cause.message,
      code: "FEATURE_UNAVAILABLE",
      retryable: false,
      cause,
    });
  }
  if (cause instanceof MateServiceError || cause instanceof ChatRecapServiceError) {
    const { code, message } = cause;
    if (
      code === "subscription-required" ||
      code === "sign-in-required" ||
      code === "billing-pending" ||
      code === "billing-unavailable"
    ) {
      return new WsRpcError({
        message,
        code: ALTO_ACCESS_ERROR_CODES[code],
        retryable: code === "billing-pending" || code === "billing-unavailable",
        cause,
      });
    }
  }
  // Missing projector cursors make the snapshot fence underivable. Mark the
  // failure non-retryable with its own code so clients surface a diagnosable
  // fault instead of restarting the stream into the same condition forever.
  if (Schema.is(ProjectionStateIncompleteError)(cause)) {
    return new WsRpcError({
      message: cause.message,
      code: "ORCHESTRATION_PROJECTION_STATE_INCOMPLETE",
      retryable: false,
      cause,
    });
  }
  return new WsRpcError({
    message: cause instanceof Error && cause.message.length > 0 ? cause.message : fallbackMessage,
    cause,
  });
}

// A bare `Effect.tryPromise` would replace this message with Effect's generic
// "An error occurred in Effect.tryPromise", so carry the directory signal and
// the original failure through the RPC boundary.
function toLocalPreviewGrantError(cause: unknown) {
  if (cause instanceof LocalPreviewPathIsDirectoryError) {
    return new WsRpcError({
      message: cause.message,
      code: LOCAL_PREVIEW_PATH_IS_DIRECTORY_CODE,
      retryable: false,
    });
  }
  return cause instanceof Error ? cause : new Error("Failed to create local file preview grant");
}

// Process-wide so a subscriber's restart chain survives its own reconnects
// (the client id is stable across a socket reconnect), but keyed per
// subscriber inside the tracker — see makeResnapshotEscalationTracker.
const resnapshotEscalationTracker = makeResnapshotEscalationTracker();

// Legacy/native callers may pin a text-generation model via the model-only
// `textGenerationModel` field. Downstream routing prefers a model selection
// over the raw model, so the global settings selection must only be injected
// when the caller supplied neither — injecting it alongside an explicit model
// would silently reroute the request to the globally configured model.
function resolveTextGenerationRouting(
  settings: ServerSettings,
  input: {
    readonly textGenerationModel?: string | undefined;
    readonly textGenerationModelSelection?: ModelSelection | undefined;
    readonly providerOptions?: ProviderStartOptions | undefined;
  },
): {
  readonly model: string;
  readonly modelSelection: ModelSelection | undefined;
  readonly providerOptions: ProviderStartOptions | undefined;
} {
  const explicitModel = input.textGenerationModel?.trim();
  if (!input.textGenerationModelSelection && explicitModel) {
    return {
      model: explicitModel,
      modelSelection: undefined,
      providerOptions: input.providerOptions,
    };
  }
  const modelSelection =
    input.textGenerationModelSelection ?? settings.textGenerationModelSelection;
  const instance = resolveProviderInstance(settings, {
    provider: modelSelection.provider,
    instanceId: resolveModelSelectionInstanceId(modelSelection),
  });
  return {
    model: explicitModel || modelSelection.model,
    modelSelection,
    providerOptions: mergeProviderStartOptions(
      input.providerOptions,
      instance ? providerStartOptionsFromInstance(instance) : undefined,
    ),
  };
}

// Must mirror the cases of toShellStreamEvent: events rejected here are dropped
// before the live-UI buffer so the sliding window only holds events that can
// actually project to a shell update.
function isShellRelevantEvent(event: OrchestrationEvent): boolean {
  return (
    event.type === "space.created" ||
    event.type === "space.meta-updated" ||
    event.type === "space.order-updated" ||
    event.type === "space.deleted" ||
    event.type === "project.created" ||
    event.type === "project.meta-updated" ||
    event.type === "project.deleted" ||
    event.type === "thread.deleted" ||
    (event.aggregateKind === "thread" && shouldPublishThreadShellForEvent(event))
  );
}

type WsRpcs = RpcGroup.Rpcs<typeof AdmittedWsFeatureRpcGroup>;

// Services one handler's result still needs, with RpcGroup.HandlerServices'
// rules: stream results (Stream, or Effect of a Dequeue) drop Scope.
type WsRpcHandlerResultServices<Out> =
  Out extends Rpc.Wrapper<infer Inner>
    ? WsRpcHandlerResultServices<Inner>
    : Out extends Stream.Stream<infer _A, infer _E, infer R>
      ? Exclude<R, Scope.Scope>
      : Out extends Effect.Effect<Queue.Dequeue<infer _A, infer _E>, infer _EX, infer R>
        ? Exclude<R, Scope.Scope>
        : Out extends Effect.Effect<infer _A, infer _E, infer R>
          ? R
          : never;

type WsRpcHandlersServices<Handlers> = {
  [K in keyof Handlers]: Handlers[K] extends (...args: never) => infer Out
    ? WsRpcHandlerResultServices<Out>
    : never;
}[keyof Handlers];

// Same runtime call as AdmittedWsFeatureRpcGroup.toLayer. Its inferred
// RpcGroup.HandlersServices scans the whole RPC union once per tag, which is
// quadratic and exceeds TypeScript's instantiation limit (TS2589) for this
// group. The admission middleware provides and requires no services, so the
// per-handler result services above are the same requirement, computed linearly.
const toWsRpcHandlersLayer = <Handlers extends RpcGroup.HandlersFrom<WsRpcs>, EX, RX>(
  build: Effect.Effect<Handlers, EX, RX>,
): Layer.Layer<
  Rpc.ToHandler<WsRpcs>,
  EX,
  Exclude<RX, Scope.Scope> | WsRpcHandlersServices<Handlers>
> =>
  AdmittedWsFeatureRpcGroup.toLayer(build) as unknown as Layer.Layer<
    Rpc.ToHandler<WsRpcs>,
    EX,
    Exclude<RX, Scope.Scope> | WsRpcHandlersServices<Handlers>
  >;

const makeWsRpcHandlersLayer = () =>
  toWsRpcHandlersLayer(
    Effect.gen(function* () {
      const checkpointDiffQuery = yield* CheckpointDiffQuery;
      const automationService = yield* AutomationService;
      const todoService = yield* TodoService;
      const projectAgentService = yield* ProjectAgentService;
      const projectAgentRepository = yield* ProjectAgentRepository;
      // Mates (Beta). Optional so hosts and tests built without it answer "unavailable".
      const mateService = Option.getOrUndefined(yield* Effect.serviceOption(MateService));
      // Inbox chat recaps. Optional for the same reason; the service refuses Stable without Alto.
      const chatRecapService = Option.getOrUndefined(yield* Effect.serviceOption(ChatRecapService));
      const chatRecapsUnavailable = () =>
        new ChatRecapServiceError({
          message: CHAT_RECAPS_UNAVAILABLE_MESSAGE,
          code: "unavailable",
        });
      const withChatRecaps = <A>(
        use: (recaps: ChatRecapServiceShape) => Effect.Effect<A, unknown>,
      ) => (chatRecapService ? use(chatRecapService) : Effect.fail(chatRecapsUnavailable()));
      const config = yield* ServerConfig;
      // Lazily load the editor language service chunk on first editorIntelligence RPC (~16 ms saved on boot).
      let editorLanguagesDisposed = false;
      let editorLanguagesInstance: EditorLanguageService | null = null;
      let editorLanguagesPromise: Promise<EditorLanguageService> | null = null;
      const getEditorLanguages = (): Promise<EditorLanguageService> => {
        if (editorLanguagesInstance) {
          return Promise.resolve(editorLanguagesInstance);
        }
        editorLanguagesPromise ??= import("./editor/languageService").then(
          ({ EditorLanguageService: EditorLanguageServiceCtor }) => {
            const service = new EditorLanguageServiceCtor();
            if (editorLanguagesDisposed) {
              service.dispose();
              throw new Error("Language service has been disposed.");
            }
            editorLanguagesInstance = service;
            return service;
          },
        );
        return editorLanguagesPromise;
      };
      const editorDebug = new EditorDebugService(config.stateDir);
      yield* Effect.addFinalizer(() => Effect.promise(() => editorDebug.dispose()));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          editorLanguagesDisposed = true;
          editorLanguagesInstance?.dispose();
          editorLanguagesInstance = null;
        }),
      );
      const devServerManager = yield* DevServerManager;
      const fileSystem = yield* FileSystem.FileSystem;
      const managedAttachments = yield* ManagedAttachmentRepository;
      const externalMcp = yield* ExternalMcpService;
      const mcpConnectors = yield* McpConnectors;
      const git = yield* GitCore;
      const github = yield* GitHubCli;
      const gitManager = yield* GitManager;
      const gitStatusBroadcaster = yield* GitStatusBroadcaster;
      const keybindings = yield* Keybindings;
      const mindService = yield* MindService;
      const open = yield* Open;
      const orchestrationEngine = yield* OrchestrationEngineService;
      const gateway = Option.getOrUndefined(yield* Effect.serviceOption(AgentGateway));
      // Peer approval answers are checked against the durable row (DEV-27); absent → refused.
      const pendingInteractions = Option.getOrUndefined(
        yield* Effect.serviceOption(ProjectionPendingInteractionRepository),
      );
      const providerCommandReactor = yield* ProviderCommandReactor;
      const sidechatExpiryReactor = yield* SidechatExpiryReactor;
      const path = yield* Path.Path;
      const pullRequests = yield* PullRequestService;
      const pullRequestAutoFix = yield* PullRequestAutoFixService;
      const composerPrediction = yield* ComposerPredictionService;
      const githubInbox = yield* GitHubInboxService;
      const profileStatsQuery = yield* ProfileStatsQuery;
      const recapStatsQuery = yield* RecapStatsQuery;
      const usageAnalyticsQuery = yield* UsageAnalyticsQuery;
      const threadSearchQuery = yield* ThreadSearchQuery;
      const projectionReadModelQuery = yield* ProjectionSnapshotQuery;
      const peerMateCardKindLookup = makePeerMateCardKindLookup(
        projectionReadModelQuery.getThreadDetailById,
      );
      const peerThreadRuntimeMode = makePeerThreadRuntimeModeLookup((threadId) =>
        projectionReadModelQuery.getThreadShellById(threadId),
      );
      const lifecycleEvents = yield* ServerLifecycleEvents;
      const runtimeStartup = yield* ServerRuntimeStartup;
      const serverEnvironment = yield* ServerEnvironment;
      const queuedTurnPromotions = yield* QueuedTurnPromotionRepository;
      const automationRepository = yield* AutomationRepository;
      const serverSettings = yield* ServerSettingsService;
      const sqlClient = yield* SqlClient.SqlClient;
      const providerAdapterRegistry = yield* ProviderAdapterRegistry;
      const providerDiscoveryService = yield* ProviderDiscoveryService;
      const providerHealth = yield* ProviderHealth;
      const providerService = yield* ProviderService;
      const providerSessionDirectory = yield* ProviderSessionDirectory;
      const desktopUpdates = makeDesktopUpdateRpcHandlers(
        Effect.gen(function* () {
          const [sessions, model, queued, servers, automations] = yield* Effect.all(
            [
              providerService.listSessions(),
              orchestrationEngine.getReadModel(),
              queuedTurnPromotions.listPendingThreadIds,
              devServerManager.list,
              // UI history is capped and hides archived definitions; recovery queries all admitted runs.
              automationRepository.listRecoverableRuns({ limit: 1 }),
            ],
            { concurrency: "unbounded" },
          );
          return yield* readDesktopUpdateActiveWork({
            threads: model.threads,
            queuedThreadIds: queued,
            hasOtherWork: servers.servers.length > 0 || automations.length > 0,
            providerWork: hasDesktopUpdateProviderWork(
              sessions,
              model.threads.map((thread) => thread.id),
              providerService.hasLiveRuntimeTasks,
              providerService.listRetainedSessions,
            ),
          });
        }),
        providerHealth.getStatuses.pipe(Effect.flatMap(projectProviderStatusesForWsSession)),
        // Same gated path as the prepareQuitResume RPC, so startup's record claim cannot interleave.
        (request) =>
          runtimeStartup.enqueueCommand(
            prepareQuitResume({
              request: {
                threadIds: [...request.threadIds],
                continuationPrompt: request.continuationPrompt,
              },
              recordPath: config.quitResumeStatePath,
              getReadModel: orchestrationEngine.getReadModel,
              dispatch: dispatchOrchestrationCommand,
              // UPD-18: resuming this record counts toward the restart-continuation cap.
              recordIdPrefix: UPDATE_RESUME_RECORD_ID_PREFIX,
            }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
          ),
        // config.dbPath is this flavor's own database; no other data home is touched.
        {
          preflight: assertPreUpdateBackupSpace(config.dbPath).pipe(
            Effect.provideService(SqlClient.SqlClient, sqlClient),
          ),
          create: (targetVersion) =>
            createPreUpdateBackup(config.dbPath, targetVersion).pipe(
              Effect.provideService(SqlClient.SqlClient, sqlClient),
            ),
        },
        serverSettings.getSettings.pipe(
          Effect.map((settings) => settings.continueThreadsAfterRestart),
        ),
      );
      const agentGateway = Option.getOrUndefined(yield* Effect.serviceOption(AgentGateway));
      // A draft is prewarmed only while the server has no thread for it; a chat
      // that exists starts through its own binding.
      const prewarmDraftThread = (threadId: ThreadId, draft: ProviderPrewarmDraft | null) =>
        Effect.gen(function* () {
          if (draft === null) {
            yield* providerService.releaseDraftPrewarm?.(threadId) ?? Effect.void;
            return false;
          }
          if (!providerService.prewarmDraftSession) return false;
          const [thread, project, settings] = yield* Effect.all([
            projectionReadModelQuery.getThreadShellById(threadId),
            projectionReadModelQuery.getProjectShellById(draft.projectId),
            serverSettings.getSettings,
          ]);
          const startInput = Option.isSome(thread)
            ? undefined
            : draftSessionStartInput({
                threadId,
                draft,
                settings,
                project: Option.getOrUndefined(project),
              });
          if (startInput === undefined) {
            yield* providerService.releaseDraftPrewarm?.(threadId) ?? Effect.void;
            return false;
          }
          return yield* providerService.prewarmDraftSession(threadId, startInput);
        });

      const externalCliSessions: ExternalCliSessionsDeps = {
        isEnabled: serverSettings.getSettings.pipe(
          Effect.map((settings) => settings.externalCliSessionsEnabled),
        ),
        ownedSessionIds: providerSessionDirectory
          .listBindings()
          .pipe(Effect.map(ownedSessionIdsFromBindings)),
        scanner: makeExternalCliSessionScanner(defaultTranscriptRoots(config.homeDir)),
      };

      // A stopped runtime restarts with the origin its next turn would send. Only
      // the server's project record names a worktree thread's main checkout.
      const prewarmExistingThread = (threadId: ThreadId) =>
        Effect.gen(function* () {
          if (!providerService.prewarmSession) return false;
          const thread = Option.getOrUndefined(
            yield* projectionReadModelQuery
              .getThreadShellById(threadId)
              .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
          );
          const inWorktree =
            thread !== undefined &&
            resolveThreadWorkspaceState({
              envMode: thread.envMode,
              worktreePath: thread.worktreePath,
            }) === "worktree-ready";
          const project = inWorktree
            ? Option.getOrUndefined(
                yield* projectionReadModelQuery
                  .getProjectShellById(thread.projectId)
                  .pipe(Effect.catch(() => Effect.succeed(Option.none()))),
              )
            : undefined;
          return yield* providerService.prewarmSession({
            threadId,
            ...(project?.workspaceRoot ? { projectRoot: project.workspaceRoot } : {}),
          });
        });

      const keepAwake = yield* KeepAwakeService;
      const terminalManager = yield* TerminalManager;
      const storageManagement = makeStorageManagement({
        config,
        git,
        snapshotQuery: projectionReadModelQuery,
        isWorktreeInUse: (worktreePath, threadIds) =>
          Effect.gen(function* () {
            // Old embedders without terminal inspection cannot prove a checkout is idle.
            if (!terminalManager.listOpenWorkspaces) return true;
            const [sessions, retained, terminals, servers, queued, snapshot] = yield* Effect.all(
              [
                providerService.listSessions(),
                providerService.listRetainedSessions?.() ?? Effect.succeed([]),
                terminalManager.listOpenWorkspaces,
                devServerManager.list,
                queuedTurnPromotions.listPendingThreadIds,
                projectionReadModelQuery.getShellSnapshot(),
              ],
              { concurrency: "unbounded" },
            );
            const owners = new Set(threadIds);
            const busyCwd = Effect.fn(function* (cwd: string | undefined) {
              if (!cwd) return false;
              const canonical = yield* realpathNearestExisting(cwd);
              return isPathInside(worktreePath, canonical);
            });
            for (const session of [...sessions, ...retained]) {
              if (owners.has(session.threadId) || (yield* busyCwd(session.cwd))) return true;
            }
            for (const terminal of terminals) {
              if (owners.has(terminal.threadId) || (yield* busyCwd(terminal.cwd))) return true;
            }
            for (const server of servers.servers) {
              if (yield* busyCwd(server.cwd)) return true;
            }
            if (queued.some((threadId) => owners.has(threadId))) return true;
            for (const thread of snapshot.threads) {
              if (!owners.has(thread.id)) continue;
              if (thread.session && thread.session.status !== "stopped") return true;
              if (
                thread.latestTurn?.state === "running" ||
                thread.hasPendingApprovals ||
                thread.hasPendingUserInput
              )
                return true;
              if (
                providerService.hasLiveRuntimeTasks &&
                (yield* providerService.hasLiveRuntimeTasks({ threadId: thread.id }))
              )
                return true;
            }
            return false;
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))),
          ),
      });
      const textGeneration = yield* TextGeneration;
      const workspaceEntries = yield* WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem;
      const threadDiagnostics = yield* ThreadDiagnosticsQuery;
      const remoteSessions = yield* RemoteSessionRegistryService;
      const eventStore = yield* OrchestrationEventStore;
      const providerRuntimeEvents = yield* ProviderRuntimeEventRepository;
      const readOwnerThreadDiagnostics = makeOwnerThreadDiagnosticReader({
        eventStore,
        providerRuntimeEvents,
        requireThreadShell: (threadId) =>
          projectionReadModelQuery.getThreadShellById(ThreadId.makeUnsafe(threadId)).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(new Error("Thread was not found.")),
                onSome: Effect.succeed,
              }),
            ),
          ),
      });
      // Optional so route-level tests and non-macOS builds can mount the RPC
      // group without a device engine; the handlers below then refuse cleanly
      // with the same unsupported-platform answer the backend would give.
      const deviceService = Option.getOrUndefined(yield* Effect.serviceOption(DeviceService));
      // One per server, not per connection: it owns the credential file, and
      // the pending sign-in attempts it tracks have to outlive the WebSocket
      // that started them so a reconnecting client can still complete one.
      const accountSession = createAccountSession({
        baseDir: config.baseDir,
        ...(config.devUrl ? { devUrl: config.devUrl } : {}),
      });
      const computerService = Option.getOrUndefined(yield* Effect.serviceOption(ComputerService));
      const connectionSessions = yield* WsConnectionSessions;
      const computerInterests = new ComputerEventInterests(connectionSessions.onClose);
      const computerHandlers = makeWsComputerHandlers(
        computerService,
        Option.getOrUndefined(yield* Effect.serviceOption(AgentGatewaySessionRegistry)),
      );
      const runGitAction = yield* makeGitActionRunner((input, publish) =>
        Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings;
          const routing = resolveTextGenerationRouting(settings, input);
          const result = yield* gitManager.runStackedAction(
            {
              ...input,
              ...(routing.modelSelection
                ? { textGenerationModelSelection: routing.modelSelection }
                : {}),
              ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
            },
            { actionId: input.actionId, progressReporter: { publish } },
          );
          yield* input.threadId !== undefined
            ? linkGitActionPullRequestInBackground(input.threadId, input.cwd, result)
            : refreshGitStatusInBackground(input.cwd);
        }).pipe(
          Effect.catchCause((cause) => Effect.fail(toWsRpcError(cause, "Git action failed"))),
        ),
      );
      const githubProjectProvisioner = yield* makeGitHubProjectProvisioner({
        homeDir: config.homeDir,
        fileSystem,
        path,
        git,
        github,
      });
      const streamAdmission = yield* makeWsStreamAdmission({
        recordRejection: (incident) =>
          threadDiagnostics
            .recordOperationalDiagnostic({
              ...(incident.threadId ? { threadId: incident.threadId } : {}),
              source: "server",
              kind: "ws.stream-admission-rejected",
              severity: "warning",
              code: incident.errorCode,
              detail: {
                reason: incident.reason,
                active: incident.active,
                activeThreads: incident.activeThreads,
                streamLimit: MAX_STREAMS_PER_RPC_CLIENT,
                threadLimit: MAX_THREAD_STREAMS_PER_RPC_CLIENT,
              },
              occurredAt: new Date().toISOString(),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Failed to persist streaming RPC rejection diagnostic.", {
                  error: String(error),
                }),
              ),
            ),
      });
      const trackSidechatVisibility =
        (threadId: ThreadId) =>
        <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
          Stream.unwrap(
            Effect.acquireRelease(sidechatExpiryReactor.viewStarted(threadId), () =>
              sidechatExpiryReactor.viewEnded(threadId),
            ).pipe(Effect.as(stream)),
          );
      const recordThreadStreamOverflow = (threadId: string, report: LiveUiStreamDropReport) =>
        threadDiagnostics
          .recordOperationalDiagnostic({
            threadId,
            source: "server",
            kind: "ws.thread-stream-overflow",
            severity: "warning",
            code: ORCHESTRATION_STREAM_OVERFLOW_CODE,
            detail: {
              label: report.label,
              capacity: report.capacity,
              retainedSerializedBytes: report.retainedSerializedBytes ?? null,
              maxSerializedBytes: report.maxSerializedBytes ?? null,
              retryable: true,
            },
            occurredAt: new Date().toISOString(),
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to persist thread stream overflow diagnostic.", {
                error: String(error),
              }),
            ),
          );
      const recordThreadResnapshotRequired = (
        threadId: string,
        report: {
          readonly snapshotSequence: number;
          readonly highWaterSequence: number;
          readonly replayCount: number;
          readonly replayLimit: number;
        },
      ) =>
        threadDiagnostics
          .recordOperationalDiagnostic({
            threadId,
            source: "server",
            kind: "ws.thread-stream-resnapshot-required",
            severity: "warning",
            code: "ORCHESTRATION_RESNAPSHOT_REQUIRED",
            detail: {
              snapshotSequence: report.snapshotSequence,
              highWaterSequence: report.highWaterSequence,
              replayCount: report.replayCount,
              replayLimit: report.replayLimit,
            },
            occurredAt: new Date().toISOString(),
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to persist thread resnapshot diagnostic.", {
                error: String(error),
              }),
            ),
          );

      // A thread subscription can race the projector: the client subscribes the
      // moment a create/turn RPC resolves, while the detail read model commits
      // asynchronously behind the journal. Failing straight away with
      // THREAD_SNAPSHOT_NOT_FOUND tears the stream down for a thread the server
      // is actively running. Waiting here is safe because the cursor-safe
      // stream attaches its live tap before evaluating the snapshot effect, so
      // no event that commits during the wait is lost.
      const loadThreadDetailSnapshotWithBootstrapWait = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const immediate = yield* projectionReadModelQuery.getThreadDetailSnapshotById(threadId);
          if (Option.isSome(immediate)) {
            return immediate;
          }
          const deadline = Date.now() + THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_TIMEOUT_MS;
          const wake = yield* Queue.sliding<void>(1);
          const domainEventSubscription = orchestrationEngine.subscribeDomainEvents;
          if (domainEventSubscription) {
            const domainEvents = yield* domainEventSubscription;
            yield* domainEvents.pipe(
              Stream.filter((event) => isThreadDetailEventFor(event, threadId)),
              Stream.runForEach(() => Effect.sync(() => Queue.offerUnsafe(wake, undefined))),
              Effect.forkScoped,
            );
          }
          let pollDelayMs = THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_INITIAL_POLL_MS;
          while (true) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              return Option.none<OrchestrationThreadDetailSnapshot>();
            }
            yield* Effect.sleep(Math.min(pollDelayMs, remainingMs)).pipe(
              Effect.raceFirst(Queue.take(wake)),
              Effect.asVoid,
            );
            const detail = yield* projectionReadModelQuery.getThreadDetailSnapshotById(threadId);
            if (Option.isSome(detail) || Date.now() >= deadline) {
              return detail;
            }
            pollDelayMs = Math.min(THREAD_DETAIL_SNAPSHOT_BOOTSTRAP_MAX_POLL_MS, pollDelayMs * 2);
          }
        }).pipe(Effect.scoped);

      const isGlobalGitHubCliError = (error: unknown): error is GitHubCliError =>
        error instanceof GitHubCliError &&
        (error.reason === "not-installed" || error.reason === "not-authenticated");

      const toPullRequestsRpcError = (cause: unknown, fallbackMessage: string) => {
        if (isGlobalGitHubCliError(cause)) {
          return new PullRequestsUnavailableError({
            reason: cause.reason === "not-installed" ? "gh-not-installed" : "gh-not-authenticated",
            message: cause.detail,
          });
        }
        if (
          cause instanceof GitLabCliError &&
          (cause.reason === "not-installed" || cause.reason === "not-authenticated")
        ) {
          return new PullRequestsUnavailableError({
            reason:
              cause.reason === "not-installed" ? "glab-not-installed" : "glab-not-authenticated",
            message: cause.detail,
          });
        }
        if (cause instanceof GitHubInboxRateLimitedError) {
          return new PullRequestsUnavailableError({
            reason: "rate-limited",
            message: cause.message,
            retryAt: cause.retryAt,
          });
        }
        if (cause instanceof GitHubCliError && cause.reason === "rate-limited") {
          return new PullRequestsUnavailableError({
            reason: "rate-limited",
            message: cause.detail,
          });
        }
        return toWsRpcError(cause, fallbackMessage);
      };

      const pullRequestsEffect = <A, E, R>(
        effect: Effect.Effect<A, E, R>,
        fallbackMessage: string,
      ) => effect.pipe(Effect.mapError((cause) => toPullRequestsRpcError(cause, fallbackMessage)));
      const canonicalizeProjectWorkspaceRoot = Effect.fnUntraced(function* (
        workspaceRoot: string,
        options: { readonly createIfMissing?: boolean } = {},
      ) {
        const rawWorkspaceRoot = workspaceRoot.trim();
        const expandedWorkspaceRoot =
          rawWorkspaceRoot === "~"
            ? config.homeDir
            : rawWorkspaceRoot.startsWith("~/") || rawWorkspaceRoot.startsWith("~\\")
              ? path.join(config.homeDir, rawWorkspaceRoot.slice(2))
              : rawWorkspaceRoot;
        const normalizedWorkspaceRoot = path.resolve(expandedWorkspaceRoot);
        let workspaceStat = yield* fileSystem
          .stat(normalizedWorkspaceRoot)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (!workspaceStat) {
          if (!options.createIfMissing) {
            return yield* new WsRpcError({
              message: `Project directory does not exist: ${normalizedWorkspaceRoot}`,
            });
          }
          yield* fileSystem.makeDirectory(normalizedWorkspaceRoot, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new WsRpcError({
                  message: `Failed to create project directory: ${normalizedWorkspaceRoot}`,
                  cause,
                }),
            ),
          );
          workspaceStat = yield* fileSystem
            .stat(normalizedWorkspaceRoot)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          if (!workspaceStat) {
            return yield* new WsRpcError({
              message: `Failed to create project directory: ${normalizedWorkspaceRoot}`,
            });
          }
        }
        if (workspaceStat.type !== "Directory") {
          return yield* new WsRpcError({
            message: `Project path is not a directory: ${normalizedWorkspaceRoot}`,
          });
        }
        return yield* realpathNearestExisting(normalizedWorkspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      });
      // One mkdir loop shared by every container kind; the relative directory set is the
      // only thing that varies (general chats scaffold work/outputs, Studio mirrors the
      // Claude Outbox layout). Keeping a single implementation keeps error handling and
      // idempotency identical across kinds.
      const prepareWorkspaceSubdirectories = Effect.fnUntraced(function* (
        workspaceRoot: string,
        relativeDirnames: readonly string[],
      ) {
        for (const dirname of relativeDirnames) {
          const childPath = path.join(workspaceRoot, dirname);
          yield* fileSystem.makeDirectory(childPath, { recursive: true }).pipe(
            Effect.mapError(
              (cause) =>
                new WsRpcError({
                  message: `Failed to create workspace directory: ${childPath}`,
                  cause,
                }),
            ),
          );
        }
      });
      const prepareChatWorkspaceRoot = (workspaceRoot: string) =>
        prepareWorkspaceSubdirectories(workspaceRoot, CHAT_WORKSPACE_SUBDIRECTORIES);
      // Instruction files are best-effort: they steer agents toward the Outbox layout but
      // must never fail (or retry-loop) the container create that scaffolds the folders.
      const prepareStudioWorkspaceRoot = (workspaceRoot: string) =>
        prepareWorkspaceSubdirectories(workspaceRoot, STUDIO_WORKSPACE_SUBDIRECTORIES).pipe(
          Effect.andThen(
            ensureStudioWorkspaceInstructionsFiles(workspaceRoot).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("failed to write studio workspace instructions", {
                  workspaceRoot,
                  cause,
                }),
              ),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
          ),
        );
      const prepareGroupWorkspaceRoot = (workspaceRoot: string) =>
        fileSystem.makeDirectory(workspaceRoot, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new WsRpcError({
                message: `Failed to create hub workspace: ${workspaceRoot}`,
                cause,
              }),
          ),
          Effect.andThen(
            ensureGroupWorkspaceInstructionsFiles(workspaceRoot).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("failed to write hub workspace instructions", {
                  workspaceRoot,
                  cause,
                }),
              ),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            ),
          ),
        );

      const normalizeDispatchCommand = makeDispatchCommandNormalizer<WsRpcError>({
        attachmentsDir: config.attachmentsDir,
        chatWorkspaceRoot: config.chatWorkspaceRoot,
        studioWorkspaceRoot: config.studioWorkspaceRoot,
        groupsWorkspaceRoot: config.groupsWorkspaceRoot,
        fileSystem,
        path,
        canonicalizeProjectWorkspaceRoot,
        listGroupWorkspaceRoots: () =>
          projectionReadModelQuery.getCommandReadModel().pipe(
            Effect.map((readModel) =>
              readModel.projects
                .filter((project) => project.kind === "group" && project.deletedAt === null)
                .map((project) => ({
                  projectId: project.id,
                  workspaceRoot: project.workspaceRoot,
                })),
            ),
            Effect.mapError(
              (cause) =>
                new WsRpcError({
                  message: "Failed to list hub workspace roots.",
                  cause,
                }),
            ),
          ),
        prepareChatWorkspaceRoot,
        prepareStudioWorkspaceRoot,
        prepareGroupWorkspaceRoot,
      });

      const importThread = makeImportThreadHandler({
        fileSystem,
        orchestrationEngine,
        path,
        platform: process.platform,
        projectionSnapshotQuery: projectionReadModelQuery,
        providerAdapterRegistry,
        providerService,
        serverSettings,
      });
      const projectImports = makeProjectImportHandlers({
        repository: yield* makeProjectImportRepository,
        orchestrationEngine,
        providerService,
        providerAdapterRegistry,
        serverSettings,
        homeDir: config.homeDir,
        stateDir: config.stateDir,
      });

      const dispatchOrchestrationCommand = (
        command: OrchestrationCommand,
        options?: { readonly userInitiated?: boolean },
      ) =>
        Effect.gen(function* () {
          const attachmentPrincipal = yield* CurrentManagedAttachmentPrincipal;
          return yield* runtimeStartup.enqueueCommand(
            orchestrationEngine.dispatch(command, {
              attachmentPrincipal,
              ...(options?.userInitiated ? { userInitiated: true } : {}),
            }),
          );
        });

      // Terminal-first threads are created with the generic "New terminal" placeholder.
      // The tracker buffers per-terminal input and, once a meaningful command is submitted,
      // surfaces a safe title used to auto-rename the thread on its first command.
      const terminalTitleTracker = new TerminalThreadTitleTracker();
      const resetTerminalTitleBuffer = (threadId: string, terminalId: string | null) =>
        Effect.sync(() => terminalTitleTracker.reset(threadId, terminalId));
      // Terminal auto-titles are best-effort metadata and must never block or fail terminal writes.
      const maybeAutoRenameTerminalThread = Effect.fnUntraced(function* (input: {
        threadId: string;
        terminalId: string;
        data: string;
      }) {
        const readModel = yield* orchestrationEngine.getReadModel();
        const thread = readModel.threads.find((entry) => entry.id === input.threadId);
        if (!thread) {
          return;
        }
        const nextTitle = terminalTitleTracker.consumeWrite({
          currentTitle: thread.title,
          data: input.data,
          terminalId: input.terminalId,
          threadId: input.threadId,
        });
        if (!nextTitle) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.makeUnsafe(`server:terminal-title-rename:${crypto.randomUUID()}`),
          threadId: ThreadId.makeUnsafe(input.threadId),
          title: nextTitle,
        });
      });

      const stopLocalServerAndTrackedProjectRun = Effect.fnUntraced(function* (input: {
        pid: number;
        port: number;
      }) {
        const localServer = yield* Effect.promise(() => findLocalServerForStop(input));
        const result = yield* Effect.promise(() => stopLocalServer(input, localServer));
        if (localServer?.isStoppable) {
          const devServers = yield* devServerManager.list;
          const trackedServer = findProjectDevServerForLocalServer({
            localServer,
            devServers: devServers.servers,
          });
          if (trackedServer) {
            yield* devServerManager
              .stop({ projectId: trackedServer.projectId })
              .pipe(Effect.catch(() => Effect.void));
          }
        }
        return result;
      });

      const publishProviderStatuses = (statuses: ReadonlyArray<ServerProviderStatus>) =>
        serverSettings.getSettings.pipe(
          Effect.flatMap((settings) =>
            withClaudeAutoAvailability({
              statuses,
              settings,
              discovery: providerDiscoveryService,
            }),
          ),
          Effect.catch(() => Effect.succeed(statuses)),
          Effect.flatMap(projectProviderStatusesForWsSession),
        );
      const readProviderStatuses = providerHealth.getStatuses.pipe(
        Effect.flatMap(publishProviderStatuses),
      );
      const streamProviderStatuses = providerHealth.streamChanges.pipe(
        Stream.mapEffect(publishProviderStatuses),
      );
      const discoverEditors = yield* makeEditorDiscovery;
      const loadServerConfig = Effect.gen(function* () {
        const keybindingsConfig = yield* keybindings.loadConfigState;
        const providerStatuses = yield* readProviderStatuses;
        return {
          cwd: config.cwd,
          homeDir: config.homeDir,
          chatWorkspaceRoot: config.chatWorkspaceRoot,
          studioWorkspaceRoot: config.studioWorkspaceRoot,
          groupsWorkspaceRoot: config.groupsWorkspaceRoot,
          worktreesDir: config.worktreesDir,
          keybindingsConfigPath: config.keybindingsConfigPath,
          keybindings: keybindingsConfig.keybindings,
          defaultKeybindings: DEFAULT_RESOLVED_KEYBINDINGS,
          issues: keybindingsConfig.issues,
          providers: providerStatuses,
          // A failed or stalled scan must not fail the whole server config read.
          availableEditors: yield* discoverEditors.pipe(
            Effect.catch((cause) =>
              Effect.logWarning("editor discovery failed", { cause }).pipe(Effect.as([])),
            ),
          ),
          designCanvas: designCanvasAccess(),
          orchestraMode: true,
          trapFastMode: true,
          artifacts: { ...artifactAccess(), canManage: yield* hasArtifactDevice },
        };
      });

      const previewThreadWorkspace = Effect.fnUntraced(function* (threadId: ThreadId) {
        const thread = yield* projectionReadModelQuery.getThreadShellById(threadId);
        if (Option.isNone(thread)) {
          return yield* new WsRpcError({ message: "Preview thread was not found." });
        }
        const project = yield* projectionReadModelQuery.getProjectShellById(thread.value.projectId);
        return resolveThreadWorkspaceCwd({
          thread: thread.value,
          projects: Option.isSome(project) ? [project.value] : [],
        });
      });

      const refreshGitStatusAfter = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.tap(() =>
            gitStatusBroadcaster.refreshStatus(cwd).pipe(Effect.catchCause(() => Effect.void)),
          ),
        );

      const refreshGitStatusInBackground = (cwd: string) =>
        gitStatusBroadcaster.refreshStatus(cwd).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.forkDetach,
          Effect.asVoid,
        );

      // The thread owns the PR its git action created, or the open PR it pushed to. Linking is
      // server-side so a client that disconnects after the action cannot drop the association.
      const linkGitActionPullRequestInBackground = (
        threadId: ThreadId,
        cwd: string,
        result: GitRunStackedActionResult,
      ) => {
        const dispatchLink = (
          pullRequest: OrchestrationThreadPullRequest,
          source: "created" | "user",
        ) =>
          orchestrationEngine.dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.makeUnsafe(`server:git-action-pr:${crypto.randomUUID()}`),
            threadId,
            pullRequest,
            source,
          });
        return Effect.gen(function* () {
          const created = pullRequestFromGitActionResult(result);
          if (created) yield* dispatchLink(created, "created");
          const status = yield* gitStatusBroadcaster.refreshStatus(cwd);
          if (!created && result.push.status === "pushed" && status.pr?.state === "open") {
            yield* dispatchLink(status.pr, "user");
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("git action pull request link failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
          ),
          Effect.forkDetach,
          Effect.asVoid,
        );
      };

      const validateArchiveWorktreeRemoval = (input: GitRemoveWorktreeInput) =>
        Effect.gen(function* () {
          if (!input.archiveCleanup) return;
          const { threadId, archiveSequence } = input.archiveCleanup;
          const events = yield* Stream.runCollect(
            orchestrationEngine.readThreadEventsThrough(
              threadId,
              Math.max(0, archiveSequence - 1),
              archiveSequence,
              ["thread.archived"],
            ),
          );
          const archiveEvent = [...events].find((event) => event.sequence === archiveSequence);
          const shell = Option.getOrUndefined(
            yield* projectionReadModelQuery.getThreadShellById(threadId),
          );
          if (
            archiveEvent?.type !== "thread.archived" ||
            !archiveEvent.payload.archivedAt ||
            !shell ||
            shell.archivedAt !== archiveEvent.payload.archivedAt ||
            (shell.session !== null && shell.session.status !== "stopped")
          ) {
            return yield* Effect.fail(
              new WsRpcError({ message: "Archive cleanup is no longer safe for this task." }),
            );
          }
          if (
            !(yield* isManagedWorktreePathCanonical({
              worktreesDir: config.worktreesDir,
              worktreePath: input.path,
            }))
          ) {
            return yield* Effect.fail(
              new WsRpcError({ message: "Archive cleanup only removes managed worktrees." }),
            );
          }
          // A detached HEAD may contain commits with no branch reference. Do
          // not silently make those commits unreachable through auto-cleanup.
          const branchContext = yield* git.readBranchContext(input.path);
          if (!branchContext.isRepo || branchContext.branch === null) {
            return yield* Effect.fail(
              new WsRpcError({ message: "Archive cleanup kept a worktree without a branch." }),
            );
          }
          const owners = yield* projectionReadModelQuery.listManagedWorktreeThreads();
          if (
            !(yield* archivedWorktreeHasNoOtherOwners({
              worktreePath: input.path,
              threadId,
              threads: owners,
            }))
          ) {
            return yield* Effect.fail(
              new WsRpcError({ message: "Another task still refers to this worktree." }),
            );
          }
          // Archive's terminal reactor is asynchronous. Close only sessions
          // opened before this archive event, preserving a newer restored one.
          yield* terminalManager.closeSessionsOpenedAtOrBefore({
            threadId,
            openedAtOrBefore: archiveEvent.payload.archivedAt,
          });
          const afterTerminalCleanup = Option.getOrUndefined(
            yield* projectionReadModelQuery.getThreadShellById(threadId),
          );
          if (afterTerminalCleanup?.archivedAt !== archiveEvent.payload.archivedAt) {
            return yield* Effect.fail(
              new WsRpcError({ message: "The task was restored during archive cleanup." }),
            );
          }
        });

      const pruneManagedWorktrees = pruneProjectedArchivedManagedWorktrees({
        homeDir: config.homeDir,
        worktreesDir: config.worktreesDir,
        snapshotQuery: projectionReadModelQuery,
        git,
      }).pipe(
        // A retention failure must not present as an empty inventory: fall back
        // to a plain scan so listing callers still see the real worktrees.
        Effect.catchCause((cause) =>
          Effect.logWarning("managed worktree retention failed", {
            cause: String(cause),
          }).pipe(
            Effect.andThen(
              listManagedWorktrees({ worktreesDir: config.worktreesDir, git }).pipe(
                Effect.catchCause((listCause) =>
                  Effect.logWarning("managed worktree inventory scan failed", {
                    cause: String(listCause),
                  }).pipe(Effect.as([])),
                ),
              ),
            ),
          ),
        ),
      );
      const getOrchestrationHighWaterSequence = orchestrationEngine.getEventHighWaterSequence.pipe(
        Effect.mapError((cause) =>
          toWsRpcError(cause, "Failed to capture orchestration high-water sequence"),
        ),
      );

      const toShellStreamEvent = (
        event: OrchestrationEvent,
      ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never> => {
        switch (event.type) {
          case "space.created":
          case "space.meta-updated":
            return projectionReadModelQuery.getSpaceShellById(event.payload.spaceId).pipe(
              Effect.map((space) =>
                Option.map(space, (nextSpace) => ({
                  kind: "space-upserted" as const,
                  sequence: event.sequence,
                  space: nextSpace,
                })),
              ),
              Effect.catch(() => Effect.succeed(Option.none())),
            );
          case "space.order-updated":
            return Effect.succeed(
              Option.some({
                kind: "space-order-updated" as const,
                sequence: event.sequence,
                orderedSpaceIds: event.payload.orderedSpaceIds,
              }),
            );
          case "space.deleted":
            return Effect.succeed(
              Option.some({
                kind: "space-removed" as const,
                sequence: event.sequence,
                spaceId: event.payload.spaceId,
                updatedAt: event.payload.deletedAt,
              }),
            );
          case "project.created":
          case "project.meta-updated":
            return projectionReadModelQuery.getProjectShellById(event.payload.projectId).pipe(
              Effect.map((project) =>
                Option.map(project, (nextProject) => ({
                  kind: "project-upserted" as const,
                  sequence: event.sequence,
                  project: nextProject,
                })),
              ),
              Effect.catch(() => Effect.succeed(Option.none())),
            );
          case "project.deleted":
            return Effect.succeed(
              Option.some({
                kind: "project-removed" as const,
                sequence: event.sequence,
                projectId: event.payload.projectId,
              }),
            );
          case "thread.deleted":
            return Effect.succeed(
              Option.some({
                kind: "thread-removed" as const,
                sequence: event.sequence,
                threadId: event.payload.threadId,
              }),
            );
          default:
            if (event.aggregateKind !== "thread") return Effect.succeed(Option.none());
            return projectionReadModelQuery
              .getThreadShellById(ThreadId.makeUnsafe(String(event.aggregateId)), {
                includeLatestReplyPreview: true,
              })
              .pipe(
                Effect.map((thread) =>
                  Option.map(thread, (nextThread) => ({
                    kind: "thread-upserted" as const,
                    sequence: event.sequence,
                    thread: nextThread,
                  })),
                ),
                Effect.catch(() => Effect.succeed(Option.none())),
              );
        }
      };

      const rpcEffect = <A, E, R>(effect: Effect.Effect<A, E, R>, fallbackMessage: string) =>
        effect.pipe(Effect.mapError((cause) => toWsRpcError(cause, fallbackMessage)));
      // Every canvas RPC and its event stream refuse without Synara Pro; see wsCanvasRpc.ts.
      const canvasRpcHandlers = makeCanvasRpcHandlers({
        stateDir: config.stateDir,
        projectExists: projectExistsFrom(projectionReadModelQuery.getProjectShellById),
        guardEventStream: (clientId, stream) =>
          streamAdmission.guard(
            clientId,
            { key: "canvas.events" },
            // Events may carry layer deltas; a subscriber that falls behind restarts
            // and gets the full invalidation instead of a long backlog.
            bufferLiveUiStream(stream, {
              label: "canvas.events",
              capacity: 256,
              onDroppedEvents: failLiveUiStreamForSnapshotResync,
            }),
          ),
        toRpcError: toWsRpcError,
      });

      /**
       * The account RPCs are owner-only, entirely — reads included; see
       * wsAccountRpc.ts, which owns the guard, the error mappings, and the
       * handler bodies.
       */
      // Owner-only decision resolver registry, audit and human answers (DEC-17).
      const decisionRpcHandlers = makeDecisionRpcHandlers({
        service: yield* DecisionService,
        repository: yield* DecisionRepository,
        delivery: Option.getOrUndefined(yield* Effect.serviceOption(DecisionDelivery)),
      });
      const accountRpcHandlers = makeAccountRpcHandlers({
        accountSession,
        openBrowser: (url) => open.openBrowser(url),
      });
      const hostConnectionRegistry = yield* HostConnectionRegistryService;
      const hostTrust = yield* RemoteHostTrustRepository;
      const deviceTrust = yield* RemoteDeviceTrustRepository;
      const authControlPlane = yield* AuthControlPlane;
      const readRemoteAccountBinding = async () => {
        const credentials = await readAccountCredentials(
          accountStateDirectory(config.baseDir, config.devUrl),
        );
        if (!credentials?.userId) return undefined;
        const local = await Effect.runPromise(serverEnvironment.getDescriptor);
        return {
          controllerEnvironmentId: local.environmentId,
          accountAuthority: accountApiIssuer(credentials.accountUrl),
          userId: credentials.userId,
          organizationId: credentials.organizationId,
        };
      };
      const sshHosts = makeSshHostRuntime({
        config,
        desktopVersion: serverVersion,
        readBinding: readRemoteAccountBinding,
        remoteEntitlement: () => accountSession.remoteEntitlement(),
      });
      const threadHandoff = makeRemoteThreadHandoffHandlers({
        environment: serverEnvironment,
        registry: hostConnectionRegistry,
        projection: projectionReadModelQuery,
        receipts: yield* OrchestrationCommandReceiptRepository,
        discovery: providerDiscoveryService,
        settings: serverSettings,
        fileSystem,
        git,
        stateDir: config.stateDir,
        worktreesDir: config.worktreesDir,
        awaitReady: runtimeStartup.awaitCommandReady,
        readAccountBinding: readRemoteAccountBinding,
        isPairedHost: async (environmentId, hostId) => {
          if (sshHosts.isSshHost(hostId)) {
            return (await sshHosts.listPaired()).some(
              (pairing) => pairing.hostId === hostId && pairing.environmentId === environmentId,
            );
          }
          const binding = await readRemoteAccountBinding();
          if (!binding) return false;
          const row = await Effect.runPromise(hostTrust.get(binding, environmentId));
          return Boolean(row?.pairedAt && row.hostId === hostId);
        },
        dispatch: dispatchOrchestrationCommand,
      });
      const hostConnections = makeHostConnectionsPort({
        accountSession,
        registry: hostConnectionRegistry,
        sshHosts,
        sshExecutionScope: async (environmentId) => {
          const binding = await readRemoteAccountBinding();
          return binding
            ? {
                environmentId,
                channel: remotePairingChannel(),
                accountAuthority: binding.accountAuthority,
                userId: binding.userId,
                organizationId: binding.organizationId,
              }
            : undefined;
        },
        setDesired: async (hostId, desired) => {
          const binding = await readRemoteAccountBinding();
          if (binding) await Effect.runPromise(hostTrust.setDesired(binding, hostId, desired));
        },
        listPaired: async () => {
          const binding = await readRemoteAccountBinding();
          if (!binding) return [];
          return (await Effect.runPromise(hostTrust.listPaired(binding))).map(
            ({ hostId, environmentId }) => ({ hostId, environmentId }),
          );
        },
        listDesired: async () => {
          const binding = await readRemoteAccountBinding();
          if (!binding) return [];
          return (await Effect.runPromise(hostTrust.listDesired(binding))).map(
            ({ hostId, environmentId, label }) => ({ hostId, environmentId, label }),
          );
        },
        readTrust: async (host) => {
          const credentials = await readAccountCredentials(
            accountStateDirectory(config.baseDir, config.devUrl),
          );
          if (!credentials?.userId) return undefined;
          const local = await Effect.runPromise(serverEnvironment.getDescriptor);
          const trusted = await Effect.runPromise(
            hostTrust.get(
              {
                controllerEnvironmentId: local.environmentId,
                accountAuthority: accountApiIssuer(credentials.accountUrl),
                userId: credentials.userId,
                organizationId: credentials.organizationId,
              },
              host.environmentId,
            ),
          );
          return trusted?.pairedAt && trusted.hostId === host.id
            ? {
                ...trusted,
                executionScope: {
                  environmentId: trusted.environmentId,
                  channel: trusted.channel,
                  accountAuthority: accountApiIssuer(credentials.accountUrl),
                  userId: credentials.userId,
                  organizationId: credentials.organizationId,
                },
              }
            : undefined;
        },
      });
      if (!remoteConnectionsUnavailableReason(config.stateDir)) {
        const stopConnections = superviseHostConnections(hostConnections, hostConnectionRegistry);
        yield* Effect.addFinalizer(() => Effect.sync(stopConnections));
        yield* runtimeStartup.awaitCommandReady.pipe(
          Effect.andThen(
            threadHandoff.reapWorkspace.pipe(
              Effect.ignore,
              Effect.repeat(Schedule.spaced("10 minutes")),
            ),
          ),
          Effect.ignore,
          Effect.forkScoped,
        );
      }
      // Owner-only, entirely (D4); see wsSecretRequestRpc.ts.
      const secretRequestRpcHandlers = makeSecretRequestRpcHandlers({
        secretRequests: Option.getOrUndefined(yield* Effect.serviceOption(SecretRequestService)),
        secretValues: Option.getOrUndefined(yield* Effect.serviceOption(SecretValueRegistry)),
      });
      const peersRpcHandlers = makePeersRpcHandlers({
        admin: makeCompanionAdmin(companionDirectory(SERVER_DESKTOP_FLAVOR, config.baseDir)),
      });
      const hostsRpcHandlers = makeHostsRpcHandlers({
        remoteAccess: makeRemoteAccessManagement({
          config,
          environment: serverEnvironment,
          control: authControlPlane,
          devices: deviceTrust,
          hosts: hostTrust,
          account: accountSession,
          connections: hostConnectionRegistry,
          sshHosts,
        }),
        accountSession,
        remoteSessions,
        hostConnections,
        sshHosts,
      });
      const tasksEnabled = isServerBetaFeatureEnabled("tasks");
      const todoRpcHandlers = makeTodoRpcHandlers({
        todoService,
        tasksEnabled,
        toRpcError: toWsRpcError,
        guardStream: streamAdmission.guard,
      });
      // Gated like the gateway tool that publishes them: a server with the
      // feature off serves no visual documents even if one is somehow on disk.
      const inlineVisualsEnabled = isServerBetaFeatureEnabled(INLINE_VISUALS_BETA_FEATURE);

      const toProjectProvisionRpcError = (cause: unknown) =>
        cause instanceof GitHubProjectProvisioningError
          ? new WsRpcError({
              message: cause.message,
              code: cause.code,
              retryable: cause.retryable,
            })
          : toWsRpcError(cause, "Failed to clone and add the GitHub project");

      const findRegisteredProjectId = (workspaceRoot: string) =>
        orchestrationEngine
          .getReadModel()
          .pipe(
            Effect.map(
              (readModel) =>
                readModel.projects.find(
                  (project) =>
                    project.kind === "project" &&
                    project.deletedAt === null &&
                    workspaceRootsEqual(project.workspaceRoot, workspaceRoot),
                )?.id ?? null,
            ),
          );

      // Resolves the caller's library root while enforcing the same
      // group-container gate ProjectAgentService applies: the project must
      // exist and be a group/studio container. The coordinator config is
      // optional — the library works before setup and honors `libraryPath`
      // overrides when configured.
      const resolveGroupLibrary = (projectId: ProjectId) =>
        Effect.gen(function* () {
          if (!isServerGroupsEnabled()) {
            return yield* new WsRpcError({ message: GROUPS_BETA_ONLY_MESSAGE });
          }
          const shell = yield* projectionReadModelQuery
            .getProjectShellById(projectId)
            .pipe(Effect.mapError(() => new WsRpcError({ message: "Failed to load project." })));
          const allowed =
            Option.isSome(shell) &&
            isGroupCoordinatorHostProject({
              kind: shell.value.kind,
              workspaceRoot: shell.value.workspaceRoot,
              groupsWorkspaceRoot: config.groupsWorkspaceRoot,
              studioWorkspaceRoot: config.studioWorkspaceRoot,
            });
          if (!allowed) {
            return yield* new WsRpcError({
              message: "The hub library is only available on hub containers.",
            });
          }
          const agentConfig = yield* projectAgentRepository
            .getConfig(projectId)
            .pipe(
              Effect.mapError(
                () => new WsRpcError({ message: "Failed to load project coordinator." }),
              ),
            )
            .pipe(Effect.map(Option.getOrNull));
          const root = yield* resolveLibraryRoot({
            stateDir: config.stateDir,
            projectId,
            libraryPath: agentConfig?.libraryPath,
          });
          yield* assertLibraryRootLocation({
            root,
            stateDir: config.stateDir,
            groupsWorkspaceRoot: config.groupsWorkspaceRoot,
            studioWorkspaceRoot: config.studioWorkspaceRoot,
            isCustomPath: agentConfig?.libraryPath !== undefined,
            projectId,
          });
          return {
            root,
            agentConfig,
            libraryIsManaged: agentConfig?.libraryPath === undefined,
          };
        });

      // Push is detached from the request (still serialized on the library
      // root): a dead or credential-prompting remote must not stall writes.
      const pushGroupLibraryInBackground = (
        root: string,
        agentConfig: {
          libraryRemoteUrl?: string | undefined;
          libraryPushOnChange?: boolean | undefined;
        } | null,
      ) =>
        Effect.forkDetach(
          withLibraryQueue(
            root,
            pushLibraryIfConfigured({
              git,
              root,
              libraryRemoteUrl: agentConfig?.libraryRemoteUrl,
              libraryPushOnChange: agentConfig?.libraryPushOnChange,
            }),
          ),
        );

      const requireLoopbackOwner = (message: string) =>
        Effect.gen(function* () {
          yield* requireWsOwnerSession;
          const code = externalMcpLoopbackGateCode(config);
          if (code) return yield* Effect.fail(new WsRpcError({ message, code }));
        });
      const requireOwner = requireLoopbackOwner(
        "External MCP management is available only on a loopback-only instance.",
      );
      const externalMcpBotRpcHandlers = makeExternalMcpBotRpcHandlers({
        externalMcp,
        requireOwner,
      });
      // Push destinations (BOT-37): owner-only, loopback-only. Optional so harnesses that build
      // the WS layer without the push services refuse these methods instead of failing to build.
      const pushDestinations = Option.getOrUndefined(yield* Effect.serviceOption(PushDestinations));
      const pushOutbox = Option.getOrUndefined(yield* Effect.serviceOption(PushOutbox));
      const pushUnavailable = Effect.fail(
        new ExternalMcpError({
          code: "push_unavailable",
          message: "Push destinations are unavailable on this server.",
          status: 500,
        }),
      );
      const externalMcpPushRpcHandlers = makeExternalMcpPushRpcHandlers({
        destinations: pushDestinations ?? {
          create: () => pushUnavailable,
          list: () => pushUnavailable,
          get: () => pushUnavailable,
          rotateSecret: () => pushUnavailable,
          setBinding: () => pushUnavailable,
          remove: () => pushUnavailable,
        },
        outbox: pushOutbox ?? { deliveryStats: () => pushUnavailable },
        loopbackOnly: isLoopbackHost(config.host) && config.publicUrl === undefined,
      });
      // Connectors: available in Stable and Beta. Sign-in redirects to this
      // machine's loopback port, so only a loopback-only instance can finish it.
      const requireConnectorsEnabled = Effect.gen(function* () {
        if (!mcpConnectors.enabled) {
          return yield* Effect.fail(
            new WsRpcError({
              message: "Connectors are unavailable on this server.",
              code: "mcp-connectors-unavailable",
              retryable: false,
            }),
          );
        }
      });
      // Connectors: available in Stable and Beta; see wsMcpConnectorRpc.ts for
      // what the owner and paired devices may each do.
      const mcpConnectorRpcHandlers = makeMcpConnectorRpcHandlers({
        connectors: mcpConnectors,
        loopbackOnly: isLoopbackHost(config.host) && config.publicUrl === undefined,
        toRpcError: toWsRpcError,
      });

      return AdmittedWsFeatureRpcGroup.of({
        [COORDINATION_WS_METHODS.list]: (input) =>
          rpcEffect(
            gateway?.coordination
              ? gateway.coordination.list(input)
              : Effect.fail(new Error("Thread coordination is unavailable on this server.")),
            "Failed to load thread coordination",
          ),
        [COORDINATION_WS_METHODS.cancelWait]: (input) =>
          rpcEffect(
            gateway?.coordination
              ? gateway.coordination.cancelWait(input)
              : Effect.fail(new Error("Thread coordination is unavailable on this server.")),
            "Failed to cancel thread wait",
          ),
        [COORDINATION_WS_METHODS.answerQuestion]: (input) =>
          rpcEffect(
            gateway?.coordination
              ? gateway.coordination.answerQuestion(input)
              : Effect.fail(new Error("Thread coordination is unavailable on this server.")),
            "Failed to answer the delegated question",
          ),
        [WS_METHODS.remoteThreadHandoff]: (request) =>
          rpcEffect(threadHandoff.handoff(request), "Conversation handoff failed."),
        [WS_METHODS.remoteThreadHandoffExport]: (request) =>
          rpcEffect(threadHandoff.exportToPeer(request), "Conversation handoff export failed."),
        [WS_METHODS.remoteThreadHandoffReceive]: (request) =>
          rpcEffect(threadHandoff.receiveFromPeer(request), "Conversation handoff import failed."),
        [WS_METHODS.remoteThreadHandoffWorkspace]: (request) =>
          rpcEffect(threadHandoff.workspaceFromPeer(request), "Workspace handoff failed."),
        [WS_METHODS.agentGatewayCall]: (call) =>
          rpcEffect(
            Effect.gen(function* () {
              const principal = yield* CurrentManagedAttachmentPrincipal;
              if (!agentGateway?.handleRemoteTool)
                return yield* Effect.fail(
                  new WsRpcError({ message: "Remote agent tools require an updated server." }),
                );
              const result = yield* agentGateway.handleRemoteTool(call, principal.ownerId);
              return yield* Schema.decodeUnknownEffect(RemoteAgentResult)(result);
            }),
            "Remote agent tool failed",
          ),
        [ORCHESTRATION_WS_METHODS.settleTurnDispatch]: ({ command }) =>
          rpcEffect(
            Effect.gen(function* () {
              if (command.commandId.startsWith(REMOTE_THREAD_HANDOFF_COMMAND_PREFIX))
                return yield* new WsRpcError({
                  message: "This command ID is reserved by the server.",
                });
              // A peer settles the command its dispatch produced (DEV-51); reconcileProviderDelivery
              // stays denied to it.
              const { command: normalizedCommand } = yield* normalizeDispatchCommand({
                command: yield* keepPeerTurnRuntimeMode(
                  yield* limitPeerSettleCommand(command),
                  peerThreadRuntimeMode,
                ),
              });
              const attachmentPrincipal = yield* CurrentManagedAttachmentPrincipal;
              return yield* runtimeStartup
                .enqueueCommand(
                  orchestrationEngine.dispatch(normalizedCommand, {
                    attachmentPrincipal,
                    settleOnly: true,
                  }),
                )
                .pipe(
                  Effect.map(({ sequence }) => ({ status: "accepted" as const, sequence })),
                  Effect.catchTag("OrchestrationCommandPreviouslyRejectedError", (error) =>
                    Effect.succeed({ status: "rejected" as const, message: error.detail }),
                  ),
                );
            }),
            "Failed to resolve the original message delivery.",
          ),
        [ORCHESTRATION_WS_METHODS.dispatchCommand]: (requestedCommand) =>
          rpcEffect(
            Effect.gen(function* () {
              // Only the authenticated receiver may assign cross-computer provenance or receipts.
              if (
                requestedCommand.commandId.startsWith(REMOTE_THREAD_HANDOFF_COMMAND_PREFIX) ||
                (requestedCommand.type === "thread.meta.update" &&
                  requestedCommand.handoff?.sourceEnvironmentId !== undefined)
              )
                return yield* new WsRpcError({
                  message:
                    "Cross-computer handoff metadata and command IDs are reserved by the server.",
                });
              yield* requirePeerCommandTypeAllowed(requestedCommand);
              const command = yield* sanitizePeerDispatchCommand(
                requestedCommand,
                pendingInteractions?.getByIdentity,
              );
              // Reserve server-owned Mates provenance prefixes at WS ingress so clients cannot
              // forge delegation, report, recap, or card-activity identities.
              if (
                command.commandId.startsWith("mates:") ||
                (command.type === "thread.turn.start" &&
                  command.message.messageId.startsWith("mates:")) ||
                (command.type === "thread.activity.append" &&
                  command.activity.id.startsWith("mates:"))
              ) {
                return yield* new WsRpcError({
                  message: "Mates command, message, and activity IDs are reserved by the server.",
                });
              }
              const principal = yield* CurrentManagedAttachmentPrincipal;
              if (
                principal.ownerId.startsWith("remote-device:") &&
                (("enableComputerControl" in command && command.enableComputerControl) ||
                  ("computerControlMode" in command &&
                    command.computerControlMode &&
                    command.computerControlMode !== "off") ||
                  (command.type === "thread.turn.start" &&
                    parseComputerInvocation(command.message.text)) ||
                  (command.type === "thread.message.edit-and-resend" &&
                    parseComputerInvocation(command.text)))
              ) {
                return yield* Effect.fail(new WsRpcError({ message: REMOTE_NATIVE_UNAVAILABLE }));
              }
              // Refuse creating or re-kinding a Hub if the shared feature policy disables it.
              if (!isServerGroupsEnabled() && isGroupProjectCommand(command)) {
                return yield* Effect.fail(new WsRpcError({ message: GROUPS_BETA_ONLY_MESSAGE }));
              }
              const { command: normalizedCommand, prepareWorkspaceRoot } =
                yield* normalizeDispatchCommand({
                  command:
                    (yield* CurrentWsSessionRole) === "peer"
                      ? yield* keepPeerTurnRuntimeMode(
                          stripPeerDispatchCommandPrivileges(command, yield* CurrentWsPeerActor),
                          peerThreadRuntimeMode,
                        )
                      : withoutRemoteResumeComputerGrant(command, principal.ownerId),
                });
              // A paused/archived group's coordinator must not run turns —
              // the picker filters them out, but the server enforces it.
              if (
                normalizedCommand.type === "thread.turn.start" ||
                normalizedCommand.type === "thread.turn.resume"
              ) {
                yield* projectAgentService.assertGroupCoordinatorTurnAllowed({
                  threadId: normalizedCommand.threadId,
                });
              }
              const result = yield* dispatchOrchestrationCommand(normalizedCommand, {
                userInitiated: true,
              });
              // Only scaffold managed workspace-root subdirectories (Inbox/Outbox/work/outputs)
              // AFTER the decider has accepted the command. A rejected dispatch (e.g. a
              // cross-kind workspace-root ownership conflict) must never mutate the filesystem.
              if (prepareWorkspaceRoot) {
                yield* prepareWorkspaceRoot;
              }
              if (normalizedCommand.type === "thread.archive") {
                yield* Effect.forkDetach(pruneManagedWorktrees);
              }
              return result;
            }),
            "Failed to dispatch orchestration command",
          ),
        [ORCHESTRATION_WS_METHODS.importThread]: (input) =>
          rpcEffect(importThread(input), "Failed to import thread"),
        [ORCHESTRATION_WS_METHODS.listProjectImports]: (input) =>
          rpcEffect(projectImports.listProjectImports(input), "Failed to find local projects"),
        [ORCHESTRATION_WS_METHODS.listProjectImportThreads]: (input) =>
          rpcEffect(
            projectImports.listProjectImportThreads(input),
            "Failed to list project conversations",
          ),
        [ORCHESTRATION_WS_METHODS.findProjectImportSessions]: (input) =>
          rpcEffect(
            projectImports.findProjectImportSessions(input),
            "Failed to find local conversations",
          ),
        [ORCHESTRATION_WS_METHODS.loadProjectImportHistory]: (input) =>
          rpcEffect(
            projectImports.loadProjectImportHistory(input),
            "Failed to load imported history",
          ),
        [ORCHESTRATION_WS_METHODS.importProject]: (input) =>
          rpcEffect(projectImports.importProject(input), "Failed to import project"),
        [ORCHESTRATION_WS_METHODS.regenerateThreadTitle]: (input) =>
          rpcEffect(
            providerCommandReactor.regenerateThreadTitle(input),
            "Failed to regenerate thread title",
          ),
        [ORCHESTRATION_WS_METHODS.getSnapshot]: () =>
          rpcEffect(
            projectionReadModelQuery.getSnapshot(),
            "Failed to load orchestration snapshot",
          ),
        [ORCHESTRATION_WS_METHODS.getShellSnapshot]: () =>
          rpcEffect(
            projectionReadModelQuery.getShellSnapshot({
              verifyEmptyThreads: true,
              includeLatestReplyPreview: true,
            }),
            "Failed to load orchestration shell snapshot",
          ),
        [ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot]: (input) =>
          rpcEffect(
            projectionReadModelQuery
              .getThreadDetailSnapshotById(input.threadId)
              .pipe(Effect.map(Option.getOrNull)),
            "Failed to load orchestration thread detail snapshot",
          ),
        [ORCHESTRATION_WS_METHODS.searchThreads]: (input) =>
          rpcEffect(threadSearchQuery.searchThreads(input), "Failed to search threads"),
        [ORCHESTRATION_WS_METHODS.repairState]: () =>
          rpcEffect(orchestrationEngine.repairState(), "Failed to repair orchestration state"),
        [ORCHESTRATION_WS_METHODS.getTurnDiff]: (input) =>
          rpcEffect(checkpointDiffQuery.getTurnDiff(input), "Failed to load turn diff"),
        [ORCHESTRATION_WS_METHODS.getFullThreadDiff]: (input) =>
          rpcEffect(
            checkpointDiffQuery.getFullThreadDiff(input),
            "Failed to load full thread diff",
          ),
        [ORCHESTRATION_WS_METHODS.artifact]: (input) =>
          artifactDeviceAllowed(input.scope).pipe(
            Effect.flatMap((allowed) => (allowed ? Effect.void : requireOwnerRole)),
            Effect.flatMap(() =>
              input.action === "convert"
                ? rpcEffect(
                    convertLocalWebsite(
                      makeVisualInputs(
                        config.attachmentsDir,
                        orchestrationEngine,
                        projectionReadModelQuery,
                      ),
                      input,
                    ),
                    "Unable to make an artifact from this website.",
                  )
                : Effect.tryPromise({
                    try: () =>
                      handleArtifactRequest(input, config.attachmentsDir, accountSession, () =>
                        Effect.runPromise(
                          projectionReadModelQuery.listThreadWebsiteActivities(
                            input.threadId,
                            inlineVisualActivityId(input.revision),
                          ),
                        ),
                      ),
                    catch: (cause) =>
                      cause instanceof WsRpcError
                        ? cause
                        : new WsRpcError({
                            message: "Unable to load or share this artifact.",
                            retryable: false,
                          }),
                  }),
            ),
          ),
        [ORCHESTRATION_WS_METHODS.getInlineVisual]: (input) =>
          inlineVisualsEnabled
            ? rpcEffect(
                Effect.tryPromise(() =>
                  readInlineVisual({
                    attachmentsDir: config.attachmentsDir,
                    threadId: input.threadId,
                    visualId: input.visualId,
                  }),
                ),
                "Failed to load visual",
              ).pipe(
                Effect.flatMap((html) =>
                  html === null
                    ? Effect.fail(
                        new WsRpcError({
                          message: "This visual is no longer available.",
                          code: "inline-visual-missing",
                          retryable: false,
                        }),
                      )
                    : Effect.succeed({ visualId: input.visualId, html }),
                ),
              )
            : Effect.fail(
                new WsRpcError({
                  message: "Inline visuals are unavailable on this server.",
                  code: "inline-visuals-unavailable",
                  retryable: false,
                }),
              ),
        [ORCHESTRATION_WS_METHODS.replayEvents]: (input) => {
          const fromSequenceExclusive = clamp(input.fromSequenceExclusive, {
            maximum: Number.MAX_SAFE_INTEGER,
            minimum: 0,
          });
          const replay =
            input.threadId === undefined
              ? orchestrationEngine.readEvents(fromSequenceExclusive)
              : orchestrationEngine.readThreadEvents(
                  input.threadId,
                  fromSequenceExclusive,
                  THREAD_DETAIL_EVENT_TYPES,
                );
          return rpcEffect(
            Stream.runCollect(
              replay.pipe(Stream.map(sanitizeOrchestrationEventProviderOptions)),
            ).pipe(Effect.map((events) => Array.from(events))),
            "Failed to replay orchestration events",
          );
        },
        [ORCHESTRATION_WS_METHODS.listProviderDeliveryBlockers]: (input) =>
          rpcEffect(
            providerCommandReactor.listBlockingDeliveries({
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              limit: input.limit ?? 50,
            }),
            "Failed to load provider delivery blockers",
          ),
        [ORCHESTRATION_WS_METHODS.prepareQuitResume]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(() =>
              rpcEffect(
                // Gated as a whole (not just its dispatches) so the record can never be
                // written while startup is still claiming the previous quit's record.
                runtimeStartup.enqueueCommand(
                  prepareQuitResume({
                    request: input,
                    recordPath: config.quitResumeStatePath,
                    getReadModel: orchestrationEngine.getReadModel,
                    dispatch: dispatchOrchestrationCommand,
                  }),
                ),
                "Failed to prepare chats for resume after quit",
              ),
            ),
          ),
        [ORCHESTRATION_WS_METHODS.reconcileProviderDelivery]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const principal = yield* CurrentManagedAttachmentPrincipal;
              const result = yield* providerCommandReactor.reconcileDelivery({
                eventSequence: input.eventSequence,
                threadId: input.threadId,
                expectedState: input.expectedState,
                outcome: input.outcome,
                reconciledBy: `${principal.ownerKind}:${principal.ownerId}`,
                ...(input.note === undefined ? {} : { note: input.note }),
              });
              if (result === null) {
                return yield* new WsRpcError({
                  message:
                    "Provider delivery no longer matches the requested thread and blocking state.",
                  code: "PROVIDER_DELIVERY_RECONCILIATION_CONFLICT",
                  retryable: false,
                });
              }
              return result;
            }),
            "Failed to reconcile provider delivery",
          ),
        [ORCHESTRATION_WS_METHODS.markThreadSeen]: (input, { clientId }) =>
          threadSeenHub.publish(clientId, input),
        [ORCHESTRATION_WS_METHODS.subscribeShell]: (input, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "orchestration.shell" },
            makeCursorSafeSnapshotLiveStream({
              // Keyed per subscriber: concurrent clients hitting the same
              // stale fence are independent first offenses, not one chain.
              resnapshotEscalation: {
                streamKey: `${clientId}:orchestration.shell`,
                tracker: resnapshotEscalationTracker,
              },
              resumeFromSequence: input.afterSequence,
              batchReplay: input.batchReplay,
              emitEmptyBatchReplay: input.batchReplay === true,
              validateReplaySuffix: (cursor, limit) =>
                eventStore
                  .hasCompleteShellReplaySuffix(cursor, limit)
                  .pipe(
                    Effect.mapError((cause) =>
                      toWsRpcError(cause, "Failed to verify shell replay"),
                    ),
                  ),
              subscribeLive: orchestrationEngine.subscribeDomainEvents.pipe(
                Effect.map((stream) => stream.pipe(Stream.filter(isShellRelevantEvent))),
              ),
              liveBufferOptions: {
                label: "orchestration.shell",
                onDroppedEvents: () => Effect.void,
              },
              snapshot: projectionReadModelQuery
                .getShellSnapshot({ includeLatestReplyPreview: true })
                .pipe(
                  Effect.mapError((cause) => toWsRpcError(cause, "Failed to load shell snapshot")),
                ),
              snapshotSequence: (snapshot) => snapshot.snapshotSequence,
              getHighWaterSequence: getOrchestrationHighWaterSequence,
              replay: (fromSequenceExclusive, throughSequenceInclusive) =>
                orchestrationEngine
                  .readEventsThrough(fromSequenceExclusive, throughSequenceInclusive)
                  .pipe(
                    Stream.filter(isShellRelevantEvent),
                    Stream.mapError((cause) =>
                      toWsRpcError(cause, "Failed to replay shell events"),
                    ),
                  ),
            }).pipe(
              Stream.mapEffect((item) => {
                if (item.kind === "snapshot") {
                  return Effect.succeed(
                    Option.some<OrchestrationShellStreamItem>({
                      kind: "snapshot",
                      snapshot: item.snapshot,
                    }),
                  );
                }
                if (item.kind === "event") {
                  return toShellStreamEvent(item.event);
                }
                if (item.kind === "replay") {
                  return Effect.forEach(item.events, toShellStreamEvent).pipe(
                    Effect.map((resolved) =>
                      Option.some<OrchestrationShellStreamItem>({
                        kind: "replay",
                        events: resolved.filter(Option.isSome).map((entry) => entry.value),
                        highWaterSequence: item.highWaterSequence,
                      }),
                    ),
                  );
                }
                return Effect.succeed(Option.none<OrchestrationShellStreamItem>());
              }),
              Stream.flatMap((item) =>
                Option.isSome(item) ? Stream.succeed(item.value) : Stream.empty,
              ),
              (shell) =>
                input.includeThreadSeen === true
                  ? Stream.merge(
                      // Send missed reads after the client has applied the snapshot or
                      // the entire replay batch and can resolve the affected threads.
                      shell.pipe(
                        Stream.flatMap((item) =>
                          item.kind === "snapshot" || item.kind === "replay"
                            ? Stream.fromIterable<OrchestrationShellStreamItem>([
                                item,
                                ...threadSeenHub.replay(),
                              ])
                            : Stream.succeed(item),
                        ),
                      ),
                      threadSeenHub.subscribe(clientId),
                    )
                  : shell,
            ),
          ),
        [ORCHESTRATION_WS_METHODS.unsubscribeShell]: () => Effect.void,
        [ORCHESTRATION_WS_METHODS.subscribeThread]: (input, { clientId }) =>
          streamAdmission.guard(
            clientId,
            {
              key: `orchestration.thread:${input.threadId}`,
              threadId: input.threadId,
            },
            makeCursorSafeSnapshotLiveStream({
              // Keyed per subscriber: concurrent clients hitting the same
              // stale fence are independent first offenses, not one chain.
              resnapshotEscalation: {
                streamKey: `${clientId}:orchestration.thread:${input.threadId}`,
                tracker: resnapshotEscalationTracker,
              },
              // A client holding cached detail replays only the gap. The journal
              // sequence is global, so confirm a wide gap against this thread's events.
              resumeFromSequence: input.afterSequence,
              resumeReplayFits: (sequenceExclusive, throughSequenceInclusive, limit) =>
                eventStore
                  .canReplayThreadEventsInRange({
                    threadId: input.threadId,
                    sequenceExclusive,
                    throughSequenceInclusive,
                    limit,
                  })
                  .pipe(
                    Effect.mapError((cause) =>
                      toWsRpcError(cause, "Failed to verify thread replay range"),
                    ),
                  ),
              // Opted-in clients get the whole gap as one item and apply it in a
              // single store update, so a stale cached turn does not replay its
              // intermediate states on screen.
              batchReplay: input.batchReplay,
              // A hard-purged thread leaves no rows to replay while the journal
              // head stays above the cursor, so the gap check alone would
              // accept the resume and stream nothing. Falling through to the
              // snapshot path surfaces THREAD_SNAPSHOT_NOT_FOUND instead.
              // The shell read shares the detail loader's active-thread
              // predicate but skips hydrating and validating the transcript,
              // which the resume path would discard for a boolean anyway.
              resumeSubjectExists: projectionReadModelQuery.getThreadShellById(input.threadId).pipe(
                Effect.map(Option.isSome),
                Effect.mapError((cause) =>
                  toWsRpcError(cause, "Failed to verify thread before cursor resume"),
                ),
              ),
              onResnapshotRequired: (report) =>
                recordThreadResnapshotRequired(input.threadId, report),
              subscribeLive: orchestrationEngine.subscribeDomainEvents.pipe(
                Effect.map((stream) =>
                  stream.pipe(
                    Stream.filter((event) => isThreadDetailEventFor(event, input.threadId)),
                    Stream.map(sanitizeOrchestrationEventProviderOptions),
                  ),
                ),
              ),
              liveBufferOptions: {
                label: "orchestration.thread-detail",
                onDroppedEvents: (report) => recordThreadStreamOverflow(input.threadId, report),
              },
              ...(input.progressiveSnapshot === true &&
              input.afterSequence === undefined &&
              projectionReadModelQuery.getThreadDetailPreviewById
                ? {
                    preview: projectionReadModelQuery
                      .getThreadDetailPreviewById(input.threadId)
                      .pipe(
                        Effect.map(
                          Option.map((detail) => ({
                            detail: Option.some(detail),
                            snapshotSequence: detail.snapshotSequence,
                          })),
                        ),
                        Effect.mapError((cause) =>
                          toWsRpcError(cause, "Failed to load thread preview snapshot"),
                        ),
                      ),
                  }
                : {}),
              snapshot: loadThreadDetailSnapshotWithBootstrapWait(input.threadId).pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      projectionReadModelQuery.getSnapshotSequence().pipe(
                        Effect.map(({ snapshotSequence }) => ({
                          detail: Option.none<OrchestrationThreadDetailSnapshot>(),
                          snapshotSequence,
                        })),
                      ),
                    onSome: (detail) =>
                      Effect.succeed({
                        detail: Option.some(detail),
                        snapshotSequence: detail.snapshotSequence,
                      }),
                  }),
                ),
                Effect.mapError((cause) => toWsRpcError(cause, "Failed to load thread snapshot")),
              ),
              snapshotSequence: (snapshot) => snapshot.snapshotSequence,
              getHighWaterSequence: getOrchestrationHighWaterSequence,
              replay: (fromSequenceExclusive, throughSequenceInclusive) =>
                orchestrationEngine
                  .readThreadEventsThrough(
                    input.threadId,
                    fromSequenceExclusive,
                    throughSequenceInclusive,
                    THREAD_DETAIL_EVENT_TYPES,
                  )
                  .pipe(
                    Stream.filter((event) => isThreadDetailEventFor(event, input.threadId)),
                    Stream.map(sanitizeOrchestrationEventProviderOptions),
                    Stream.mapError((cause) =>
                      toWsRpcError(cause, "Failed to replay thread events"),
                    ),
                  ),
            }).pipe(
              // Map whole batches: each RPC chunk waits for the client's ACK, so
              // splitting the live batch into one-event chunks capped a streamed
              // reply at one event per round trip, seconds behind over a relay.
              Stream.mapArrayEffect((items) =>
                // A silently empty snapshot would leave the client waiting forever
                // for thread history; fail identifiably so it can surface the state.
                items.some(
                  (item) => item.kind === "snapshot" && Option.isNone(item.snapshot.detail),
                )
                  ? Effect.fail(
                      new WsRpcError({
                        message: `Thread detail snapshot not found for thread ${input.threadId}.`,
                        code: "THREAD_SNAPSHOT_NOT_FOUND",
                        retryable: false,
                      }),
                    )
                  : Effect.succeed(
                      Arr.map(items, (item): OrchestrationThreadStreamItem => {
                        switch (item.kind) {
                          case "event":
                            return { kind: "event", event: item.event };
                          case "replay":
                            return { kind: "replay", events: item.events };
                          case "preview":
                            return {
                              kind: "preview",
                              snapshot: Option.getOrThrow(item.snapshot.detail),
                            };
                          case "snapshot":
                            return {
                              kind: "snapshot",
                              snapshot: Option.getOrThrow(item.snapshot.detail),
                            };
                        }
                      }),
                    ),
              ),
              trackSidechatVisibility(input.threadId),
            ),
          ),
        [ORCHESTRATION_WS_METHODS.unsubscribeThread]: () => Effect.void,
        [WS_METHODS.subscribeOrchestrationDomainEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "orchestration.domain-events" },
            bufferLiveUiStream(
              orchestrationEngine.streamDomainEvents.pipe(
                Stream.map(sanitizeOrchestrationEventProviderOptions),
              ),
              {
                label: "orchestration.domain-events",
              },
            ),
          ),

        [WS_METHODS.projectsListDirectories]: (input) =>
          rpcEffect(
            workspaceEntries.listDirectories(input),
            "Failed to list workspace directories",
          ),
        [WS_METHODS.projectsSearchEntries]: (input) =>
          rpcEffect(workspaceEntries.search(input), "Failed to search workspace entries"),
        [WS_METHODS.projectsSearchContent]: (input) =>
          rpcEffect(workspaceEntries.searchContent(input), "Failed to search workspace content"),
        [WS_METHODS.projectsPrewarmSearchIndex]: (input) =>
          rpcEffect(
            workspaceEntries.prewarmSearchIndex(input),
            "Failed to prewarm workspace search index",
          ),
        [WS_METHODS.projectsDiscoverScripts]: (input) =>
          rpcEffect(workspaceEntries.discoverScripts(input), "Failed to discover project scripts"),
        [WS_METHODS.projectsSearchLocalEntries]: (input) =>
          rpcEffect(workspaceEntries.searchLocal(input), "Failed to search local entries"),
        [WS_METHODS.projectsReadFile]: (input) =>
          workspaceFileSystem.readFile(input).pipe(
            Effect.mapError((cause) =>
              cause instanceof WorkspacePathIsDirectoryError
                ? new WsRpcError({
                    message: cause.message,
                    code: WORKSPACE_PATH_IS_DIRECTORY_CODE,
                    retryable: false,
                  })
                : toWsRpcError(cause, "Failed to read workspace file"),
            ),
          ),
        [WS_METHODS.projectsSubscribeFileChange]: (input, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: `projects.file-change:${input.cwd}\0${input.relativePath}` },
            watchWorkspaceFile(input).pipe(
              Stream.mapError(
                (cause) =>
                  new WsRpcError({
                    message:
                      cause instanceof Error && cause.message.length > 0
                        ? cause.message
                        : "Failed to watch workspace file",
                    code: "PROJECT_FILE_WATCH_FAILED",
                    retryable: false,
                    cause,
                  }),
              ),
            ),
          ),
        [WS_METHODS.projectsResolveWorkspaceFileReferences]: (input) =>
          rpcEffect(
            workspaceEntries.resolveFileReferences(input),
            "Failed to resolve workspace file references",
          ),
        [WS_METHODS.projectsResolveOutOfRootFileReference]: (input) =>
          rpcEffect(
            Effect.promise(async () => ({
              fullPath: await resolveOutOfRootFileReference({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                homeDir: config.homeDir,
              }),
            })),
            "Failed to resolve file reference outside the workspace",
          ),
        [WS_METHODS.projectsResolveEntry]: (input) =>
          rpcEffect(workspaceEntries.resolveEntry(input), "Failed to resolve workspace entry"),
        [WS_METHODS.projectsCreateLocalFilePreviewGrant]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              // Absolute requests retain their existing explicit-file semantics.
              if (path.isAbsolute(input.path)) {
                return yield* Effect.tryPromise({
                  try: () => createLocalPreviewGrant({ requestedPath: input.path }),
                  catch: toLocalPreviewGrantError,
                });
              }
              let workspaceCwd = input.cwd;
              if (input.threadId !== undefined) {
                workspaceCwd = yield* previewThreadWorkspace(input.threadId);
              }
              if (!workspaceCwd) {
                return yield* new WsRpcError({
                  message: "Relative local files need a workspace or thread.",
                });
              }
              const cwd = yield* canonicalizeProjectWorkspaceRoot(workspaceCwd);
              const worktreeRoots = yield* listLocalPreviewWorktreeRoots({
                cwd,
                requestedPaths: [input.path],
              }).pipe(Effect.provideService(GitCore, git));
              return yield* Effect.tryPromise({
                try: () =>
                  createLocalPreviewGrant({
                    requestedPath: input.path,
                    cwd,
                    homeDir: config.homeDir,
                    worktreeRoots,
                  }),
                catch: toLocalPreviewGrantError,
              });
            }),
            "Failed to create local file preview grant",
          ),
        [WS_METHODS.editorDebugStart]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() => canonicalizeProjectWorkspaceRoot(input.cwd)),
            Effect.andThen((cwd) =>
              rpcEffect(
                Effect.tryPromise({
                  try: (signal) => editorDebug.start(String(clientId), { ...input, cwd }, signal),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Debug launch failed."),
                }),
                "Debug launch failed",
              ),
            ),
          ),
        [WS_METHODS.editorDebugAction]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() =>
              rpcEffect(
                Effect.tryPromise({
                  try: () => editorDebug.action(String(clientId), input),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Debug command failed."),
                }),
                "Debug command failed",
              ),
            ),
          ),
        [WS_METHODS.editorDebugPoll]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() =>
              rpcEffect(
                Effect.try({
                  try: () => editorDebug.poll(String(clientId), input.sessionId, input.after),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Debug session is unavailable."),
                }),
                "Debug session is unavailable",
              ),
            ),
          ),
        [WS_METHODS.editorIntelligence]: (input, { clientId }) =>
          requireNativeEditor.pipe(
            Effect.andThen(() => requireWsOwnerSession),
            Effect.andThen(() => canonicalizeProjectWorkspaceRoot(input.cwd)),
            Effect.andThen((cwd) =>
              rpcEffect(
                Effect.tryPromise({
                  try: async (signal) =>
                    (await getEditorLanguages()).request(
                      String(clientId),
                      { ...input, cwd },
                      signal,
                    ),
                  catch: (cause) =>
                    cause instanceof Error ? cause : new Error("Language service failed."),
                }),
                "Language service failed",
              ),
            ),
          ),
        [WS_METHODS.projectsWriteFile]: (input) =>
          workspaceFileSystem.writeFile(input).pipe(
            Effect.mapError((cause) =>
              cause instanceof WorkspaceFileConflictError
                ? new WsRpcError({
                    message: cause.message,
                    code: WORKSPACE_FILE_WRITE_CONFLICT_CODE,
                    retryable: false,
                  })
                : cause instanceof WorkspaceFileDeletedError
                  ? new WsRpcError({
                      message: cause.message,
                      code: "WORKSPACE_FILE_DELETED",
                      retryable: false,
                    })
                  : toWsRpcError(cause, "Failed to write workspace file"),
            ),
          ),
        [WS_METHODS.projectsRunDevServer]: (input) =>
          rpcEffect(devServerManager.run(input), "Failed to start dev server"),
        [WS_METHODS.projectsStopDevServer]: (input) =>
          rpcEffect(devServerManager.stop(input), "Failed to stop dev server"),
        [WS_METHODS.projectsListDevServers]: () =>
          rpcEffect(devServerManager.list, "Failed to list dev servers"),
        [WS_METHODS.subscribeProjectDevServerEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "projects.dev-servers" },
            Stream.concat(
              Stream.fromEffect(
                devServerManager.list.pipe(
                  Effect.map(
                    (result): ProjectDevServerEvent => ({
                      type: "snapshot",
                      servers: result.servers,
                    }),
                  ),
                ),
              ),
              bufferLiveUiStream(devServerManager.stream, {
                label: "projects.dev-servers",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }),
            ),
          ),
        [WS_METHODS.projectsProvisionFromGitHub]: (input) =>
          bufferLiveUiStream(
            Stream.callback<GitHubProjectProvisionProgressEvent, WsRpcError>((queue) =>
              Effect.gen(function* () {
                const checkout = yield* githubProjectProvisioner.provisionCheckout(input, {
                  publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
                });
                let registrationCommitted = false;
                const registerCheckout = Effect.gen(function* () {
                  yield* Queue.offer(queue, {
                    operationId: input.operationId,
                    kind: "phase",
                    phase: "registering",
                    message: "Adding project to Synara",
                  });

                  const { command: normalizedCommand, prepareWorkspaceRoot } =
                    yield* normalizeDispatchCommand({
                      command: {
                        type: "project.create",
                        commandId: input.commandId,
                        projectId: input.projectId,
                        kind: "project",
                        title: path.basename(checkout.workspaceRoot),
                        workspaceRoot: checkout.workspaceRoot,
                        createWorkspaceRootIfMissing: false,
                        defaultModelSelection: input.defaultModelSelection,
                        spaceId: input.newProjectSpaceId,
                        createdAt: input.createdAt,
                      },
                    });
                  if (normalizedCommand.type !== "project.create") {
                    return yield* Effect.die(
                      new Error("GitHub project provisioning normalized an unexpected command"),
                    );
                  }

                  const existingProjectId = yield* findRegisteredProjectId(
                    normalizedCommand.workspaceRoot,
                  );
                  // Re-adding an existing checkout opens the existing project as-is. In
                  // particular, it must not silently move that project between Spaces;
                  // newProjectSpaceId applies only when project.create runs below.
                  const registration = existingProjectId
                    ? { projectId: existingProjectId, created: false }
                    : yield* dispatchOrchestrationCommand(normalizedCommand).pipe(
                        Effect.map(() => ({ projectId: input.projectId, created: true })),
                        Effect.catch((cause) =>
                          findRegisteredProjectId(normalizedCommand.workspaceRoot).pipe(
                            Effect.flatMap((racedProjectId) =>
                              racedProjectId
                                ? Effect.succeed({ projectId: racedProjectId, created: false })
                                : Effect.fail(cause),
                            ),
                          ),
                        ),
                      );
                  // This assignment is synchronous, so a pending interruption cannot run
                  // recovery between a successful dispatch and recording that fact.
                  registrationCommitted = true;
                  if (registration.created && prepareWorkspaceRoot) {
                    yield* prepareWorkspaceRoot;
                  }

                  return {
                    operationId: input.operationId,
                    repository: checkout.repository,
                    workspaceRoot: normalizedCommand.workspaceRoot,
                    projectId: registration.projectId,
                    checkout: checkout.checkout,
                  } as const;
                }).pipe(
                  Effect.onError(() =>
                    recoverUnregisteredGitHubCheckout({
                      checkout,
                      registrationCommitted,
                      moveWorkspaceRoot: (workspaceRoot, recoveryPath) =>
                        fileSystem.rename(workspaceRoot, recoveryPath),
                    }),
                  ),
                  // Promotion and registration form one critical section. If the client cancels
                  // after cloning, finish registration first so its workspace is never moved out
                  // from under a committed project. Recovery must share the same guarantee.
                  Effect.uninterruptible,
                );

                const result = yield* registerCheckout;
                yield* Queue.offer(queue, {
                  operationId: input.operationId,
                  kind: "completed",
                  result,
                });
                yield* Queue.end(queue);
              }).pipe(
                Effect.catch((cause) =>
                  Queue.fail(queue, toProjectProvisionRpcError(cause)).pipe(Effect.asVoid),
                ),
              ),
            ),
            { label: "projects.github-provision" },
          ),
        [WS_METHODS.studioListThreadOutputs]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              // Self-heal the container folder tree: an accepted create whose deferred scaffold
              // failed (crash, transient FS error) must not leave the workspace without its Outbox
              // forever. mkdir -p is idempotent and cheap, and this endpoint only fires while
              // a group/studio chat's environment panel is actually open. Failures degrade to the
              // empty-list behavior.
              yield* prepareStudioWorkspaceRoot(config.studioWorkspaceRoot).pipe(
                Effect.catch(() => Effect.void),
              );
              // Checkpoints cover Git workspaces; file-change activities preserve the same
              // attribution in the default non-Git container root. Unknown/non-container ids
              // stay empty.
              const context = yield* projectionReadModelQuery.getThreadCheckpointContext(
                input.threadId,
                { includeFileChangeActivityPayloads: true },
              );
              if (Option.isNone(context) || !isGroupContainerKind(context.value.projectKind)) {
                return { entries: [] };
              }
              const workspaceCwd = resolveThreadWorkspaceCwd({
                thread: {
                  projectId: context.value.projectId,
                  envMode: context.value.envMode,
                  worktreePath: context.value.worktreePath,
                  workingDirectory: context.value.workingDirectory,
                },
                projects: [
                  {
                    id: context.value.projectId,
                    kind: context.value.projectKind,
                    workspaceRoot: context.value.workspaceRoot,
                  },
                ],
              });
              if (!workspaceCwd) {
                return { entries: [] };
              }
              return yield* listStudioThreadOutputs({
                workspaceRoot: workspaceCwd,
                checkpoints: context.value.checkpoints,
                ...(context.value.fileChangeActivityPayloads
                  ? { fileChangeActivityPayloads: context.value.fileChangeActivityPayloads }
                  : {}),
              });
            }),
            "Failed to list studio thread outputs",
          ),
        [WS_METHODS.filesystemCreateFolder]: (input) =>
          rpcEffect(workspaceEntries.createFolder(input), "Failed to create folder"),
        [WS_METHODS.filesystemBrowse]: (input) =>
          rpcEffect(workspaceEntries.browse(input), "Failed to browse filesystem"),
        [WS_METHODS.filesystemStat]: (input) =>
          rpcEffect(workspaceEntries.stat(input), "Failed to inspect filesystem path"),
        [WS_METHODS.shellOpenInEditor]: (input) =>
          rpcEffect(open.openInEditor(input), "Failed to open editor"),

        [WS_METHODS.gitGithubRepository]: (input) =>
          rpcEffect(resolveGitHubRepository(git, input.cwd), "Failed to resolve GitHub repository"),
        [WS_METHODS.gitStatus]: (input) =>
          rpcEffect(gitStatusBroadcaster.getStatus(input), "Failed to read git status"),
        [WS_METHODS.gitReadWorkingTreeDiff]: (input) =>
          rpcEffect(gitManager.readWorkingTreeDiff(input), "Failed to read working tree diff"),
        [WS_METHODS.gitBlameLine]: (input) =>
          rpcEffect(gitManager.blameLine(input), "Failed to read git blame"),
        [WS_METHODS.gitReadFileAtRev]: (input) =>
          rpcEffect(gitManager.readFileAtRev(input), "Failed to read file at revision"),
        [WS_METHODS.gitWorkingTreeDiffStats]: (input) =>
          rpcEffect(
            gitManager.readWorkingTreeDiffStats(input),
            "Failed to read working tree diff stats",
          ),
        [WS_METHODS.gitSummarizeDiff]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const settings = yield* serverSettings.getSettings;
              const routing = resolveTextGenerationRouting(settings, input);
              return yield* gitManager.summarizeDiff({
                ...input,
                ...(routing.modelSelection
                  ? { textGenerationModelSelection: routing.modelSelection }
                  : {}),
                ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
              });
            }),
            "Failed to summarize diff",
          ),
        [WS_METHODS.gitPull]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(
              input.cwd,
              git.withMutation(input.cwd, git.pullCurrentBranch(input.cwd)),
            ),
            "Failed to pull branch",
          ),
        [WS_METHODS.gitRunStackedAction]: runGitAction,
        // Summary lookups gate cache misses inside GitHubCli so fresh badge data stays available.
        [WS_METHODS.gitResolvePullRequest]: (input) =>
          rpcEffect(
            gitManager.resolvePullRequest(input, { background: true }),
            "Failed to resolve pull request",
          ),
        // Uncached snapshot polling shares the inbox read queue and rate-limit pause.
        [WS_METHODS.gitPullRequestSnapshot]: (input) =>
          rpcEffect(
            github.withRead(gitManager.pullRequestSnapshot(input)),
            "Failed to load pull request checks and comments",
          ),
        [WS_METHODS.gitPreparePullRequestThread]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(input.cwd, gitManager.preparePullRequestThread(input)),
            "Failed to prepare pull request thread",
          ),
        [WS_METHODS.githubInboxList]: (input) =>
          pullRequestsEffect(
            githubInbox.list(input),
            "Failed to load GitHub pull requests and issues",
          ),
        [WS_METHODS.githubInboxIssueDetail]: (input) =>
          pullRequestsEffect(githubInbox.issueDetail(input), "Failed to load issue"),
        [WS_METHODS.githubInboxIssueComment]: (input) =>
          pullRequestsEffect(githubInbox.issueComment(input), "Could not post the comment"),
        [WS_METHODS.pullRequestsDetail]: (input) =>
          pullRequestsEffect(pullRequests.detail(input), "Failed to load pull request"),
        [WS_METHODS.pullRequestsDiff]: (input) =>
          pullRequestsEffect(pullRequests.diff(input), "Failed to load pull request diff"),
        [WS_METHODS.pullRequestsAction]: (input) =>
          pullRequestsEffect(
            pullRequests.action(input).pipe(
              Effect.tap((result) => {
                const threadId = input.threadId;
                if (input.action !== "reopen" || !threadId) return Effect.void;
                // GitHub has already accepted the reopen. Persist it even if the caller
                // disconnects, and report local refresh failures without failing the action.
                return Effect.gen(function* () {
                  const thread = Option.getOrUndefined(
                    yield* projectionReadModelQuery.getThreadShellById(threadId),
                  );
                  if (!thread || thread.projectId !== result.projectId) return;
                  yield* refreshReopenedThreadPullRequest({
                    thread,
                    repository: result.repository,
                    number: result.number,
                    dispatch: orchestrationEngine.dispatch,
                  });
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("reopened pull request link refresh failed", {
                      threadId,
                      cause: Cause.pretty(cause),
                    }),
                  ),
                  Effect.uninterruptible,
                );
              }),
            ),
            "Pull request action failed",
          ),
        [WS_METHODS.pullRequestsComment]: (input) =>
          pullRequestsEffect(pullRequests.comment(input), "Could not post the comment"),
        [WS_METHODS.pullRequestsEditTitle]: (input) =>
          pullRequestsEffect(pullRequests.editTitle(input), "Could not rename the pull request"),
        [WS_METHODS.pullRequestsSetPinned]: (input) =>
          rpcEffect(pullRequests.setPinned(input), "Failed to update pull request pin"),
        [WS_METHODS.pullRequestsGetAutoFix]: (input) =>
          rpcEffect(pullRequestAutoFix.get(input), "Failed to read Auto-fix CI"),
        [WS_METHODS.pullRequestsSetAutoFix]: (input) =>
          rpcEffect(pullRequestAutoFix.set(input), "Failed to update Auto-fix CI"),
        [WS_METHODS.gitListBranches]: (input) =>
          rpcEffect(git.listBranches(input), "Failed to list branches"),
        [WS_METHODS.gitListRecentCommits]: (input) =>
          rpcEffect(git.listRecentCommits(input), "Failed to list recent commits"),
        // The created worktree is the result; its status/PR refresh runs in the background.
        [WS_METHODS.gitCreateWorktree]: (input) =>
          rpcEffect(
            git
              .withMutation(input.cwd, git.createWorktree(input))
              .pipe(Effect.tap(() => refreshGitStatusInBackground(input.cwd))),
            "Failed to create worktree",
          ),
        [WS_METHODS.gitCreateDetachedWorktree]: (input) =>
          makeDetachedWorktreeSetupStream({
            progressId: input.progressId ?? null,
            create: (onPhase, armRollback) =>
              createDetachedWorktreeForSetup(git, input, onPhase, armRollback),
            refreshStatusInBackground: refreshGitStatusInBackground(input.cwd),
            toError: (cause) => toWsRpcError(cause, "Failed to create detached worktree"),
          }),
        [WS_METHODS.gitRemoveWorktree]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(
              input.cwd,
              git.withMutation(
                input.cwd,
                validateArchiveWorktreeRemoval(input).pipe(
                  Effect.andThen(
                    git.removeWorktree(
                      input.archiveCleanup
                        ? { ...input, force: false, reclaimTemporaryBranch: false }
                        : input,
                    ),
                  ),
                  // Automatic archive cleanup preserves recovery data; an
                  // explicit removal discards snapshots and empty directories.
                  Effect.tap(() =>
                    isManagedWorktreePathCanonical({
                      worktreesDir: config.worktreesDir,
                      worktreePath: input.path,
                    }).pipe(
                      Effect.flatMap((managed) =>
                        !managed
                          ? Effect.void
                          : input.archiveCleanup
                            ? discardEmptyManagedWorktreeParent({
                                worktreesDir: config.worktreesDir,
                                worktreePath: input.path,
                              })
                            : discardManagedWorktreeResidue({
                                worktreesDir: config.worktreesDir,
                                snapshotsDir: managedWorktreeSnapshotsDir(config.homeDir),
                                worktreePath: input.path,
                              }),
                      ),
                      Effect.catch(() => Effect.void),
                    ),
                  ),
                ),
              ),
            ),
            "Failed to remove worktree",
          ),
        [WS_METHODS.gitCreateBranch]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(input.cwd, git.withMutation(input.cwd, git.createBranch(input))),
            "Failed to create branch",
          ),
        [WS_METHODS.gitCheckout]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(
              input.cwd,
              git.withMutation(input.cwd, Effect.scoped(git.checkoutBranch(input))),
            ),
            "Failed to checkout branch",
          ),
        [WS_METHODS.gitStashAndCheckout]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(
              input.cwd,
              git.withMutation(input.cwd, Effect.scoped(git.stashAndCheckout(input))),
            ),
            "Failed to stash and checkout",
          ),
        [WS_METHODS.gitStashDrop]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(input.cwd, git.withMutation(input.cwd, git.stashDrop(input))),
            "Failed to drop stash",
          ),
        [WS_METHODS.gitStashInfo]: (input) =>
          rpcEffect(git.stashInfo(input), "Failed to read stash"),
        [WS_METHODS.gitRemoveIndexLock]: (input) =>
          rpcEffect(
            git.withMutation(input.cwd, git.removeIndexLock(input)),
            "Failed to remove Git index lock",
          ),
        [WS_METHODS.gitInit]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(input.cwd, git.withMutation(input.cwd, git.initRepo(input))),
            "Failed to initialize repository",
          ),
        [WS_METHODS.gitStageFiles]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(
              input.cwd,
              git.withMutation(input.cwd, git.stageFiles(input.cwd, input.paths)),
            ).pipe(Effect.as({ ok: true })),
            "Failed to stage files",
          ),
        [WS_METHODS.gitUnstageFiles]: (input) =>
          rpcEffect(
            refreshGitStatusAfter(
              input.cwd,
              git.withMutation(input.cwd, git.unstageFiles(input.cwd, input.paths)),
            ).pipe(Effect.as({ ok: true })),
            "Failed to unstage files",
          ),
        [WS_METHODS.gitHandoffThread]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const { commandId, threadId, ...gitInput } = input;
              const operation = yield* beginGitHandoff(input);
              if (operation.phase === "pending" || operation.phase === "uncertain") {
                return yield* new WsRpcError({
                  message:
                    operation.phase === "pending"
                      ? "This Git handoff is already running."
                      : "This Git handoff was interrupted before its filesystem result became durable; inspect the repository before retrying.",
                });
              }
              if (operation.phase === "completed") return operation.result;

              const result =
                operation.phase === "git_applied"
                  ? operation.result
                  : yield* refreshGitStatusAfter(
                      input.cwd,
                      gitManager.handoffThread(gitInput).pipe(
                        Effect.catch((error) =>
                          discardPendingGitHandoff(commandId).pipe(
                            Effect.catch(() => Effect.void),
                            Effect.andThen(Effect.fail(error)),
                          ),
                        ),
                      ),
                    ).pipe(Effect.tap((gitResult) => recordGitHandoffResult(commandId, gitResult)));
              yield* dispatchOrchestrationCommand(
                gitHandoffMetadataCommand({ commandId, threadId }, result),
              );
              yield* completeGitHandoff(commandId);
              return result;
            }),
            "Failed to hand off thread",
          ),

        [WS_METHODS.terminalOpen]: (input) =>
          rpcEffect(
            resetTerminalTitleBuffer(input.threadId, input.terminalId ?? DEFAULT_TERMINAL_ID).pipe(
              Effect.andThen(terminalManager.open(input)),
            ),
            "Failed to open terminal",
          ),
        [WS_METHODS.terminalWrite]: (input) =>
          rpcEffect(
            terminalManager.write(input).pipe(
              Effect.tap(() =>
                maybeAutoRenameTerminalThread({
                  threadId: input.threadId,
                  terminalId: input.terminalId ?? DEFAULT_TERMINAL_ID,
                  data: input.data,
                }).pipe(
                  Effect.catch(() => Effect.void),
                  Effect.forkDetach,
                ),
              ),
            ),
            "Failed to write terminal",
          ),
        [WS_METHODS.terminalAckOutput]: (input) =>
          rpcEffect(terminalManager.ackOutput(input), "Failed to acknowledge terminal output"),
        [WS_METHODS.terminalResize]: (input) =>
          rpcEffect(terminalManager.resize(input), "Failed to resize terminal"),
        [WS_METHODS.terminalClear]: (input) =>
          rpcEffect(terminalManager.clear(input), "Failed to clear terminal"),
        [WS_METHODS.terminalRestart]: (input) =>
          rpcEffect(
            resetTerminalTitleBuffer(input.threadId, input.terminalId ?? DEFAULT_TERMINAL_ID).pipe(
              Effect.andThen(terminalManager.restart(input)),
            ),
            "Failed to restart terminal",
          ),
        [WS_METHODS.terminalClose]: (input) =>
          rpcEffect(
            resetTerminalTitleBuffer(input.threadId, input.terminalId ?? null).pipe(
              Effect.andThen(terminalManager.close(input)),
            ),
            "Failed to close terminal",
          ),
        [WS_METHODS.subscribeTerminalEvents]: (_, { clientId }) =>
          // Terminal output is an ordered byte stream with renderer ACK accounting.
          // Keep this lossless: dropping chunks would create holes until reattach.
          streamAdmission.guard(
            clientId,
            { key: "terminal.events" },
            Stream.callback((queue) =>
              Effect.gen(function* () {
                const unsubscribe = yield* terminalManager.subscribe((event) => {
                  Effect.runFork(Queue.offer(queue, event).pipe(Effect.asVoid));
                });
                yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
              }),
            ),
          ),

        [WS_METHODS.providerChatGptConnector]: () =>
          rpcEffect(
            Effect.gen(function* () {
              const chatGptConnector = yield* ChatGptConnector;
              return yield* chatGptConnector.getInfo;
            }),
            "Failed to load the ChatGPT connector state",
          ),
        [WS_METHODS.providerRestartChatGptTunnel]: () =>
          rpcEffect(
            Effect.gen(function* () {
              const chatGptConnector = yield* ChatGptConnector;
              return yield* chatGptConnector.restartTunnel;
            }),
            "Failed to restart the ChatGPT tunnel",
          ),
        [WS_METHODS.providerRotateChatGptSecret]: () =>
          rpcEffect(
            Effect.gen(function* () {
              const chatGptConnector = yield* ChatGptConnector;
              return yield* chatGptConnector.rotateSecret;
            }),
            "Failed to rotate the ChatGPT connector secret",
          ),
        [WS_METHODS.providerOpenChatGptLogin]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const externalBrowser = yield* ChatGptExternalBrowser;
              return yield* Effect.promise(() =>
                openChatGptLogin({
                  externalBrowser,
                  openBrowser: (url) => Effect.runPromise(open.openBrowser(url)),
                  threadId: input.threadId,
                }),
              );
            }),
            "Failed to open the ChatGPT sign-in page",
          ),
        [WS_METHODS.serverGetRuntimeStatus]: () =>
          rpcEffect(readEventLoopStatus, "Failed to read runtime status"),
        [WS_METHODS.serverGetConfig]: () =>
          rpcEffect(loadServerConfig, "Failed to load server config"),
        [WS_METHODS.serverGetEnvironment]: () =>
          rpcEffect(serverEnvironment.getDescriptor, "Failed to load server environment"),
        // The composer pickers of a paired computer (and this one): accounts, no identity.
        [WS_METHODS.serverGetComposerCatalog]: () =>
          rpcEffect(
            Effect.gen(function* () {
              const providers = yield* readProviderStatuses;
              const settings = yield* serverSettings.getSettings;
              return buildComposerCatalog({
                providers,
                providerInstances: settings.providerInstances,
                orchestraMode: true,
                supportsComposerPredictions:
                  (yield* CurrentWsSessionRole) !== "peer" ||
                  isPeerMethodAllowed(
                    WS_METHODS.serverGenerateComposerPrediction,
                    yield* CurrentWsPeerActor,
                  ),
              });
            }),
            "Failed to load the composer catalog",
          ),
        // A paired computer's only way to show this computer's images (DEV-54).
        [WS_METHODS.serverReadAttachment]: (input) =>
          readAttachmentImage(input).pipe(
            Effect.provideService(ServerConfig, config),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(ManagedAttachmentRepository, managedAttachments),
            Effect.flatMap((read) =>
              "result" in read
                ? Effect.succeed(read.result)
                : Effect.fail(
                    new WsRpcError({
                      message:
                        read.refusal === "too-large"
                          ? "The image is too large to show on another computer."
                          : read.refusal === "unsupported-type"
                            ? "Only images can be shown on another computer."
                            : "Attachment not found.",
                      retryable: false,
                    }),
                  ),
            ),
          ),
        // A paired computer's way to show an image file of this computer (markdown images and
        // file links of a thread here); read-only, bounded, raster-only.
        [WS_METHODS.serverReadFileImage]: (input) =>
          Effect.promise(() => readFileImage(input)).pipe(
            Effect.flatMap((read) =>
              "result" in read
                ? Effect.succeed(read.result)
                : Effect.fail(
                    new WsRpcError({
                      message:
                        read.refusal === "too-large"
                          ? "The image is too large to show on another computer."
                          : read.refusal === "unsupported-type"
                            ? "Only images can be shown on another computer."
                            : "Image file not found.",
                      retryable: false,
                    }),
                  ),
            ),
          ),
        // A paired computer attaches an image or file to a message for a thread here: bounded,
        // raster-only for images, staged for this session's principal like `POST /attachments`.
        [WS_METHODS.serverUploadAttachment]: (input) =>
          Effect.gen(function* () {
            return yield* uploadPeerAttachment(input, {
              attachmentsDir: config.attachmentsDir,
              repository: managedAttachments,
              principal: yield* CurrentManagedAttachmentPrincipal,
            });
          }),
        [WS_METHODS.serverDesktopUpdateStatus]: () => desktopUpdates.status,
        [WS_METHODS.serverDesktopUpdate]: (input) => desktopUpdates.action(input),
        [WS_METHODS.serverGetMaintenanceInventory]: () => desktopUpdates.inventory,
        [WS_METHODS.serverGetSettings]: () =>
          rpcEffect(serverSettings.getSettingsView, "Failed to load server settings"),
        [WS_METHODS.serverUpdateSettings]: (input) =>
          rpcEffect(
            updateServerSettingsForSession(input, serverSettings),
            "Failed to update server settings",
          ),
        [WS_METHODS.serverRefreshProviders]: () =>
          rpcEffect(
            providerHealth.refresh.pipe(
              Effect.flatMap(publishProviderStatuses),
              Effect.map((providers) => ({ providers })),
            ),
            "Failed to refresh providers",
          ),
        [WS_METHODS.serverUpdateProvider]: (input) =>
          requireOwnerForProviderUpdate(input).pipe(
            Effect.andThen(providerHealth.updateProvider(input)),
            Effect.flatMap(({ providers }) => publishProviderStatuses(providers)),
            Effect.map((providers) => ({ providers })),
          ),
        [WS_METHODS.serverListExternalMcpIntegrations]: () =>
          rpcEffect(
            requireOwner.pipe(Effect.andThen(externalMcp.listIntegrations())),
            "Failed to list external MCP integrations",
          ),
        [WS_METHODS.serverCreateExternalMcpIntegration]: (input) =>
          rpcEffect(
            requireOwner.pipe(Effect.andThen(externalMcp.createIntegration(input))),
            "Failed to create external MCP integration",
          ),
        [WS_METHODS.serverRevokeExternalMcpIntegration]: (input) =>
          rpcEffect(
            requireOwner.pipe(
              Effect.andThen(externalMcp.revokeIntegration(input.integrationId)),
              Effect.map((revoked) => ({ revoked })),
            ),
            "Failed to revoke external MCP integration",
          ),
        [WS_METHODS.serverRefreshExternalMcpPairing]: (input) =>
          rpcEffect(
            requireOwner.pipe(Effect.andThen(externalMcp.refreshPairing(input))),
            "Failed to refresh external MCP pairing",
          ),
        ...externalMcpBotRpcHandlers,
        [WS_METHODS.serverReadHostedWorkspace]: (input) =>
          rpcEffect(
            requireConnectorsEnabled.pipe(
              Effect.andThen(
                requireLoopbackOwner("").pipe(
                  Effect.as(true),
                  Effect.catch(() => Effect.succeed(false)),
                ),
              ),
              Effect.flatMap((isOwner) =>
                Effect.gen(function* () {
                  if (isOwner) return yield* mcpConnectors.readHostedWorkspace(input.connectorId);
                  return yield* readConfiguredHostedWorkspace(
                    input.connectorId,
                    serverSettings,
                    mcpConnectors,
                  );
                }),
              ),
            ),
            "Failed to read workspace",
          ),
        [WS_METHODS.serverReadHostedBots]: (input) =>
          rpcEffect(
            requireConnectorsEnabled.pipe(
              Effect.andThen(
                requireLoopbackOwner("").pipe(
                  Effect.as(true),
                  Effect.catch(() => Effect.succeed(false)),
                ),
              ),
              Effect.flatMap((isOwner) =>
                readHostedBotsForSession(
                  input,
                  isOwner,
                  serverSettings,
                  mcpConnectors,
                  externalMcp,
                ),
              ),
            ),
            "Failed to read workspace",
          ),
        ...mcpConnectorRpcHandlers,
        [WS_METHODS.serverListWorktrees]: () =>
          rpcEffect(
            pruneManagedWorktrees.pipe(Effect.map((worktrees) => ({ worktrees }))),
            "Failed to list managed worktrees",
          ),
        [WS_METHODS.serverGetStorageUsage]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(rpcEffect(storageManagement.getUsage(input), "Failed to scan storage")),
          ),
        [WS_METHODS.serverCleanupStorage]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(rpcEffect(storageManagement.cleanup(input), "Failed to clean storage")),
          ),
        [WS_METHODS.serverPreviewWebsite]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const cwd = yield* previewThreadWorkspace(input.threadId);
              if (!cwd)
                return yield* new WsRpcError({ message: "This chat has no preview workspace." });
              return yield* Effect.tryPromise({
                try: (signal) => previewWebsite(cwd, input.resource, signal),
                catch: () =>
                  new WsRpcError({
                    message: "This development server is unavailable for this chat.",
                    retryable: false,
                  }),
              });
            }),
            "Unable to preview website",
          ),
        [WS_METHODS.serverListLocalServers]: () =>
          rpcEffect(
            Effect.promise(() => listLocalServers()),
            "Failed to list local servers",
          ),
        [WS_METHODS.serverStopLocalServer]: (input) =>
          rpcEffect(stopLocalServerAndTrackedProjectRun(input), "Failed to stop local server"),
        [WS_METHODS.statsGetProfileStats]: (input) =>
          rpcEffect(profileStatsQuery.getProfileStats(input), "Failed to load profile stats"),
        [WS_METHODS.statsGetProfileTokenStats]: (input) =>
          rpcEffect(
            profileStatsQuery.getProfileTokenStats(input),
            "Failed to load profile token stats",
          ),
        [WS_METHODS.statsGetRecap]: (input) =>
          rpcEffect(recapStatsQuery.getRecap(input), "Failed to load the recap"),
        [WS_METHODS.statsGetUsageAnalytics]: (input) =>
          requireUsageAnalyticsAccess(input.scope).pipe(
            Effect.andThen(() =>
              rpcEffect(
                usageAnalyticsQuery.getUsageAnalytics(input),
                "Failed to load usage analytics",
              ),
            ),
          ),
        [WS_METHODS.serverGetProviderUsageSnapshot]: (input) =>
          rpcEffect(getProviderUsageSnapshot(input), "Failed to load provider usage"),
        [WS_METHODS.serverListProviderUsage]: (input) =>
          rpcEffect(listProviderUsage(input), "Failed to load provider usage"),
        // A paired computer's Usage section for a thread of this computer: windows and labels
        // only (see buildProviderUsageSummary). Never forces a refresh on behalf of a peer.
        [WS_METHODS.serverReadProviderUsageSummary]: (input) =>
          rpcEffect(
            listProviderUsage(input.provider ? { provider: input.provider } : {}).pipe(
              Effect.map((snapshots) => ({ accounts: buildProviderUsageSummary(snapshots) })),
            ),
            "Failed to load provider usage",
          ),
        [WS_METHODS.serverConsumeCodexResetCredit]: (input) =>
          rpcEffect(consumeCodexResetCreditEffect(input), "Failed to use Codex reset"),
        [WS_METHODS.serverGetDiagnostics]: () =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                Effect.gen(function* () {
                  const [projection, fullChildProcesses] = yield* Effect.all([
                    projectionReadModelQuery.getCounts(),
                    Effect.promise(() => readDescendantProcesses(process.pid)),
                  ]);
                  const memory = process.memoryUsage();
                  const diagnostics: ServerDiagnosticsResult = {
                    generatedAt: new Date().toISOString(),
                    process: {
                      pid: process.pid,
                      uptimeSeconds: Math.max(0, Math.round(process.uptime())),
                      memory: {
                        rssBytes: Math.max(0, Math.round(memory.rss)),
                        heapTotalBytes: Math.max(0, Math.round(memory.heapTotal)),
                        heapUsedBytes: Math.max(0, Math.round(memory.heapUsed)),
                        externalBytes: Math.max(0, Math.round(memory.external)),
                        arrayBuffersBytes: Math.max(0, Math.round(memory.arrayBuffers)),
                      },
                    },
                    childProcesses: fullChildProcesses.slice(0, MAX_DIAGNOSTIC_CHILD_PROCESSES),
                    childProcessTotalCount: fullChildProcesses.length,
                    childProcessTotalRssBytes: fullChildProcesses.reduce(
                      (total, processRow) => total + processRow.rssBytes,
                      0,
                    ),
                    projection,
                  };
                  return diagnostics;
                }),
                "Failed to load server diagnostics",
              ),
            ),
          ),
        [WS_METHODS.serverReadThreadDiagnostics]: (input) =>
          requireWsOwnerOrPeerSession.pipe(
            Effect.andThen(
              rpcEffect(readOwnerThreadDiagnostics(input), "Failed to read thread diagnostics"),
            ),
          ),
        [WS_METHODS.serverPrewarmVoice]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const settings = yield* serverSettings.getSettings;
              const instance = resolveProviderInstance(settings, {
                provider: input.provider,
                ...(input.providerInstanceId ? { instanceId: input.providerInstanceId } : {}),
              });
              if (!instance || instance.driver !== input.provider || !instance.enabled) {
                return yield* Effect.fail(
                  new Error(
                    `Voice transcription provider instance '${input.providerInstanceId ?? input.provider}' is unavailable.`,
                  ),
                );
              }
              const adapter = yield* providerAdapterRegistry.getByProvider(instance.driver);
              if (!adapter.prewarmVoice) {
                return yield* Effect.fail(
                  new Error(`Voice transcription is unavailable for provider '${input.provider}'.`),
                );
              }
              const { providerOptions: _ignoredProviderOptions, ...prewarmInput } = input;
              void _ignoredProviderOptions;
              const providerOptions = providerStartOptionsFromInstance(instance);
              return yield* adapter.prewarmVoice({
                ...prewarmInput,
                providerInstanceId: instance.instanceId,
                ...(providerOptions ? { providerOptions } : {}),
              });
            }),
            "Voice transcription prewarm failed",
          ),
        [WS_METHODS.serverTranscribeVoice]: (input) =>
          rpcEffect(
            voiceUploadAdmissionGate.run(
              Effect.gen(function* () {
                const settings = yield* serverSettings.getSettings;
                const instance = resolveProviderInstance(settings, {
                  provider: input.provider,
                  ...(input.providerInstanceId ? { instanceId: input.providerInstanceId } : {}),
                });
                if (!instance || instance.driver !== input.provider || !instance.enabled) {
                  return yield* Effect.fail(
                    new Error(
                      `Voice transcription provider instance '${input.providerInstanceId ?? input.provider}' is unavailable.`,
                    ),
                  );
                }
                const adapter = yield* providerAdapterRegistry.getByProvider(instance.driver);
                if (!adapter.transcribeVoice) {
                  return yield* Effect.fail(
                    new Error(
                      `Voice transcription is unavailable for provider '${input.provider}'.`,
                    ),
                  );
                }
                const { providerOptions: _ignoredProviderOptions, ...transcriptionInput } = input;
                void _ignoredProviderOptions;
                const providerOptions = providerStartOptionsFromInstance(instance);
                return yield* adapter.transcribeVoice({
                  ...transcriptionInput,
                  providerInstanceId: instance.instanceId,
                  ...(providerOptions ? { providerOptions } : {}),
                });
              }),
            ),
            "Voice transcription failed",
          ),
        [WS_METHODS.serverGenerateThreadRecap]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const settings = yield* serverSettings.getSettings;
              // A peer names a thread of this computer; the folder and model come from it,
              // never from the request (see resolveThreadRecapRequest).
              const thread =
                input.threadId === undefined
                  ? undefined
                  : yield* Effect.gen(function* () {
                      const shell = yield* projectionReadModelQuery.getThreadShellById(
                        input.threadId!,
                      );
                      if (Option.isNone(shell)) return undefined;
                      const project = yield* projectionReadModelQuery.getProjectShellById(
                        shell.value.projectId,
                      );
                      return {
                        cwd: resolveThreadWorkspaceCwd({
                          thread: shell.value,
                          projects: Option.isSome(project) ? [project.value] : [],
                        }),
                        modelSelection: shell.value.modelSelection,
                      };
                    });
              const request = resolveThreadRecapRequest({
                role: yield* CurrentWsSessionRole,
                request: input,
                thread,
              });
              if (!request?.cwd) {
                return yield* new WsRpcError({ message: THREAD_RECAP_NEEDS_WORKSPACE_MESSAGE });
              }
              const routing = resolveTextGenerationRouting(settings, request.routingInput);
              return yield* textGeneration.generateThreadRecap({
                cwd: request.cwd,
                newMaterial: input.newMaterial,
                ...(input.previousRecap ? { previousRecap: input.previousRecap } : {}),
                ...(input.currentState ? { currentState: input.currentState } : {}),
                ...(request.codexHomePath ? { codexHomePath: request.codexHomePath } : {}),
                model: routing.model,
                ...(routing.modelSelection ? { modelSelection: routing.modelSelection } : {}),
                ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
              });
            }),
            "Failed to generate thread recap",
          ),
        // Thread-scoped like the other thread reads. The service derives the
        // conversation and provider settings from the supplied IDs.
        [WS_METHODS.serverGenerateComposerPrediction]: (input) =>
          rpcEffect(composerPrediction.generate(input), "Failed to generate a composer suggestion"),
        [WS_METHODS.serverGenerateAutomationIntent]: (input) =>
          rpcEffect(
            Effect.gen(function* () {
              const settings = yield* serverSettings.getSettings;
              const routing = resolveTextGenerationRouting(settings, input);
              return yield* textGeneration.generateAutomationIntent({
                cwd: input.cwd,
                message: input.message,
                ...(input.defaultMode ? { defaultMode: input.defaultMode } : {}),
                nowIso: input.nowIso,
                ...(input.codexHomePath ? { codexHomePath: input.codexHomePath } : {}),
                model: routing.model,
                ...(routing.modelSelection ? { modelSelection: routing.modelSelection } : {}),
                ...(routing.providerOptions ? { providerOptions: routing.providerOptions } : {}),
              });
            }),
            "Failed to generate automation intent",
          ),
        [WS_METHODS.serverUpsertKeybinding]: (input) =>
          rpcEffect(
            keybindings
              .upsertKeybindingRule(input.rule, input.replacing)
              .pipe(
                Effect.map((keybindingsConfig) => ({ keybindings: keybindingsConfig, issues: [] })),
              ),
            "Failed to update keybinding",
          ),
        [WS_METHODS.serverEditKeybindings]: (input) =>
          rpcEffect(
            keybindings
              .editKeybindings(input.edits)
              .pipe(
                Effect.map((keybindingsConfig) => ({ keybindings: keybindingsConfig, issues: [] })),
              ),
            "Failed to update keybindings",
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.lifecycle" },
            Stream.concat(
              Stream.fromEffect(
                lifecycleEvents.snapshot.pipe(
                  Effect.map((snapshot) =>
                    Array.from(snapshot.events).toSorted(
                      (left, right) => left.sequence - right.sequence,
                    ),
                  ),
                ),
              ).pipe(Stream.flatMap(Stream.fromIterable)),
              bufferLiveUiStream(lifecycleEvents.stream, {
                label: "server.lifecycle",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }),
            ).pipe(
              Stream.map(
                (event): ServerLifecycleStreamEvent =>
                  event.type === "welcome"
                    ? { type: "welcome", payload: event.payload }
                    : event.type === "ready"
                      ? { type: "ready", payload: event.payload }
                      : { type: "maintenance", payload: event.payload },
              ),
            ),
          ),
        [WS_METHODS.subscribeServerConfig]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.config" },
            Stream.concat(
              Stream.fromEffect(
                loadServerConfig.pipe(
                  Effect.map(
                    (config): ServerConfigStreamEvent => ({
                      type: "snapshot" as const,
                      config,
                    }),
                  ),
                ),
              ),
              Stream.merge(
                bufferLiveUiStream(keybindings.streamChanges, {
                  label: "server.keybindings",
                  onDroppedEvents: failLiveUiStreamForSnapshotResync,
                }).pipe(
                  Stream.map((event) => ({
                    type: "configUpdated" as const,
                    payload: { issues: event.issues, providers: [] },
                  })),
                ),
                Stream.merge(
                  bufferLiveUiStream(streamProviderStatuses, {
                    label: "server.provider-statuses",
                    onDroppedEvents: failLiveUiStreamForSnapshotResync,
                  }).pipe(
                    Stream.map((providers) => ({
                      type: "providerStatuses" as const,
                      payload: { providers },
                    })),
                  ),
                  Stream.merge(
                    bufferLiveUiStream(serverSettings.streamViews, {
                      label: "server.settings",
                      onDroppedEvents: failLiveUiStreamForSnapshotResync,
                    }).pipe(
                      Stream.map((settings) => ({
                        type: "settingsUpdated" as const,
                        payload: { settings },
                      })),
                    ),
                    // Synara Pro confirmed or lost: clients refetch the config and show or lock
                    // Design and Artifacts. Only access changes ride along.
                    Stream.callback<ServerConfigStreamEvent>((queue) =>
                      Effect.gen(function* () {
                        const unwatch = onProEntitlementChange(() => {
                          Effect.runFork(
                            Queue.offer(queue, {
                              type: "configUpdated",
                              payload: {
                                issues: [],
                                providers: [],
                                designCanvas: designCanvasAccess(),
                                artifacts: artifactAccess(),
                              },
                            }).pipe(Effect.asVoid),
                          );
                        });
                        yield* Effect.addFinalizer(() => Effect.sync(unwatch));
                      }),
                    ),
                  ),
                ),
              ),
            ).pipe(Stream.mapError((cause) => toWsRpcError(cause, "Server config stream failed"))),
          ),
        [WS_METHODS.subscribeServerProviderStatuses]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.provider-statuses" },
            Stream.concat(
              Stream.fromEffect(
                readProviderStatuses.pipe(Effect.map((providers) => ({ providers }))),
              ),
              bufferLiveUiStream(streamProviderStatuses, {
                label: "server.provider-statuses",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }).pipe(Stream.map((providers) => ({ providers }))),
            ),
          ),
        [WS_METHODS.subscribeServerSettings]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.settings" },
            Stream.concat(
              Stream.fromEffect(
                serverSettings.getSettingsView.pipe(Effect.map((settings) => ({ settings }))),
              ),
              bufferLiveUiStream(serverSettings.streamViews, {
                label: "server.settings",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }).pipe(Stream.map((settings) => ({ settings }))),
            ).pipe(
              Stream.mapError((cause) => toWsRpcError(cause, "Server settings stream failed")),
            ),
          ),
        [WS_METHODS.subscribeServerKeepAwake]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "server.keep-awake" },
            Stream.concat(
              Stream.fromEffect(
                keepAwake.getState.pipe(Effect.map((state) => ({ keepAwake: state }))),
              ),
              bufferLiveUiStream(keepAwake.streamChanges, {
                label: "server.keep-awake",
                onDroppedEvents: failLiveUiStreamForSnapshotResync,
              }).pipe(Stream.map((state) => ({ keepAwake: state }))),
            ).pipe(
              Stream.mapError((cause) => toWsRpcError(cause, "Server keep-awake stream failed")),
            ),
          ),

        [WS_METHODS.providerGetComposerCapabilities]: (input) =>
          rpcEffect(
            providerDiscoveryService.getComposerCapabilities(input),
            "Failed to get composer capabilities",
          ),
        [WS_METHODS.providerCompactThread]: (input) =>
          rpcEffect(providerService.compactThread(input), "Failed to compact thread"),
        [WS_METHODS.providerPrewarmThread]: (input) =>
          rpcEffect(
            (input.draft === undefined
              ? prewarmExistingThread(input.threadId)
              : prewarmDraftThread(input.threadId, input.draft)
            ).pipe(Effect.map((started) => ({ started }))),
            "Failed to prewarm the thread's provider",
          ),
        [WS_METHODS.providerClaudeCacheKeepWarm]: (input) =>
          rpcEffect(
            providerService.claudeCacheKeepWarm?.(input) ??
              Effect.succeed({ until: null, lastRefreshAt: null, reason: null }),
            "Failed to configure Claude cache keep-warm",
          ),
        [WS_METHODS.providerListCommands]: (input) =>
          Effect.gen(function* () {
            // A paired computer names an account, workspace and thread; it never supplies a
            // binary, home, endpoint, password or environment for this computer to run with.
            const scoped =
              (yield* CurrentWsSessionRole) === "peer"
                ? {
                    provider: input.provider,
                    ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
                    cwd: input.cwd,
                    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
                    ...(input.forceReload !== undefined ? { forceReload: input.forceReload } : {}),
                  }
                : input;
            return yield* rpcEffect(
              providerDiscoveryService.listCommands(scoped),
              "Failed to list commands",
            );
          }),
        [WS_METHODS.providerListSkills]: (input) =>
          rpcEffect(providerDiscoveryService.listSkills(input), "Failed to list skills"),
        [WS_METHODS.providerListSkillsCatalog]: (input) =>
          rpcEffect(
            Effect.tryPromise(() =>
              discoverSkillsCatalog({
                cwd: input.cwd ?? null,
                homeDir: config.homeDir,
                synaraBaseDir: config.baseDir,
                includeDuplicateOrigins: true,
              }),
            ).pipe(
              Effect.map((skills) => ({
                skills,
                synaraSkillsDir: synaraSkillsDir(config.baseDir),
              })),
            ),
            "Failed to list the skills catalog",
          ),
        [WS_METHODS.providerListPlugins]: (input) =>
          rpcEffect(providerDiscoveryService.listPlugins(input), "Failed to list plugins"),
        [WS_METHODS.providerReadPlugin]: (input) =>
          rpcEffect(providerDiscoveryService.readPlugin(input), "Failed to read plugin"),
        [WS_METHODS.providerListModels]: (input) =>
          Effect.gen(function* () {
            // A paired computer names an account; it never supplies a binary, home, endpoint or
            // environment for this computer to run discovery with.
            const scoped =
              (yield* CurrentWsSessionRole) === "peer"
                ? {
                    provider: input.provider,
                    ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
                    ...(input.refresh !== undefined ? { refresh: input.refresh } : {}),
                  }
                : input;
            return yield* rpcEffect(
              providerDiscoveryService.listModels(scoped),
              "Failed to list models",
            );
          }),
        [WS_METHODS.providerListAgents]: (input) =>
          rpcEffect(providerDiscoveryService.listAgents(input), "Failed to list agents"),
        [WS_METHODS.providerListMcpServers]: (input) =>
          rpcEffect(providerService.listMcpServers(input), "Failed to list MCP servers"),
        [WS_METHODS.providerReloadMcpServers]: (input) =>
          rpcEffect(providerService.reloadMcpServers(input), "Failed to reload MCP servers"),
        [WS_METHODS.providerConnectMcpServer]: (input) =>
          rpcEffect(providerService.connectMcpServer(input), "Failed to connect MCP server"),
        [WS_METHODS.providerDisconnectMcpServer]: (input) =>
          rpcEffect(providerService.disconnectMcpServer(input), "Failed to disconnect MCP server"),
        [WS_METHODS.providerRestartMcpServer]: (input) =>
          rpcEffect(providerService.restartMcpServer(input), "Failed to restart MCP server"),
        [WS_METHODS.providerAddMcpServer]: (input) =>
          rpcEffect(providerService.addMcpServer(input), "Failed to add MCP server"),
        ...accountRpcHandlers,
        ...hostsRpcHandlers,
        ...decisionRpcHandlers,
        ...externalMcpPushRpcHandlers,
        ...secretRequestRpcHandlers,
        ...peersRpcHandlers,
        [WS_METHODS.subscribePeers]: (input, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "peers.state" },
            peersRpcHandlers[WS_METHODS.subscribePeers](input),
          ),
        [WS_METHODS.automationList]: (input) =>
          rpcEffect(automationService.list(input), "Failed to list automations"),
        [WS_METHODS.automationGetMemory]: ({ automationId }) =>
          rpcEffect(automationService.getMemory(automationId), "Failed to load automation memory"),
        [WS_METHODS.automationCreate]: (input) =>
          rpcEffect(automationService.create(input), "Failed to create automation"),
        [WS_METHODS.automationUpdate]: (input) =>
          rpcEffect(automationService.update(input), "Failed to update automation"),
        [WS_METHODS.automationDelete]: (input) =>
          rpcEffect(automationService.delete(input), "Failed to delete automation"),
        [WS_METHODS.automationRunNow]: (input) =>
          rpcEffect(automationService.runNow(input), "Failed to run automation"),
        [WS_METHODS.automationCancelRun]: (input) =>
          rpcEffect(automationService.cancelRun(input), "Failed to cancel automation run"),
        [WS_METHODS.automationMarkRunRead]: (input) =>
          rpcEffect(automationService.markRunRead(input), "Failed to update automation run"),
        [WS_METHODS.automationArchiveRun]: (input) =>
          rpcEffect(automationService.archiveRun(input), "Failed to update automation run"),
        [WS_METHODS.automationResolveProposal]: (input) =>
          rpcEffect(
            automationService.resolveProposal(input),
            "Failed to resolve automation proposal",
          ),
        [WS_METHODS.projectAgentGetOverview]: (input) =>
          rpcEffect(
            projectAgentService
              .getOverview(input, { kind: "user" })
              .pipe(Effect.flatMap(withHubPausePermission)),
            "Failed to load project overview",
          ),
        [WS_METHODS.projectAgentListSummaries]: (input) =>
          rpcEffect(
            projectAgentService.listSummaries(input, { kind: "user" }),
            "Failed to list project agents",
          ),
        [WS_METHODS.projectAgentConfigure]: (input) =>
          // Library fields move real directories and remotes; only the owner
          // session may change them. Other configure fields stay user-level.
          (input.libraryPath !== undefined ||
          input.libraryRemoteUrl !== undefined ||
          input.libraryPushOnChange !== undefined
            ? requireWsOwnerSession
            : Effect.void
          ).pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService.configure(input, { kind: "user" }),
                "Failed to configure project coordinator",
              ),
            ),
          ),
        [WS_METHODS.projectAgentResolveProposal]: (input) =>
          resolveHubProposalAsOwner(projectAgentService, input),
        [WS_METHODS.projectAgentListProposals]: (input) =>
          listHubProposalsAsOwner(projectAgentService, input),
        [WS_METHODS.projectAgentLinkProject]: (input) =>
          rpcEffect(
            projectAgentService.linkProject(input, { kind: "user" }),
            "Failed to link repository",
          ),
        [WS_METHODS.projectAgentUnlinkProject]: (input) =>
          rpcEffect(
            projectAgentService.unlinkProject(input, { kind: "user" }),
            "Failed to unlink repository",
          ),
        [WS_METHODS.projectAgentMoveThreadToHub]: (input) =>
          rpcEffect(
            projectAgentService.moveThreadToHub(input, { kind: "user" }),
            "Failed to move the thread to the hub",
          ),
        [WS_METHODS.projectAgentPauseGroup]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService
                  .pauseGroup(input, { kind: "user" })
                  .pipe(Effect.flatMap(withHubPausePermission)),
                "Failed to pause hub",
              ),
            ),
          ),
        [WS_METHODS.projectAgentResumeGroup]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService
                  .resumeGroup(input, { kind: "user" })
                  .pipe(Effect.flatMap(withHubPausePermission)),
                "Failed to resume hub",
              ),
            ),
          ),
        [WS_METHODS.projectAgentArchiveGroup]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService.archiveGroup(input, { kind: "user" }),
                "Failed to archive hub",
              ),
            ),
          ),
        [WS_METHODS.projectAgentUnarchiveGroup]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService.unarchiveGroup(input, { kind: "user" }),
                "Failed to unarchive hub",
              ),
            ),
          ),
        [WS_METHODS.projectAgentRestartCoordinator]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService.restartCoordinator(input, { kind: "user" }),
                "Failed to restart coordinator",
              ),
            ),
          ),
        [WS_METHODS.projectAgentClearGroup]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService.clearGroup(input, { kind: "user" }),
                "Failed to clear hub",
              ),
            ),
          ),
        [WS_METHODS.projectAgentDeleteGroup]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                projectAgentService.deleteGroup(input, { kind: "user" }),
                "Failed to delete hub",
              ),
            ),
          ),
        [WS_METHODS.projectAgentStartGoal]: (input) =>
          rpcEffect(
            projectAgentService.startGoal(input, { kind: "user" }),
            "Failed to start project goal",
          ),
        [WS_METHODS.projectAgentUpdateGoal]: (input) =>
          rpcEffect(
            projectAgentService.updateGoal(input, { kind: "user" }),
            "Failed to update project goal",
          ),
        [WS_METHODS.projectAgentPauseGoal]: (input) =>
          rpcEffect(
            projectAgentService.pauseGoal(input, { kind: "user" }),
            "Failed to pause project goal",
          ),
        [WS_METHODS.projectAgentResumeGoal]: (input) =>
          rpcEffect(
            projectAgentService.resumeGoal(input, { kind: "user" }),
            "Failed to resume project goal",
          ),
        [WS_METHODS.projectAgentStopGoal]: (input) =>
          rpcEffect(
            projectAgentService.stopGoal(input, { kind: "user" }),
            "Failed to stop project goal",
          ),
        [WS_METHODS.projectAgentListTasks]: (input) =>
          rpcEffect(
            projectAgentService.listTasks(input, { kind: "user" }),
            "Failed to list project tasks",
          ),
        [WS_METHODS.projectAgentCreateTask]: (input) =>
          rpcEffect(
            projectAgentService.createTask(input, { kind: "user" }),
            "Failed to create project task",
          ),
        [WS_METHODS.projectAgentUpdateTask]: (input) =>
          rpcEffect(
            projectAgentService.updateTask(input, { kind: "user" }),
            "Failed to update project task",
          ),
        [WS_METHODS.projectAgentListEvidence]: (input) =>
          rpcEffect(
            projectAgentService.listEvidence(input, { kind: "user" }),
            "Failed to list task evidence",
          ),
        [WS_METHODS.projectAgentListThreadIndex]: (input) =>
          rpcEffect(
            projectAgentService.listThreadIndex(input, { kind: "user" }),
            "Failed to list project threads",
          ),
        [WS_METHODS.projectAgentExcludeThread]: (input) =>
          rpcEffect(
            projectAgentService.excludeThread(input, { kind: "user" }),
            "Failed to update thread coverage",
          ),
        [WS_METHODS.projectAgentBackfillSummaries]: (input) =>
          rpcEffect(
            projectAgentService.backfillSummaries(input, { kind: "user" }),
            "Failed to backfill project summaries",
          ),
        [WS_METHODS.projectAgentListActivity]: (input) =>
          rpcEffect(
            projectAgentService.listActivity(input, { kind: "user" }),
            "Failed to list project activity",
          ),
        [WS_METHODS.projectAgentListDocuments]: (input) =>
          rpcEffect(
            projectAgentService.listDocuments(input, { kind: "user" }),
            "Failed to list project documents",
          ),
        [WS_METHODS.projectAgentReadDocument]: (input) =>
          rpcEffect(
            projectAgentService.readDocument(input, { kind: "user" }),
            "Failed to read project document",
          ),
        [WS_METHODS.projectAgentWriteDocument]: (input) =>
          rpcEffect(
            projectAgentService.writeDocument(input, { kind: "user" }),
            "Failed to write project document",
          ),
        [WS_METHODS.projectAgentExportDocuments]: (input) =>
          rpcEffect(
            projectAgentService.exportDocuments(input, { kind: "user" }),
            "Failed to export project documents",
          ),
        [WS_METHODS.projectAgentRefreshDigest]: (input) =>
          rpcEffect(
            projectAgentService.refreshDigest(input, { kind: "user" }),
            "Failed to refresh project digest",
          ),
        [WS_METHODS.projectAgentLibraryList]: (input) =>
          rpcEffect(
            withLibraryRootLock(
              input.projectId,
              Effect.gen(function* () {
                const { root, libraryIsManaged } = yield* resolveGroupLibrary(input.projectId);
                const page = yield* withLibraryQueue(
                  root,
                  Effect.gen(function* () {
                    yield* ensureLibraryRepo(git, root, input.projectId, {
                      isManaged: libraryIsManaged,
                    });
                    if (input.query)
                      return yield* searchLibraryEntries(root, { ...input, query: input.query });
                    return { entries: yield* listLibraryEntries(root, input.relativePath) };
                  }),
                );
                return { root, ...page };
              }),
            ),
            "Failed to list the hub library",
          ),
        [WS_METHODS.projectAgentLibraryMkdir]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                withLibraryRootLock(
                  input.projectId,
                  Effect.gen(function* () {
                    const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                      input.projectId,
                    );
                    return yield* withLibraryQueue(
                      root,
                      Effect.gen(function* () {
                        yield* ensureLibraryRepo(git, root, input.projectId, {
                          isManaged: libraryIsManaged,
                        });
                        yield* createLibraryDirectory(root, input.relativePath);
                        const { commitSha } = yield* commitLibraryChange(
                          git,
                          root,
                          `Create ${input.relativePath}`,
                        );
                        yield* pushGroupLibraryInBackground(root, agentConfig);
                        return { commitSha };
                      }),
                    );
                  }),
                ),
                "Failed to create the library folder",
              ),
            ),
          ),
        [WS_METHODS.projectAgentLibraryRename]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                withLibraryRootLock(
                  input.projectId,
                  Effect.gen(function* () {
                    const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                      input.projectId,
                    );
                    return yield* withLibraryQueue(
                      root,
                      Effect.gen(function* () {
                        yield* ensureLibraryRepo(git, root, input.projectId, {
                          isManaged: libraryIsManaged,
                        });
                        yield* renameLibraryEntry(root, input.from, input.to);
                        const { commitSha } = yield* commitLibraryChange(
                          git,
                          root,
                          `Rename ${input.from} to ${input.to}`,
                        );
                        yield* pushGroupLibraryInBackground(root, agentConfig);
                        return { commitSha };
                      }),
                    );
                  }),
                ),
                "Failed to rename the library entry",
              ),
            ),
          ),
        [WS_METHODS.projectAgentLibraryDelete]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                withLibraryRootLock(
                  input.projectId,
                  Effect.gen(function* () {
                    const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                      input.projectId,
                    );
                    return yield* withLibraryQueue(
                      root,
                      Effect.gen(function* () {
                        yield* ensureLibraryRepo(git, root, input.projectId, {
                          isManaged: libraryIsManaged,
                        });
                        yield* deleteLibraryEntry(root, input.relativePath);
                        const { commitSha } = yield* commitLibraryChange(
                          git,
                          root,
                          `Delete ${input.relativePath}`,
                        );
                        yield* pushGroupLibraryInBackground(root, agentConfig);
                        return { commitSha };
                      }),
                    );
                  }),
                ),
                "Failed to delete the library entry",
              ),
            ),
          ),
        [WS_METHODS.projectAgentLibraryHistory]: (input) =>
          rpcEffect(
            withLibraryRootLock(
              input.projectId,
              Effect.gen(function* () {
                const { root, libraryIsManaged } = yield* resolveGroupLibrary(input.projectId);
                const commits = yield* withLibraryQueue(
                  root,
                  Effect.gen(function* () {
                    yield* ensureLibraryRepo(git, root, input.projectId, {
                      isManaged: libraryIsManaged,
                    });
                    const relativePath =
                      input.relativePath === undefined
                        ? undefined
                        : yield* normalizeLibraryRelativePath(input.relativePath);
                    return yield* libraryHistory(git, root, relativePath);
                  }),
                );
                return { root, commits };
              }),
            ),
            "Failed to load library history",
          ),
        [WS_METHODS.projectAgentLibraryRestore]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(
              rpcEffect(
                withLibraryRootLock(
                  input.projectId,
                  Effect.gen(function* () {
                    const { root, agentConfig, libraryIsManaged } = yield* resolveGroupLibrary(
                      input.projectId,
                    );
                    return yield* withLibraryQueue(
                      root,
                      Effect.gen(function* () {
                        yield* ensureLibraryRepo(git, root, input.projectId, {
                          isManaged: libraryIsManaged,
                        });
                        const relativePath = yield* normalizeLibraryRelativePath(
                          input.relativePath,
                        );
                        const result = yield* restoreLibraryEntry(
                          git,
                          root,
                          relativePath,
                          input.sha,
                        );
                        yield* pushGroupLibraryInBackground(root, agentConfig);
                        return result;
                      }),
                    );
                  }),
                ),
                "Failed to restore the library entry",
              ),
            ),
          ),
        [WS_METHODS.projectAgentLibraryStatus]: (input) =>
          rpcEffect(
            withLibraryRootLock(
              input.projectId,
              Effect.gen(function* () {
                const { root, agentConfig } = yield* resolveGroupLibrary(input.projectId);
                const pushStatus = yield* readLibraryPushStatus(root);
                return {
                  root,
                  remoteConfigured: typeof agentConfig?.libraryRemoteUrl === "string",
                  lastPushAt: pushStatus.lastPushAt,
                  lastPushError: pushStatus.lastPushError,
                };
              }),
            ),
            "Failed to load library status",
          ),
        [WS_METHODS.projectAgentResolveWorker]: (input) =>
          rpcEffect(
            projectAgentService.resolveWorkerAlert(input, { kind: "user" }),
            "Failed to resolve worker alert",
          ),
        [WS_METHODS.subscribeProjectAgentEvents]: (input, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: `projectAgent.events:${input.projectId}` },
            projectAgentService
              .streamEvents(input)
              .pipe(Stream.mapError((cause) => toWsRpcError(cause, "Project event stream failed"))),
          ),
        ...makeMatesRpcHandlers(mateService, peerMateCardKindLookup),
        [WS_METHODS.subscribeMatesEvents]: (_, { clientId }) =>
          mateService
            ? streamAdmission.guard(
                clientId,
                { key: "mates.events" },
                mateService
                  .streamEvents()
                  .pipe(
                    Stream.mapError((cause) => toWsRpcError(cause, "Mates event stream failed")),
                  ),
              )
            : Stream.fail(
                toWsRpcError(
                  new MateServiceError({ message: MATES_UNAVAILABLE_MESSAGE, code: "unavailable" }),
                  MATES_UNAVAILABLE_MESSAGE,
                ),
              ),
        [WS_METHODS.inboxRecapsList]: (input) =>
          rpcEffect(
            withChatRecaps((recaps) => recaps.list(input)),
            "Failed to list the chat recaps",
          ),
        [WS_METHODS.inboxRecapsMarkRead]: (input) =>
          rpcEffect(
            withChatRecaps((recaps) => recaps.markRead(input)),
            "Failed to mark the recaps read",
          ),
        [WS_METHODS.inboxRecapsMarkAllRead]: () =>
          rpcEffect(
            withChatRecaps((recaps) => recaps.markAllRead()),
            "Failed to mark the recaps read",
          ),
        [WS_METHODS.subscribeInboxRecapsEvents]: (_, { clientId }) =>
          chatRecapService
            ? streamAdmission.guard(
                clientId,
                { key: "inbox.recaps.events" },
                chatRecapService
                  .streamEvents()
                  .pipe(
                    Stream.mapError((cause) => toWsRpcError(cause, "Chat recap stream failed")),
                  ),
              )
            : Stream.fail(toWsRpcError(chatRecapsUnavailable(), CHAT_RECAPS_UNAVAILABLE_MESSAGE)),
        [WS_METHODS.subscribeAutomationEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "automation.events" },
            Stream.merge(
              Stream.fromEffect(
                automationService.list({}).pipe(
                  Effect.map(({ definitions, runs, memories }) => ({
                    type: "snapshot" as const,
                    definitions,
                    runs,
                    memories,
                  })),
                ),
              ),
              automationService.streamEvents,
            ).pipe(
              Stream.mapError((cause) => toWsRpcError(cause, "Automation event stream failed")),
            ),
          ),
        ...canvasRpcHandlers,
        ...todoRpcHandlers,
        // The host operation consumes the value without publishing it as activity.
        [WS_METHODS.secretRequestAnswer]: (input) =>
          Effect.tryPromise({
            try: (signal) => secretRequestGate.answer(input, signal),
            catch: (cause) =>
              new WsRpcError({
                message:
                  cause instanceof SecretRequestError
                    ? cause.message
                    : "Could not deliver the secret.",
              }),
          }),

        [WS_METHODS.externalCliSessionsList]: () => listExternalCliSessions(externalCliSessions),
        [WS_METHODS.externalCliSessionsImport]: ({ sessionId }) =>
          rpcEffect(
            importExternalCliSession(externalCliSessions, sessionId, (source) =>
              projectImports.importNativeSession({
                provider: source.provider === "claude" ? "claudeAgent" : "codex",
                externalId: source.nativeId,
              }),
            ),
            "Failed to import the CLI session",
          ),
        [WS_METHODS.subscribeExternalCliSessions]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "externalCliSessions.events" },
            streamExternalCliSessions(externalCliSessions),
          ),

        [WS_METHODS.mindList]: (input) =>
          rpcEffect(
            // Omitted projectId returns one weight-desc global page (capped,
            // `count` the true total so the UI can tell when it is truncated).
            mindService.list(input),
            "Failed to list memories",
          ),
        [WS_METHODS.mindSearch]: (input) =>
          rpcEffect(mindService.search(input), "Failed to search memories"),
        [WS_METHODS.mindForget]: (input) =>
          rpcEffect(
            mindService
              .forget({
                projectId: input.projectId,
                memoryId: input.memoryId,
                // The UI has no thread context; journal actor is the plain user.
                actor: { kind: "user" },
                threadId: null,
                turnId: null,
              })
              .pipe(Effect.asVoid),
            "Failed to forget memory",
          ),
        [WS_METHODS.mindSetPinned]: (input) =>
          rpcEffect(
            mindService.setPinned({
              projectId: input.projectId,
              memoryId: input.memoryId,
              pinned: input.pinned,
              actor: { kind: "user" },
              threadId: null,
              turnId: null,
            }),
            "Failed to update memory pin",
          ),
        [WS_METHODS.mindAffirm]: (input) =>
          rpcEffect(
            mindService.affirm({ projectId: input.projectId, memoryId: input.memoryId }),
            "Failed to affirm memory",
          ),
        [WS_METHODS.mindUpdate]: (input) =>
          rpcEffect(
            mindService.update({
              projectId: input.projectId,
              memoryId: input.memoryId,
              text: input.text,
              type: input.type,
              // The UI has no thread context; journal actor is the plain user.
              actor: { kind: "user" },
              threadId: null,
              turnId: null,
            }),
            "Failed to update memory",
          ),
        [WS_METHODS.mindCreate]: (input) => createMindMemory(mindService, input),
        [WS_METHODS.mindHistory]: (input) =>
          rpcEffect(
            mindService.history({ projectId: input.projectId, memoryId: input.memoryId }),
            "Failed to load memory history",
          ),
        [WS_METHODS.mindProfileGet]: (input) =>
          rpcEffect(
            mindService.profileGet({ projectId: input.projectId }),
            "Failed to load project profile",
          ),
        [WS_METHODS.mindProfileSet]: (input) =>
          rpcEffect(
            // The UI has no thread context; profiles are user-only with no journal row.
            mindService.profileSet({
              projectId: input.projectId,
              text: input.text,
              optedIn: input.optedIn,
            }),
            "Failed to save project profile",
          ),

        ...makeWsDeviceHandlers(deviceService),
        [DEVICE_WS_METHODS.subscribeEvents]: (_, { clientId }) =>
          streamAdmission.guard(
            clientId,
            { key: "device.events" },
            // Device pushes are lossy by design: thread state is a versioned
            // full snapshot, so a client that falls behind converges on the
            // next one rather than needing every intermediate state.
            //
            // `Stream.never`, not `Stream.empty`, where no device engine can
            // run. This is an infinite subscription, and the client treats one
            // that completes as a zombie socket: it forces a full reconnect to
            // recover it, and an empty stream completes instantly, so the pair
            // loops. That churn restarts every other subscription with it,
            // which is how unrelated RPCs began missing their replies on Linux
            // CI. Staying open and silent is what "no events will ever arrive"
            // actually means.
            //
            // Gated on `supported`, not just on the service existing: the layer
            // is provided on every platform so callers need not branch on null,
            // and off darwin it resolves to a service whose backend reports
            // unsupported-platform. `makeWsDeviceHandlers` already branches the
            // same way.
            deviceService?.supported !== true
              ? Stream.never
              : bufferLiveUiStream(
                  Stream.callback<DeviceEvent>((queue) =>
                    Effect.gen(function* () {
                      const unsubscribe = deviceService.manager.onEvent((event) => {
                        Effect.runFork(Queue.offer(queue, event).pipe(Effect.asVoid));
                      });
                      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
                    }),
                  ),
                  { label: "device.events" },
                ),
          ),

        ...computerHandlers,
        [COMPUTER_WS_METHODS.getAuditHistory]: (input) =>
          requireWsOwnerSession.pipe(
            Effect.andThen(computerHandlers[COMPUTER_WS_METHODS.getAuditHistory](input)),
          ),
        [COMPUTER_WS_METHODS.getThreadState]: (input, { headers }) =>
          Effect.suspend(() => {
            computerInterests.watch(
              Headers.get(headers, WS_CONNECTION_SESSION_HEADER),
              input.threadId,
            );
            return computerHandlers[COMPUTER_WS_METHODS.getThreadState](input);
          }),
        [COMPUTER_WS_METHODS.subscribeEvents]: (_, { clientId, headers }) =>
          streamAdmission.guard(
            clientId,
            { key: "computer.events" },
            computerService?.supported !== true
              ? Stream.never
              : bufferLiveUiStream(
                  Stream.callback<ComputerEvent>((queue) =>
                    Effect.gen(function* () {
                      const connectionKey = Headers.get(headers, WS_CONNECTION_SESSION_HEADER);
                      const unsubscribe = computerInterests.subscribe(
                        connectionKey,
                        computerService.manager.onEvent.bind(computerService.manager),
                        (event) => {
                          Effect.runFork(Queue.offer(queue, event).pipe(Effect.asVoid));
                        },
                      );
                      // Socket cleanup owns interests; a stream retry only
                      // replaces its listener and must retain every live view.
                      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
                    }),
                  ),
                  { label: "computer.events" },
                ),
          ),
      });
    }).pipe(
      // #267: mask known secrets in thread/terminal read responses (allowlist).
      Effect.flatMap((handlers) =>
        Effect.gen(function* () {
          const registry = yield* SecretValueRegistry;
          return withReadResponseSecretScrub(handlers, registry.scrubKnownSecrets);
        }),
      ),
    ),
  );

const peerMaintenanceGrantsLayer = Layer.effect(
  PeerMaintenanceGrants,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return companionMaintenanceGrants(
      makeCompanionAdmin(companionDirectory(SERVER_DESKTOP_FLAVOR, config.baseDir)),
    );
  }),
);

// One limiter per server: the install cooldown is per machine, the hourly budget per peer.
const peerMaintenanceRelayGuardLayer = Layer.effect(
  PeerMaintenanceRelayGuard,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return makeMaintenanceRelayGuard({ audit: makeMaintenanceAuditFileSink(config.logsDir) });
  }),
);

export const makeWsRpcLayer = () =>
  Layer.merge(
    makeWsRpcHandlersLayer(),
    wsRequestAdmissionMiddlewareLayer.pipe(
      Layer.provide(Layer.merge(peerMaintenanceGrantsLayer, peerMaintenanceRelayGuardLayer)),
    ),
  );

const makeRpcWebSocketHttpEffect = Effect.gen(function* () {
  // Keep handler-owned jobs alive for the HTTP server lifetime. Effect.provide
  // with a Layer would close its build scope as soon as this constructor returns.
  const handlers = yield* Layer.buildWithScope(
    makeWsRpcLayer().pipe(
      Layer.provideMerge(
        Layer.succeed(
          RpcSerialization.RpcSerialization,
          withoutWsConnectionSessionHeaders(RpcSerialization.json),
        ),
      ),
    ),
    yield* Effect.scope,
  );
  return yield* RpcServer.toHttpEffectWebsocket(AdmittedWsFeatureRpcGroup, {
    spanPrefix: "ws.rpc",
    spanAttributes: {
      "rpc.transport": "websocket",
      "rpc.system": "effect-rpc",
    },
    // JSON keeps the wire format symmetric with any web build. A serialization
    // mismatch on this single multiplexed socket is a hard connect failure, and the
    // desktop/dev setup routinely runs server and web on independently-built copies.
  }).pipe(Effect.provide(handlers));
});

const makeBootstrapWebSocketHttpEffect = RpcServer.toHttpEffectWebsocket(WsBootstrapRpcGroup, {
  spanPrefix: "ws.bootstrap",
  spanAttributes: {
    "rpc.transport": "websocket",
    "rpc.system": "effect-rpc",
  },
}).pipe(
  Effect.provide(
    WsBootstrapRpcGroup.toLayer(
      Effect.succeed(
        WsBootstrapRpcGroup.of({
          [WS_BOOTSTRAP_METHOD]: negotiateWsCompatibility,
        }),
      ),
    ).pipe(Layer.provideMerge(RpcSerialization.layerJson)),
  ),
);

function trustedWebSocketRequestUrl(
  request: HttpServerRequest.HttpServerRequest,
  config: ServerConfigShape,
): URL | null {
  const url = HttpServerRequest.toURL(request);
  return url &&
    !shouldRejectUntrustedRequestOrigin({
      rawOrigin: request.headers.origin,
      requestOrigin: url.origin,
      config,
    })
    ? url
    : null;
}

export function authenticateRpcWebSocketUpgrade(input: {
  readonly config: Pick<ServerConfigShape, "authToken" | "host" | "publicUrl">;
  readonly legacyToken: string | null;
  readonly request: AuthRequest;
  readonly sessionCookieName: string;
  readonly serverAuth: Pick<ServerAuthShape, "authenticateWebSocketUpgrade">;
  readonly remoteSessions: RemoteSessionRegistry;
}): Effect.Effect<AuthenticatedSession | null, AuthError> {
  const explicitCredential =
    input.request.url?.searchParams.has("wsToken") ||
    input.request.headers.authorization ||
    Boolean(input.request.cookies[input.sessionCookieName]);
  const route = (remoteBillingEnforced: boolean): "local" | "authenticate" => {
    // The local desktop retains its private-token authority even with a stale browser cookie.
    if (remoteBillingEnforced && isTrustedLocalServerToken(input.config, input.legacyToken))
      return "local";
    // An explicit client ticket must retain its client role even on an otherwise
    // accountless loopback server. Never promote an authenticated remote bridge.
    if (explicitCredential) return "authenticate";
    if (
      !remoteBillingEnforced &&
      (!requiresWebSocketAuthentication(input.config) ||
        (isLoopbackHost(input.config.host) &&
          !input.config.publicUrl &&
          input.legacyToken === input.config.authToken))
    )
      return "local";
    return "authenticate";
  };
  return decideWithBillingPolicy(input.remoteSessions, route).pipe(
    Effect.flatMap((decision) =>
      decision === "local"
        ? Effect.succeed(null)
        : input.serverAuth.authenticateWebSocketUpgrade(input.request),
    ),
  );
}

/**
 * The peer route header names the companion bridge session behind a `peer`
 * connection (UPD-04). It counts only once the desktop token downgraded the
 * connection; on any other role it is ignored, and a malformed value is none.
 */
export function peerRouteSession(
  role: WsSessionRole,
  routeHeader: string | undefined,
): { readonly peerId?: string } {
  return role === "peer" && routeHeader !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(routeHeader)
    ? { peerId: routeHeader }
    : {};
}

/**
 * The actor header the companion attested on a `peer` connection (BOTN-D09). Like the
 * route header it counts only once the desktop token downgraded the connection, and
 * only the exact `human` value is a human: absent or forged is `agent`.
 */
export function peerActorSession(
  role: WsSessionRole,
  actorHeader: string | undefined,
): { readonly peerActor?: WsPeerActor } {
  if (role !== "peer") return {};
  return {
    peerActor: actorHeader === WS_PEER_ACTOR_HUMAN ? WS_PEER_ACTOR_HUMAN : WS_PEER_ACTOR_AGENT,
  };
}

/**
 * Role of an unauthenticated local connection. Only the desktop's private
 * token can downgrade it to `peer`; the scope header alone has no effect.
 */
export function localRpcWebSocketSessionRole(
  config: Pick<ServerConfigShape, "authToken" | "host" | "publicUrl">,
  legacyToken: string | null,
  scopeHeader: string | undefined,
): WsSessionRole {
  return scopeHeader === WS_SESSION_SCOPE_PEER && isTrustedLocalServerToken(config, legacyToken)
    ? "peer"
    : "owner";
}

/**
 * Apply the feature socket's authentication policy to the separate device
 * frame socket. The desktop bridge still supplies the loopback-only legacy
 * `?token=` credential, so this path must share the same compatibility rule as
 * the RPC socket rather than calling ServerAuth directly.
 */
export function authorizeDeviceFrameWebSocketUpgrade(input: {
  readonly config: Pick<ServerConfigShape, "authToken" | "host" | "publicUrl">;
  readonly legacyToken: string | null;
  readonly request: AuthRequest;
  readonly sessionCookieName: string;
  readonly serverAuth: Pick<ServerAuthShape, "authenticateWebSocketUpgrade">;
  readonly remoteSessions: RemoteSessionRegistry;
}): Effect.Effect<boolean> {
  return authenticateRpcWebSocketUpgrade(input).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
}

/** Computer still frames use the same trusted-origin and authentication policy. */
export const authorizeComputerFrameWebSocketUpgrade = authorizeDeviceFrameWebSocketUpgrade;

export function makeWebsocketRpcRouteLayer<R>(
  rpcWebSocketHttpEffectSource: Effect.Effect<
    Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >,
    never,
    R
  >,
) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const rpcWebSocketHttpEffect = yield* rpcWebSocketHttpEffectSource;
      const connectionSessions = yield* WsConnectionSessions;
      const router = yield* HttpRouter.HttpRouter;
      // RPC handlers run on fibers forked from the layer-build scope, not from
      // this per-connection fiber, so the authenticated session cannot be
      // provided as a plain service around rpcWebSocketHttpEffect. Instead the
      // session is registered for the connection's lifetime and its key is
      // injected as a synthetic upgrade header; the admission middleware
      // resolves it back into handler-scoped services on every request.
      const runWithConnectionSession = (
        request: HttpServerRequest.HttpServerRequest,
        session: WsConnectionSession,
      ) =>
        Effect.gen(function* () {
          const sessionKey = yield* connectionSessions.register(session);
          return yield* rpcWebSocketHttpEffect.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              request.modify({
                headers: Headers.set(request.headers, WS_CONNECTION_SESSION_HEADER, sessionKey),
              }),
            ),
          );
        });
      yield* router.add(
        "GET",
        WS_FEATURE_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const config = yield* ServerConfig;
          const serverAuth = yield* ServerAuth;
          const sessions = yield* SessionCredentialService;
          const remoteSessions = yield* RemoteSessionRegistryService;
          const url = trustedWebSocketRequestUrl(request, config);
          if (!url) {
            return HttpServerResponse.text("Forbidden", { status: 403 });
          }
          const compatibilityError = validateWsFeatureCompatibility(url.searchParams);
          if (compatibilityError) {
            return HttpServerResponse.jsonUnsafe(compatibilityError, {
              status: 426,
              headers: { "Cache-Control": "no-store" },
            });
          }
          const legacyToken = url.searchParams.get("token");
          const authenticatedSession = yield* authenticateRpcWebSocketUpgrade({
            config,
            legacyToken,
            request: makeEffectAuthRequest(request),
            sessionCookieName: sessions.cookieName,
            serverAuth,
            remoteSessions,
          });

          if (!authenticatedSession) {
            const role = localRpcWebSocketSessionRole(
              config,
              legacyToken,
              request.headers[WS_SESSION_SCOPE_HEADER],
            );
            return yield* runWithConnectionSession(request, {
              role,
              attachmentPrincipal: LOCAL_LOOPBACK_ATTACHMENT_PRINCIPAL,
              desktopUpdateAuthority: localConnectionDesktopUpdateAuthority(role),
              ...peerRouteSession(role, request.headers[WS_PEER_ROUTE_HEADER]),
              ...peerActorSession(role, request.headers[WS_PEER_ACTOR_HEADER]),
            });
          }

          const attachmentPrincipal = attachmentPrincipalForSession(authenticatedSession.sessionId);
          const connection = sessions.runAuthenticatedConnection(
            authenticatedSession.sessionId,
            runWithConnectionSession(request, {
              role: authenticatedSession.role,
              attachmentPrincipal,
              artifactDevice: artifactDeviceForSession(authenticatedSession.sessionId),
              desktopUpdateAuthority: desktopUpdateAuthorityForSession(
                authenticatedSession.sessionId,
                authenticatedSession.role,
              ),
            }),
          );
          if (authenticatedSession.accessOrigin === "local") return yield* connection;
          if (!remoteSessions.canAdmitRemoteSession())
            return yield* new AuthError({
              message: "Remote authorization unavailable.",
              status: 503,
            });
          // Modern device bridges already register their outer socket with this registry.
          return yield* attachmentPrincipal.ownerId.startsWith("remote-device:")
            ? connection
            : runWithRemoteAdmission(remoteSessions, authenticatedSession, connection);
        }).pipe(
          Effect.catchTags({
            AuthError: (error) => Effect.succeed(authErrorResponse(error)),
            SessionCapacityError: (error) =>
              Effect.succeed(
                HttpServerResponse.text(error.message, {
                  status: 429,
                  headers: {
                    "Cache-Control": "no-store",
                    "Retry-After": String(error.retryAfterSeconds),
                  },
                }),
              ),
            SessionCredentialError: (error) =>
              Effect.succeed(HttpServerResponse.text(error.message, { status: 401 })),
          }),
        ),
      );
    }),
  );
}

// Negotiation over plain HTTP: a connect costs exactly one WebSocket upgrade
// instead of the legacy bootstrap-socket round trip. Advertised to clients via
// the "transport.http-negotiate" capability; the WS_BOOTSTRAP_PATH socket stays
// available for older clients during rollout.
function makeWsNegotiateHttpRouteLayer() {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        WS_NEGOTIATE_HTTP_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const config = yield* ServerConfig;
          const url = trustedWebSocketRequestUrl(request, config);
          if (!url) {
            // Same no-store discipline as the negotiated responses: an
            // intermediary must never cache a refusal keyed on our behalf.
            return HttpServerResponse.text("Forbidden", {
              status: 403,
              headers: { "Cache-Control": "no-store", Vary: "Origin" },
            });
          }
          // The desktop app fetches cross-origin (synara://app); reflect only
          // origins the WS upgrade itself would trust.
          const origin = normalizeCorsOrigin(request.headers.origin);
          const corsHeaders =
            origin && isTrustedAppOrigin({ origin, requestOrigin: url.origin, config })
              ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" }
              : {};
          const headers = { "Cache-Control": "no-store", ...corsHeaders };
          const input = parseWsNegotiateSearchParams(url.searchParams);
          if (input instanceof WsCompatibilityError) {
            return HttpServerResponse.jsonUnsafe(input, { status: 426, headers });
          }
          return yield* negotiateWsCompatibility(input).pipe(
            Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { status: 200, headers })),
            Effect.catch((error) =>
              Effect.succeed(HttpServerResponse.jsonUnsafe(error, { status: 426, headers })),
            ),
          );
        }),
      );
    }),
  );
}

function makeWebsocketBootstrapRouteLayer<R>(
  bootstrapWebSocketHttpEffectSource: Effect.Effect<
    Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      never,
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >,
    never,
    R
  >,
) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const bootstrapWebSocketHttpEffect = yield* bootstrapWebSocketHttpEffectSource;
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        WS_BOOTSTRAP_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const config = yield* ServerConfig;
          const url = trustedWebSocketRequestUrl(request, config);
          if (!url) {
            return HttpServerResponse.text("Forbidden", { status: 403 });
          }
          return yield* bootstrapWebSocketHttpEffect;
        }),
      );
    }),
  );
}

// Both negotiation surfaces: the single-handshake HTTP endpoint and the legacy
// bootstrap socket kept for older clients during rollout. Exported separately
// so route-level tests can mount them beside a custom feature RPC group.
export const makeWebsocketNegotiationRouteLayer = () =>
  Layer.merge(
    makeWsNegotiateHttpRouteLayer(),
    makeWebsocketBootstrapRouteLayer(makeBootstrapWebSocketHttpEffect),
  );

/**
 * Video rides a second WebSocket (see `deviceFrameRoute`), so it is admitted by
 * the same rules as the RPC upgrade: trusted origin, then whatever
 * authentication the config requires.
 */
const authorizeFrameOrigin = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    return trustedWebSocketRequestUrl(request, yield* ServerConfig) !== null;
  });

/** Frames authenticate once, then retain the same lease boundary as the RPC stream. */
const runAuthorizedFrameConnection = <E, R>(
  request: HttpServerRequest.HttpServerRequest,
  connection: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const serverAuth = yield* ServerAuth;
    const remoteSessions = yield* RemoteSessionRegistryService;
    const sessions = yield* SessionCredentialService;
    const url = trustedWebSocketRequestUrl(request, config);
    if (url === null) return HttpServerResponse.text("Forbidden", { status: 403 });
    const authenticated = yield* authenticateRpcWebSocketUpgrade({
      config,
      legacyToken: url.searchParams.get("token"),
      request: makeEffectAuthRequest(request),
      sessionCookieName: sessions.cookieName,
      serverAuth,
      remoteSessions,
    });
    return yield* authenticated
      ? runWithRemoteAdmission(
          remoteSessions,
          authenticated,
          sessions.runAuthenticatedConnection(authenticated.sessionId, connection),
        )
      : connection;
  }).pipe(
    Effect.catch((error) =>
      error instanceof AuthError
        ? Effect.succeed(authErrorResponse(error))
        : error instanceof SessionCapacityError
          ? Effect.succeed(HttpServerResponse.text(error.message, { status: 429 }))
          : error instanceof SessionCredentialError
            ? Effect.succeed(HttpServerResponse.text(error.message, { status: 401 }))
            : Effect.fail(error),
    ),
  );

const deviceFrameRouteLayer = makeDeviceFrameRouteLayer<
  ServerConfig | ServerAuth | RemoteSessionRegistryService | SessionCredentialService
>({
  authorizeUpgrade: authorizeFrameOrigin,
  runAuthorizedConnection: runAuthorizedFrameConnection,
});

const computerFrameRouteLayer = makeComputerFrameRouteLayer<
  ServerConfig | ServerAuth | RemoteSessionRegistryService | SessionCredentialService
>({
  authorizeUpgrade: authorizeFrameOrigin,
  runAuthorizedConnection: runAuthorizedFrameConnection,
});

export const websocketRpcRouteLayer = Layer.mergeAll(
  deviceFrameRouteLayer,
  computerFrameRouteLayer,
  makeWebsocketNegotiationRouteLayer(),
  // The registry must be provided here so the upgrade route and the RPC
  // middleware (built from the same source effect) share one instance.
  makeWebsocketRpcRouteLayer(makeRpcWebSocketHttpEffect).pipe(
    Layer.provide(WsConnectionSessionsLive),
  ),
);
