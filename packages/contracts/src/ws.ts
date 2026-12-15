import { HostedBotsReadInput, HostedWorkspaceReadInput } from "./hostedWorkspace";
import {
  DecisionsListRequestsInput,
  DecisionsResolveInput,
  DecisionsResolverIdInput,
  DecisionsSaveResolverInput,
} from "./decision";
import {
  CanvasStreamEvent,
  CanvasBindChatInput,
  CanvasCreateInput,
  CanvasDuplicateInput,
  CanvasListInput,
  CanvasPageChangeInput,
  CanvasPageLayoutInput,
  CanvasResourceUpdateInput,
  CanvasWorkInput,
  CanvasAddFontInput,
  CanvasAssetInput,
  CanvasCopyAssetsInput,
  CanvasCommentChangeInput,
  CanvasEditLayersInput,
  CanvasImportImageInput,
  CanvasRestoreFramesInput,
  CanvasRestoreTurnInput,
  CanvasSubmitRenderInput,
  CanvasChatSelectionInput,
  CanvasTurnActivityInput,
} from "./canvasLibrary";
import {
  AccountSaveInboxRecapInput,
  ListSavedInboxRecapsInput,
  SavedInboxRecapIdInput,
} from "./inboxRecaps";
import { RemoteAgentCall } from "./remoteAgentGateway";
import {
  RemoteThreadHandoffInput,
  RemoteThreadHandoffReceiveInput,
  RemoteThreadHandoffSource,
  RemoteThreadHandoffWorkspaceInput,
} from "./remoteThreadHandoff";
import { RemoteAccessInput } from "./remotePairing";
import { Schema, Struct } from "effect";
import { ServerDesktopUpdateInput } from "./desktopUpdate";
import { ServerStorageUsageInput, ServerStorageCleanupInput } from "./storage";
import { EditorDebugStartInput, EditorDebugActionInput, EditorDebugPollInput } from "./editorDebug";
import { EditorIntelligenceInput } from "./editorIntelligence";
import {
  COORDINATION_WS_METHODS,
  ThreadCoordinationListInput,
  ThreadCoordinationCancelWaitInput,
  ThreadCoordinationAnswerQuestionInput,
} from "./threadCoordination";
import {
  FindProjectImportSessionsInput,
  LoadProjectImportHistoryInput,
  ImportProjectInput,
  ListProjectImportsInput,
  ListProjectImportThreadsInput,
} from "./projectImport";
import {
  boundedTrimmedNonEmptyString,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas";

import {
  ACCOUNT_NAME_MAX_LENGTH,
  AccountHost,
  AccountDeleteInput,
  AccountAuthenticateOtpInput,
  AccountBeginSsoInput,
  AccountCompleteSsoInput,
  AccountOpenVerificationUrlInput,
  AccountSendOtpInput,
  AccountUpdateProfileInput,
  AccountUploadAvatarInput,
} from "./account";
import { LinkDeviceApproveRequest } from "./hostAuth";
import { EndHostSessionInput } from "./hostSessions";
import { HostsConnectInput, HostsDisconnectInput } from "./hostConnection";
import { ConfirmSyncKeyPairingRequest, SyncKeyPairingRequest } from "./hostSecrets";
import { AccountUsageSummaryInput } from "./accountUsage";
import { AccountBillingCheckoutRequest } from "./accountBilling";
import {
  AutomationCancelRunInput,
  AutomationArchiveRunInput,
  AutomationCreateInput,
  AutomationDeleteInput,
  AutomationGetMemoryInput,
  AutomationListInput,
  AutomationMarkRunReadInput,
  AutomationResolveProposalInput,
  AutomationRunNowInput,
  AutomationStreamEvent,
  AutomationUpdateInput,
} from "./automation";
import {
  TodoCreateInput,
  TodoDeleteInput,
  TodoMissionCreateInput,
  TodoMissionDeleteInput,
  TodoMissionUpdateInput,
  TodoStreamEvent,
  TodoUpdateInput,
} from "./todo";
import { ExternalCliSessionImportInput, ExternalCliSessionListInput } from "./externalCliSession";
import {
  SecretRequestAnswerStruct,
  SecretRequestCancelInput,
  SecretRequestFulfillInput,
  SecretRequestStreamEvent,
} from "./secretRequest";
import {
  ProjectAgentConfigureInput,
  ProjectAgentListProposalsInput,
  ProjectAgentResolveProposalInput,
  ProjectAgentLinkProjectInput,
  ProjectAgentUnlinkProjectInput,
  ProjectAgentMoveThreadToHubInput,
  ProjectAgentExportDocumentsInput,
  ProjectAgentGetOverviewInput,
  ProjectAgentListSummariesInput,
  ProjectAgentGoalControlInput,
  ProjectAgentListActivityInput,
  ProjectAgentListDocumentsInput,
  ProjectAgentListTasksInput,
  ProjectAgentReadDocumentInput,
  ProjectAgentRefreshDigestInput,
  ProjectAgentStartGoalInput,
  ProjectAgentStreamEvent,
  ProjectAgentSubscribeInput,
  ProjectAgentUpdateGoalInput,
  ProjectAgentUpdateTaskInput,
  ProjectAgentWriteDocumentInput,
  ProjectAgentCreateTaskInput,
  ProjectAgentExcludeThreadInput,
  ProjectAgentBackfillInput,
  ProjectAgentListThreadIndexInput,
  ProjectAgentListEvidenceInput,
  ProjectAgentLibraryDeleteInput,
  ProjectAgentLibraryHistoryInput,
  ProjectAgentLibraryListInput,
  ProjectAgentLibraryMkdirInput,
  ProjectAgentLibraryRenameInput,
  ProjectAgentLibraryRestoreInput,
  ProjectAgentDeleteGroupInput,
  ProjectAgentClearGroupInput,
  ProjectAgentGroupControlInput,
  ProjectAgentLibraryStatusInput,
  ProjectAgentResolveWorkerInput,
} from "./projectAgent";
import {
  MindAffirmInput,
  MindForgetInput,
  MindHistoryInput,
  MindListInput,
  MindProfileGetInput,
  MindProfileSetInput,
  MindSearchInput,
  MindSetPinnedInput,
  MindUpdateInput,
  MindCreateInput,
} from "./mind";
import {
  MateStreamEvent,
  MatesCancelDelegationInput,
  MatesCardActionInput,
  MatesCreateInput,
  MatesEnsureMainInput,
  MatesListInput,
  MatesMergeInput,
  MatesMergeProofInput,
  MatesRemoveInput,
  MatesStopAllInput,
  MatesReactInput,
  MatesMarkReadInput,
  MatesAddRuleInput,
  MatesRemoveRuleInput,
  MatesSubscribeInput,
  MatesSuggestInput,
  MatesUpdateBranchInput,
  MatesUpdateInput,
  MatesUpdateSettingsInput,
} from "./mates";
import {
  ChatRecapStreamEvent,
  ChatRecapsListInput,
  ChatRecapsMarkAllReadInput,
  ChatRecapsMarkReadInput,
  ChatRecapsSubscribeInput,
} from "./chatRecaps";
import {
  ClientOrchestrationCommand,
  OrchestrationEvent,
  OrchestrationImportThreadInput,
  OrchestrationShellStreamItem,
  OrchestrationMarkThreadSeenInput,
  OrchestrationSubscribeShellInput,
  OrchestrationSubscribeThreadInput,
  OrchestrationThreadStreamItem,
  OrchestrationUnsubscribeShellInput,
  OrchestrationUnsubscribeThreadInput,
  ORCHESTRATION_WS_CHANNELS,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetThreadDetailSnapshotInput,
  OrchestrationSearchThreadsInput,
  OrchestrationGetShellSnapshotInput,
  OrchestrationRepairStateInput,
  ORCHESTRATION_WS_METHODS,
  OrchestrationGetSnapshotInput,
  OrchestrationGetTurnDiffInput,
  OrchestrationReplayEventsInput,
  OrchestrationRegenerateThreadTitleInput,
  OrchestrationSettleTurnDispatchInput,
} from "./orchestration";
import {
  GitActionProgressEvent,
  GitBlameLineInput,
  GitReadFileAtRevInput,
  GitCheckoutInput,
  GitCreateBranchInput,
  GitCreateDetachedWorktreeInput,
  GitHubRepositoryInput,
  GitHandoffThreadInput,
  GitPreparePullRequestThreadInput,
  GitCreateWorktreeInput,
  GitInitInput,
  GitListBranchesInput,
  GitListRecentCommitsInput,
  GitPullInput,
  GitPullRequestRefInput,
  GitPullRequestSnapshotInput,
  GitReadWorkingTreeDiffInput,
  GitRemoveWorktreeInput,
  GitRemoveIndexLockInput,
  GitRunStackedActionInput,
  GitStageFilesInput,
  GitStashAndCheckoutInput,
  GitStashDropInput,
  GitStashInfoInput,
  GitStatusInput,
  GitSummarizeDiffInput,
  GitUnstageFilesInput,
  GitWorktreeSetupProgressEvent,
} from "./git";
import {
  TerminalAckOutputInput,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalEvent,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalWriteInput,
} from "./terminal";
import { KeybindingRule } from "./keybindings";
import {
  ProjectCreateLocalFilePreviewGrantInput,
  ProjectDevServerEvent,
  ProjectDiscoverScriptsInput,
  ProjectListDirectoriesInput,
  ProjectReadFileInput,
  ProjectWatchFileInput,
  ProjectPrewarmSearchIndexInput,
  ProjectResolveWorkspaceFileReferencesInput,
  ProjectResolveOutOfRootFileReferenceInput,
  ProjectResolveEntryInput,
  ProjectRunDevServerInput,
  ProjectSearchEntriesInput,
  ProjectSearchContentInput,
  ProjectSearchLocalEntriesInput,
  ProjectStopDevServerInput,
  ProjectWriteFileInput,
} from "./project";
import { StudioListThreadOutputsInput } from "./studio";
import { ArtifactRequest } from "./artifact";
import { OrchestrationGetInlineVisualInput } from "./inlineVisual";
import {
  FilesystemBrowseInput,
  FilesystemCreateFolderInput,
  FilesystemStatInput,
} from "./filesystem";
import {
  DEVICE_WS_CHANNELS,
  DEVICE_WS_METHODS,
  DeviceAttachInput,
  DeviceBootInput,
  DeviceDescribeUiInput,
  DeviceScrollToElementInput,
  DeviceDetachInput,
  DeviceEvent,
  DeviceInstallAppInput,
  DeviceKeyEventInput,
  DeviceLaunchAppInput,
  DeviceListInput,
  DeviceOpenUrlInput,
  DevicePressButtonInput,
  DeviceScreenshotInput,
  DeviceStartRecordingInput,
  DeviceStopRecordingInput,
  DeviceShutdownInput,
  DeviceSwipeInput,
  DeviceTapInput,
  DeviceThreadInput,
  DeviceTypeTextInput,
} from "./device";
import { COMPUTER_WS_CHANNELS, ComputerEvent } from "./computer";
import { OpenInEditorInput } from "./editor";
import {
  ServerConfigUpdatedPayload,
  ServerEditKeybindingsInput,
  ServerReadAttachmentInput,
  ServerReadFileImageInput,
  ServerUploadAttachmentInput,
  ServerReadThreadDiagnosticsInput,
  ServerGenerateAutomationIntentInput,
  ServerGenerateComposerPredictionInput,
  ServerGenerateThreadRecapInput,
  ServerKeepAwakeUpdatedPayload,
  ServerLifecycleStreamEvent,
  ServerProviderUpdateInput,
  ServerUpdateSettingsInput,
  ServerConsumeCodexResetCreditInput,
  ServerGetProviderUsageSnapshotInput,
  ServerListProviderUsageInput,
  ServerReadProviderUsageSummaryInput,
  ServerProviderStatusesUpdatedPayload,
  ServerSettingsUpdatedPayload,
  ServerPreviewWebsiteInput,
  ServerStopLocalServerInput,
  ServerVoicePrewarmInput,
  ServerVoiceTranscriptionInput,
} from "./server";
import {
  StatsGetProfileStatsInput,
  StatsGetProfileTokenStatsInput,
  StatsGetRecapInput,
  StatsGetUsageAnalyticsInput,
} from "./stats";
import {
  ProviderListCommandsInput,
  ProviderGetComposerCapabilitiesInput,
  ProviderListPluginsInput,
  ProviderListModelsInput,
  ProviderListAgentsInput,
  ProviderReadPluginInput,
  ProviderListSkillsInput,
  ProviderSkillsCatalogInput,
} from "./providerDiscovery";
import {
  ProviderCompactThreadInput,
  ProviderClaudeCacheKeepWarmInput,
  ProviderOpenChatGptLoginInput,
  ProviderPrewarmThreadInput,
} from "./provider";
import {
  ProviderAddMcpServerInput,
  ProviderListMcpServersInput,
  ProviderMcpServerActionInput,
} from "./mcp";
import {
  PullRequestActionInput,
  PullRequestCommentInput,
  PullRequestEditTitleInput,
  PullRequestDetailInput,
  PullRequestSetPinnedInput,
} from "./pullRequests";
import { PullRequestAutoFixGetInput, PullRequestAutoFixSetInput } from "./pullRequestAutoFix";
import {
  GitHubInboxListInput,
  GitHubIssueCommentInput,
  GitHubIssueDetailInput,
} from "./githubInbox";
import {
  ExternalMcpCreateIntegrationInput,
  ExternalMcpDisableCallerIdentityInput,
  ExternalMcpListBotBindingsInput,
  ExternalMcpRefreshPairingInput,
  ExternalMcpRemoveBotBindingInput,
  ExternalMcpRevokeIntegrationInput,
  ExternalMcpRotateCallerSecretInput,
  ExternalMcpSetCallerIdentityInput,
  ExternalMcpUpsertBotBindingInput,
} from "./externalMcp";
import {
  ExternalMcpCreatePushDestinationInput,
  ExternalMcpListPushDestinationsInput,
  ExternalMcpPushDestinationRef,
  ExternalMcpRotatePushDestinationSecretInput,
  ExternalMcpSetPushDestinationBindingInput,
} from "./externalMcpPush";
import {
  McpConnectorConnectInput,
  McpConnectorDisconnectInput,
  McpConnectorResolveProposalInput,
  McpConnectorGetProposalInput,
  McpConnectorCompleteAuthorizationInput,
} from "./mcpConnectors";
import {
  GitHubProjectProvisionInput,
  GitHubProjectProvisionProgressEvent,
} from "./githubProjectProvisioning";

const HostsEntityId = boundedTrimmedNonEmptyString(256);

export const HostsUpdateInput = Schema.Struct({
  hostId: HostsEntityId,
  discoverable: Schema.optional(Schema.Boolean),
  name: Schema.optional(boundedTrimmedNonEmptyString(ACCOUNT_NAME_MAX_LENGTH)),
});
export type HostsUpdateInput = typeof HostsUpdateInput.Type;

export const HostsHostInput = Schema.Struct({ hostId: HostsEntityId });
export type HostsHostInput = typeof HostsHostInput.Type;

export const HostsRevokeDeviceInput = Schema.Struct({ deviceId: HostsEntityId });
export type HostsRevokeDeviceInput = typeof HostsRevokeDeviceInput.Type;

export const HostsEnrollmentResult = Schema.Struct({
  host: Schema.NullOr(AccountHost),
  organizationMemberCount: Schema.NullOr(NonNegativeInt),
  discoverabilityAcknowledged: Schema.Boolean,
});
export type HostsEnrollmentResult = typeof HostsEnrollmentResult.Type;

// ── Peers (owner-only companion registry brokered by the server) ─────
// Names stay off `hosts.*`, which belongs to the built-in account remote.
// No schema here carries a peer token: the server keeps credentials with
// the companion and returns only what the renderer may display.

const PeerId = boundedTrimmedNonEmptyString(256);

/** How the companion reaches the peer. */
export const PeerRoute = Schema.Literals(["tailnet", "hub"]);
export type PeerRoute = typeof PeerRoute.Type;

export const PeerState = Schema.Literals(["online", "offline"]);
export type PeerState = typeof PeerState.Type;

export const PeerSummary = Schema.Struct({
  id: PeerId,
  name: boundedTrimmedNonEmptyString(ACCOUNT_NAME_MAX_LENGTH),
  /** Operating system the peer reported, when known. */
  os: Schema.NullOr(boundedTrimmedNonEmptyString(64)),
  route: PeerRoute,
  environmentId: Schema.NullOr(EnvironmentId),
  state: PeerState,
  lastSeenAt: Schema.NullOr(IsoDateTime),
  /**
   * "Agents may work here" (#121, DEV-75): this computer's agents may run tools on the
   * peer. Off by default; absent means off.
   */
  agentsAllowed: Schema.optional(Schema.Boolean),
  /** The owner opted this computer into the hub fallback when its tailnet fails (DEV-35). */
  hubBridge: Schema.optional(Schema.Boolean),
  /**
   * The companion holds this computer's bridge credential. False for a computer paired
   * before the bridge existed, which needs a new pairing; absent when the companion is too
   * old to say.
   */
  bridgeReady: Schema.optional(Schema.Boolean),
});
export type PeerSummary = typeof PeerSummary.Type;

export const PeersListResult = Schema.Struct({
  peers: Schema.Array(PeerSummary),
  /** Set when the list is empty because the companion could not be reached. */
  unavailableReason: Schema.optional(Schema.Literal("companion-unavailable")),
  /** This computer has a configured hub, so a computer can opt into the hub bridge. */
  hubBridgeAvailable: Schema.optional(Schema.Boolean),
});
export type PeersListResult = typeof PeersListResult.Type;

/** Add a peer from its one-time pairing code or its pairing link. */
export const PeersAddInput = Schema.Union([
  Schema.Struct({
    code: boundedTrimmedNonEmptyString(256),
    name: Schema.optional(boundedTrimmedNonEmptyString(ACCOUNT_NAME_MAX_LENGTH)),
  }),
  Schema.Struct({
    link: boundedTrimmedNonEmptyString(2048),
    name: Schema.optional(boundedTrimmedNonEmptyString(ACCOUNT_NAME_MAX_LENGTH)),
  }),
]);
export type PeersAddInput = typeof PeersAddInput.Type;

export const PeersRemoveInput = Schema.Struct({ peerId: PeerId });
export type PeersRemoveInput = typeof PeersRemoveInput.Type;

/** Same limit as the companion's `/peers/rename` route. */
export const PEER_NAME_MAX_LENGTH = 40;

/** Renames a peer's local label; identity stays on `peerId` and `environmentId`. */
export const PeersRenameInput = Schema.Struct({
  peerId: PeerId,
  name: boundedTrimmedNonEmptyString(PEER_NAME_MAX_LENGTH),
});
export type PeersRenameInput = typeof PeersRenameInput.Type;
/**
 * A tailnet computer asking to pair with this one (DEV-04). It holds no
 * credential: the owner accepts or declines it here (D2).
 */
export const PeerPairingRequest = Schema.Struct({
  id: PeerId,
  name: boundedTrimmedNonEmptyString(ACCOUNT_NAME_MAX_LENGTH),
  /** Host of the requesting computer, so the owner can tell who is asking. */
  host: boundedTrimmedNonEmptyString(256),
  requestedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  /** Accepted and waiting for the computer to collect its credentials. */
  accepted: Schema.Boolean,
});
export type PeerPairingRequest = typeof PeerPairingRequest.Type;

export const PeersListRequestsResult = Schema.Struct({
  requests: Schema.Array(PeerPairingRequest),
  /** Set when the list is empty because the companion could not be reached. */
  unavailableReason: Schema.optional(Schema.Literal("companion-unavailable")),
});
export type PeersListRequestsResult = typeof PeersListRequestsResult.Type;

export const PeersDecideRequestInput = Schema.Struct({ requestId: PeerId });
export type PeersDecideRequestInput = typeof PeersDecideRequestInput.Type;
/** "May update this computer" (UPD-05, D-110): 30 days, granted only on the target. */
export const PeerMaintenanceGrant = Schema.Struct({
  grantedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  grantedBy: Schema.Literals(["local", "owner-device"]),
});
export type PeerMaintenanceGrant = typeof PeerMaintenanceGrant.Type;

/** A computer holding a bridge session into this one, with its live grant (expired reads as null). */
export const PeerMaintenanceAccess = Schema.Struct({
  sessionId: PeerId,
  name: boundedTrimmedNonEmptyString(ACCOUNT_NAME_MAX_LENGTH),
  grant: Schema.NullOr(PeerMaintenanceGrant),
});
export type PeerMaintenanceAccess = typeof PeerMaintenanceAccess.Type;

export const PeersMaintenanceListResult = Schema.Struct({
  computers: Schema.Array(PeerMaintenanceAccess),
  unavailableReason: Schema.optional(Schema.Literal("companion-unavailable")),
});
export type PeersMaintenanceListResult = typeof PeersMaintenanceListResult.Type;

export const PeersSetMaintenanceGrantInput = Schema.Struct({
  sessionId: PeerId,
  granted: Schema.Boolean,
});
export type PeersSetMaintenanceGrantInput = typeof PeersSetMaintenanceGrantInput.Type;
/** Turns a peer's "agents may work here" permission on or off; off takes effect on the next tool call. */
export const PeersSetAgentsAllowedInput = Schema.Struct({
  peerId: PeerId,
  allowed: Schema.Boolean,
});
export type PeersSetAgentsAllowedInput = typeof PeersSetAgentsAllowedInput.Type;
/** Owner-only opt-in to reach a computer through this computer's hub (DEV-35). */
export const PeersSetHubBridgeInput = Schema.Struct({ peerId: PeerId, enabled: Schema.Boolean });
export type PeersSetHubBridgeInput = typeof PeersSetHubBridgeInput.Type;
/**
 * Asks a paired computer to pair again over the tailnet (the companion's `/peers/renew`): an
 * expired computer, or one paired before the bridge credential existed (`bridgeReady: false`).
 */
export const PeersRenewInput = Schema.Struct({ peerId: PeerId });
export type PeersRenewInput = typeof PeersRenewInput.Type;
/**
 * `requested`: the computer was asked again and its owner must accept the request there.
 * `needs-code`: it cannot be reached that way, so it needs a new pairing code or link.
 */
export const PeersRenewResult = Schema.Struct({
  result: Schema.Literals(["requested", "needs-code"]),
});
export type PeersRenewResult = typeof PeersRenewResult.Type;
/**
 * A fresh one-time pairing link for this computer, to paste into another computer's Devices
 * page. It prefers the tailnet address, which another computer of the owner can always reach.
 */
export const PeersCreatePairingLinkResult = Schema.Struct({
  link: boundedTrimmedNonEmptyString(2048),
  expiresAt: IsoDateTime,
});
export type PeersCreatePairingLinkResult = typeof PeersCreatePairingLinkResult.Type;
/** Resume `peers.subscribe` from the cursor of the last event the client applied. */
export const PeersSubscribeInput = Schema.Struct({
  cursor: Schema.optional(boundedTrimmedNonEmptyString(128)),
});
export type PeersSubscribeInput = typeof PeersSubscribeInput.Type;

/**
 * `snapshot` carries the whole (small) peer list whenever it changes, and is
 * the first event unless the client resumes from the current cursor, in
 * which case `resumed` confirms the stream is live without a replay.
 */
export const PeersStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    cursor: Schema.String,
    ...PeersListResult.fields,
  }),
  Schema.Struct({ type: Schema.Literal("resumed"), cursor: Schema.String }),
]);
export type PeersStreamEvent = typeof PeersStreamEvent.Type;

// ── Peer Session Scope ───────────────────────────────────────────────

/**
 * Header a paired computer's bridge sends to request the restricted `peer`
 * session scope. Mirrored in extensions/mobile-remote/lib/peer-scope.mjs
 * (the companion cannot import contracts); peer-scope.test.mjs checks parity.
 */
export const WS_SESSION_SCOPE_HEADER = "x-synara-session-scope";
export const WS_SESSION_SCOPE_PEER = "peer";
/** Header naming the peer route the bridge forwarded the request through. */
export const WS_PEER_ROUTE_HEADER = "x-synara-peer-route";
/**
 * Header attesting who drives a `peer` session (BOTN-D09): the owner's own window
 * relay (`human`) or an agent tool run on the other computer (`agent`). Only the
 * desktop backend sets it, each companion hop rebuilds it from scratch, and the
 * receiving server reads it only on a `peer` session; any other value is `agent`.
 */
export const WS_PEER_ACTOR_HEADER = "x-synara-peer-actor";
export const WS_PEER_ACTOR_HUMAN = "human";
export const WS_PEER_ACTOR_AGENT = "agent";
export type WsPeerActor = typeof WS_PEER_ACTOR_HUMAN | typeof WS_PEER_ACTOR_AGENT;

// ── WebSocket RPC Method Names ───────────────────────────────────────

export const WS_METHODS = {
  agentGatewayCall: "agentGateway.call",
  remoteThreadHandoff: "orchestration.remoteThreadHandoff",
  remoteThreadHandoffExport: "orchestration.remoteThreadHandoffExport",
  remoteThreadHandoffReceive: "orchestration.remoteThreadHandoffReceive",
  remoteThreadHandoffWorkspace: "orchestration.remoteThreadHandoffWorkspace",
  // Project registry methods
  projectsDiscoverScripts: "projects.discoverScripts",
  projectsListDirectories: "projects.listDirectories",
  projectsSearchEntries: "projects.searchEntries",
  projectsSearchLocalEntries: "projects.searchLocalEntries",
  projectsSearchContent: "projects.searchContent",
  projectsPrewarmSearchIndex: "projects.prewarmSearchIndex",
  editorIntelligence: "editor.intelligence",
  editorDebugStart: "editor.debug.start",
  editorDebugAction: "editor.debug.action",
  editorDebugPoll: "editor.debug.poll",
  projectsReadFile: "projects.readFile",
  projectsSubscribeFileChange: "projects.subscribeFileChange",
  projectsResolveWorkspaceFileReferences: "projects.resolveWorkspaceFileReferences",
  projectsResolveOutOfRootFileReference: "projects.resolveOutOfRootFileReference",
  projectsResolveEntry: "projects.resolveEntry",
  projectsCreateLocalFilePreviewGrant: "projects.createLocalFilePreviewGrant",
  projectsWriteFile: "projects.writeFile",
  projectsRunDevServer: "projects.runDevServer",
  projectsStopDevServer: "projects.stopDevServer",
  projectsListDevServers: "projects.listDevServers",
  subscribeProjectDevServerEvents: "projects.subscribeDevServerEvents",
  projectsProvisionFromGitHub: "projects.provisionFromGitHub",

  // Studio methods
  studioListThreadOutputs: "studio.listThreadOutputs",

  // Filesystem browse methods
  filesystemBrowse: "filesystem.browse",
  filesystemStat: "filesystem.stat",
  filesystemCreateFolder: "filesystem.createFolder",

  // Shell methods
  shellOpenInEditor: "shell.openInEditor",

  // Git methods
  gitPull: "git.pull",
  gitGithubRepository: "git.githubRepository",
  gitStatus: "git.status",
  gitReadWorkingTreeDiff: "git.readWorkingTreeDiff",
  gitBlameLine: "git.blameLine",
  gitReadFileAtRev: "git.readFileAtRev",
  gitWorkingTreeDiffStats: "git.workingTreeDiffStats",
  gitSummarizeDiff: "git.summarizeDiff",
  gitRunStackedAction: "git.runStackedAction",
  gitListBranches: "git.listBranches",
  gitListRecentCommits: "git.listRecentCommits",
  gitCreateWorktree: "git.createWorktree",
  gitCreateDetachedWorktree: "git.createDetachedWorktree",
  gitRemoveWorktree: "git.removeWorktree",
  gitCreateBranch: "git.createBranch",
  gitCheckout: "git.checkout",
  gitStashAndCheckout: "git.stashAndCheckout",
  gitStashDrop: "git.stashDrop",
  gitStashInfo: "git.stashInfo",
  gitRemoveIndexLock: "git.removeIndexLock",
  gitInit: "git.init",
  gitStageFiles: "git.stageFiles",
  gitUnstageFiles: "git.unstageFiles",
  gitHandoffThread: "git.handoffThread",
  gitResolvePullRequest: "git.resolvePullRequest",
  gitPullRequestSnapshot: "git.pullRequestSnapshot",
  gitPreparePullRequestThread: "git.preparePullRequestThread",

  // GitHub inbox and global pull request methods
  githubInboxList: "githubInbox.list",
  githubInboxIssueDetail: "githubInbox.issueDetail",
  githubInboxIssueComment: "githubInbox.issueComment",
  pullRequestsDetail: "pullRequests.detail",
  pullRequestsDiff: "pullRequests.diff",
  pullRequestsAction: "pullRequests.action",
  pullRequestsComment: "pullRequests.comment",
  pullRequestsEditTitle: "pullRequests.editTitle",
  pullRequestsSetPinned: "pullRequests.setPinned",
  pullRequestsGetAutoFix: "pullRequests.getAutoFix",
  pullRequestsSetAutoFix: "pullRequests.setAutoFix",

  // Terminal methods
  terminalOpen: "terminal.open",
  terminalWrite: "terminal.write",
  terminalAckOutput: "terminal.ackOutput",
  terminalResize: "terminal.resize",
  terminalClear: "terminal.clear",
  terminalRestart: "terminal.restart",
  terminalClose: "terminal.close",

  // Server meta
  serverGetRuntimeStatus: "server.getRuntimeStatus",
  serverGetConfig: "server.getConfig",
  serverGetEnvironment: "server.getEnvironment",
  serverGetComposerCatalog: "server.getComposerCatalog",
  serverReadAttachment: "server.readAttachment",
  serverReadFileImage: "server.readFileImage",
  serverUploadAttachment: "server.uploadAttachment",
  serverDesktopUpdateStatus: "server.desktopUpdateStatus",
  serverDesktopUpdate: "server.desktopUpdate",
  serverGetMaintenanceInventory: "server.getMaintenanceInventory",
  serverGetSettings: "server.getSettings",
  serverUpdateSettings: "server.updateSettings",
  serverRefreshProviders: "server.refreshProviders",
  serverUpdateProvider: "server.updateProvider",
  serverListExternalMcpIntegrations: "server.listExternalMcpIntegrations",
  serverCreateExternalMcpIntegration: "server.createExternalMcpIntegration",
  serverRevokeExternalMcpIntegration: "server.revokeExternalMcpIntegration",
  serverRefreshExternalMcpPairing: "server.refreshExternalMcpPairing",
  serverListExternalMcpBotBindings: "server.listExternalMcpBotBindings",
  serverUpsertExternalMcpBotBinding: "server.upsertExternalMcpBotBinding",
  serverRemoveExternalMcpBotBinding: "server.removeExternalMcpBotBinding",
  serverSetExternalMcpCallerIdentity: "server.setExternalMcpCallerIdentity",
  serverRotateExternalMcpCallerSecret: "server.rotateExternalMcpCallerSecret",
  serverDisableExternalMcpCallerIdentity: "server.disableExternalMcpCallerIdentity",
  serverListExternalMcpPushDestinations: "server.listExternalMcpPushDestinations",
  serverCreateExternalMcpPushDestination: "server.createExternalMcpPushDestination",
  serverRotateExternalMcpPushDestinationSecret: "server.rotateExternalMcpPushDestinationSecret",
  serverSetExternalMcpPushDestinationBinding: "server.setExternalMcpPushDestinationBinding",
  serverRemoveExternalMcpPushDestination: "server.removeExternalMcpPushDestination",
  serverReadExternalMcpPushDeliveryStatus: "server.readExternalMcpPushDeliveryStatus",
  serverReadHostedWorkspace: "server.readHostedWorkspace",
  serverReadHostedBots: "server.readHostedBots",
  serverListMcpConnectors: "server.listMcpConnectors",
  serverListMcpConnectorProposals: "server.listMcpConnectorProposals",
  serverResolveMcpConnectorProposal: "server.resolveMcpConnectorProposal",
  serverGetMcpConnectorProposal: "server.getMcpConnectorProposal",
  serverCompleteMcpConnectorAuthorization: "server.completeMcpConnectorAuthorization",
  serverConnectMcpConnector: "server.connectMcpConnector",
  serverDisconnectMcpConnector: "server.disconnectMcpConnector",
  serverGetMcpConnectorSetup: "server.getMcpConnectorSetup",
  serverListWorktrees: "server.listWorktrees",
  serverGetStorageUsage: "server.getStorageUsage",
  serverCleanupStorage: "server.cleanupStorage",
  serverPreviewWebsite: "server.previewWebsite",
  serverListLocalServers: "server.listLocalServers",
  serverStopLocalServer: "server.stopLocalServer",
  serverGetProviderUsageSnapshot: "server.getProviderUsageSnapshot",
  serverListProviderUsage: "server.listProviderUsage",
  serverReadProviderUsageSummary: "server.readProviderUsageSummary",
  serverConsumeCodexResetCredit: "server.consumeCodexResetCredit",
  statsGetProfileStats: "stats.getProfileStats",
  statsGetProfileTokenStats: "stats.getProfileTokenStats",
  statsGetRecap: "stats.getRecap",
  statsGetUsageAnalytics: "stats.getUsageAnalytics",
  serverGetDiagnostics: "server.getDiagnostics",
  serverReadThreadDiagnostics: "server.readThreadDiagnostics",
  serverPrewarmVoice: "server.prewarmVoice",
  serverTranscribeVoice: "server.transcribeVoice",
  serverGenerateThreadRecap: "server.generateThreadRecap",
  serverGenerateComposerPrediction: "server.generateComposerPrediction",
  serverGenerateAutomationIntent: "server.generateAutomationIntent",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverEditKeybindings: "server.editKeybindings",
  subscribeServerLifecycle: "server.subscribeLifecycle",
  subscribeServerConfig: "server.subscribeConfig",
  subscribeServerProviderStatuses: "server.subscribeProviderStatuses",
  subscribeServerKeepAwake: "server.subscribeKeepAwake",
  subscribeServerSettings: "server.subscribeSettings",

  // Streaming subscriptions
  subscribeTerminalEvents: "terminal.subscribeEvents",
  subscribeOrchestrationDomainEvents: "orchestration.subscribeDomainEvents",

  // Provider discovery
  providerGetComposerCapabilities: "provider.getComposerCapabilities",
  providerCompactThread: "provider.compactThread",
  providerPrewarmThread: "provider.prewarmThread",
  providerClaudeCacheKeepWarm: "provider.claudeCacheKeepWarm",
  providerListCommands: "provider.listCommands",
  providerListSkills: "provider.listSkills",
  providerListSkillsCatalog: "provider.listSkillsCatalog",
  providerListPlugins: "provider.listPlugins",
  providerReadPlugin: "provider.readPlugin",
  providerListModels: "provider.listModels",
  providerListAgents: "provider.listAgents",
  providerListMcpServers: "provider.listMcpServers",
  providerReloadMcpServers: "provider.reloadMcpServers",
  providerConnectMcpServer: "provider.connectMcpServer",
  providerDisconnectMcpServer: "provider.disconnectMcpServer",
  providerRestartMcpServer: "provider.restartMcpServer",
  providerChatGptConnector: "provider.chatGptConnector",
  providerRestartChatGptTunnel: "provider.restartChatGptTunnel",
  providerRotateChatGptSecret: "provider.rotateChatGptSecret",
  providerOpenChatGptLogin: "provider.openChatGptLogin",
  providerAddMcpServer: "provider.addMcpServer",

  // Account (Synara account session brokered by the server)
  accountStatus: "account.status",
  accountRecordOpening: "account.recordOpening",
  accountBillingStatus: "account.billingStatus",
  accountBillingCheckout: "account.billingCheckout",
  accountBillingPortal: "account.billingPortal",
  accountSendOtp: "account.sendOtp",
  accountAuthenticateOtp: "account.authenticateOtp",
  accountBeginSso: "account.beginSso",
  accountCompleteSso: "account.completeSso",
  accountCancelSso: "account.cancelSso",
  accountUsageSummary: "account.usageSummary",
  accountSaveInboxRecap: "account.saveInboxRecap",
  accountListInboxRecaps: "account.listInboxRecaps",
  accountDeleteInboxRecap: "account.deleteInboxRecap",
  accountUpdateProfile: "account.updateProfile",
  accountUploadAvatar: "account.uploadAvatar",
  accountDeleteAvatar: "account.deleteAvatar",
  accountDelete: "account.delete",
  accountSignOut: "account.signOut",
  accountOpenVerificationUrl: "account.openVerificationUrl",

  // Hosts (owner-only account state brokered by the server)
  hostsList: "hosts.list",
  hostsUpdate: "hosts.update",
  hostsDelete: "hosts.delete",
  hostsListDevices: "hosts.listDevices",
  hostsRevokeDevice: "hosts.revokeDevice",
  hostsApproveDeviceLink: "hosts.approveDeviceLink",
  hostsRequestGrant: "hosts.requestGrant",
  hostsEnrollment: "hosts.enrollment",
  hostsUnlinkLocalHost: "hosts.unlinkLocalHost",
  hostsListSessions: "hosts.listSessions",
  hostsEndSession: "hosts.endSession",
  hostsBeginSyncKeyPairing: "hosts.beginSyncKeyPairing",
  hostsOfferSyncKey: "hosts.offerSyncKey",
  hostsReceiveSyncKey: "hosts.receiveSyncKey",
  hostsConfirmSyncKey: "hosts.confirmSyncKey",
  hostsRemoteAccess: "hosts.remoteAccess",
  hostsConnect: "hosts.connect",
  hostsDisconnect: "hosts.disconnect",
  hostsListConnections: "hosts.listConnections",

  // Peers (owner-only companion registry; denied to the `peer` scope)
  peersList: "peers.list",
  peersAdd: "peers.add",
  peersRemove: "peers.remove",
  peersRename: "peers.rename",
  peersListRequests: "peers.listRequests",
  peersAcceptRequest: "peers.acceptRequest",
  peersDeclineRequest: "peers.declineRequest",
  peersMaintenanceList: "peers.maintenanceList",
  peersSetMaintenanceGrant: "peers.setMaintenanceGrant",
  peersSetAgentsAllowed: "peers.setAgentsAllowed",
  peersSetHubBridge: "peers.setHubBridge",
  peersRenew: "peers.renew",
  peersCreatePairingLink: "peers.createPairingLink",
  subscribePeers: "peers.subscribe",

  // Automation methods
  automationList: "automation.list",
  automationGetMemory: "automation.getMemory",
  automationCreate: "automation.create",
  automationUpdate: "automation.update",
  automationDelete: "automation.delete",
  automationRunNow: "automation.runNow",
  automationCancelRun: "automation.cancelRun",
  automationMarkRunRead: "automation.markRunRead",
  automationArchiveRun: "automation.archiveRun",
  automationResolveProposal: "automation.resolveProposal",
  subscribeAutomationEvents: "automation.subscribe",

  // Mind methods
  mindList: "mind.list",
  mindSearch: "mind.search",
  mindForget: "mind.forget",
  mindSetPinned: "mind.setPinned",
  mindAffirm: "mind.affirm",
  mindUpdate: "mind.update",
  mindCreate: "mind.create",
  mindHistory: "mind.history",
  mindProfileGet: "mind.profileGet",
  mindProfileSet: "mind.profileSet",
  subscribeCanvasEvents: "canvas.subscribe",
  canvasList: "canvas.list",
  canvasGet: "canvas.get",
  canvasGetAsset: "canvas.getAsset",
  canvasCopyAssets: "canvas.copyAssets",
  canvasCreate: "canvas.create",
  canvasCreateFolder: "canvas.createFolder",
  canvasUpdate: "canvas.update",
  canvasDuplicate: "canvas.duplicate",
  canvasChangePages: "canvas.changePages",
  canvasBindChat: "canvas.bindChat",
  canvasLayout: "canvas.layout",
  canvasEditLayers: "canvas.editLayers",
  canvasRestoreFrames: "canvas.restoreFrames",
  canvasChangeComments: "canvas.changeComments",
  canvasImportImage: "canvas.importImage",
  canvasFontCatalog: "canvas.fontCatalog",
  canvasAddFont: "canvas.addFont",
  canvasTurnActivity: "canvas.turnActivity",
  canvasRestoreTurn: "canvas.restoreTurn",
  canvasSubmitRender: "canvas.submitRender",
  canvasSetChatSelection: "canvas.setChatSelection",
  // Todo methods (the Tasks view)
  todoList: "todo.list",
  todoCreate: "todo.create",
  todoUpdate: "todo.update",
  todoDelete: "todo.delete",
  todoMissionCreate: "todo.missionCreate",
  todoMissionUpdate: "todo.missionUpdate",
  todoMissionDelete: "todo.missionDelete",
  subscribeTodoEvents: "todo.subscribe",
  // External CLI sessions (metadata only, #101)
  externalCliSessionsList: "externalCliSessions.list",
  subscribeExternalCliSessions: "externalCliSessions.subscribe",

  // Secret requests (the value only travels in fulfill, never in events)
  secretRequestFulfill: "secretRequest.fulfill",
  secretRequestCancel: "secretRequest.cancel",
  subscribeSecretRequestEvents: "secretRequest.subscribe",
  externalCliSessionsImport: "externalCliSessions.import",

  // Agent secret requests (the value never enters thread history)
  secretRequestAnswer: "secretRequest.answer",
  projectAgentGetOverview: "projectAgent.getOverview",
  projectAgentListSummaries: "projectAgent.listSummaries",
  projectAgentConfigure: "projectAgent.configure",
  projectAgentResolveProposal: "projectAgent.resolveProposal",
  projectAgentListProposals: "projectAgent.listProposals",
  projectAgentLinkProject: "projectAgent.linkProject",
  projectAgentUnlinkProject: "projectAgent.unlinkProject",
  projectAgentMoveThreadToHub: "projectAgent.moveThreadToHub",
  projectAgentStartGoal: "projectAgent.startGoal",
  projectAgentUpdateGoal: "projectAgent.updateGoal",
  projectAgentPauseGoal: "projectAgent.pauseGoal",
  projectAgentResumeGoal: "projectAgent.resumeGoal",
  projectAgentStopGoal: "projectAgent.stopGoal",
  projectAgentListTasks: "projectAgent.listTasks",
  projectAgentUpdateTask: "projectAgent.updateTask",
  projectAgentCreateTask: "projectAgent.createTask",
  projectAgentListEvidence: "projectAgent.listEvidence",
  projectAgentListThreadIndex: "projectAgent.listThreadIndex",
  projectAgentExcludeThread: "projectAgent.excludeThread",
  projectAgentBackfillSummaries: "projectAgent.backfillSummaries",
  projectAgentListActivity: "projectAgent.listActivity",
  projectAgentListDocuments: "projectAgent.listDocuments",
  projectAgentReadDocument: "projectAgent.readDocument",
  projectAgentWriteDocument: "projectAgent.writeDocument",
  projectAgentExportDocuments: "projectAgent.exportDocuments",
  projectAgentRefreshDigest: "projectAgent.refreshDigest",
  projectAgentPauseGroup: "projectAgent.pause",
  projectAgentResumeGroup: "projectAgent.resume",
  projectAgentArchiveGroup: "projectAgent.archive",
  projectAgentUnarchiveGroup: "projectAgent.unarchive",
  projectAgentRestartCoordinator: "projectAgent.restartCoordinator",
  projectAgentClearGroup: "projectAgent.clear",
  projectAgentDeleteGroup: "projectAgent.delete",
  projectAgentLibraryList: "projectAgent.library.list",
  projectAgentLibraryMkdir: "projectAgent.library.mkdir",
  projectAgentLibraryRename: "projectAgent.library.rename",
  projectAgentLibraryDelete: "projectAgent.library.delete",
  projectAgentLibraryHistory: "projectAgent.library.history",
  projectAgentLibraryRestore: "projectAgent.library.restore",
  projectAgentLibraryStatus: "projectAgent.library.status",
  projectAgentResolveWorker: "projectAgent.resolveWorker",
  subscribeProjectAgentEvents: "projectAgent.subscribe",

  // Decisions (owner-only resolver registry, audit and human answers)
  decisionsListResolvers: "decisions.listResolvers",
  decisionsSaveResolver: "decisions.saveResolver",
  decisionsCheckResolver: "decisions.checkResolver",
  decisionsRemoveResolver: "decisions.removeResolver",
  decisionsListRequests: "decisions.listRequests",
  decisionsResolve: "decisions.resolve",
  // Mates (Beta): mates built on Hubs. See packages/contracts/src/mates.ts.
  matesList: "mates.list",
  matesEnsureMain: "mates.ensureMain",
  matesCreate: "mates.create",
  matesUpdate: "mates.update",
  matesRemove: "mates.remove",
  matesUpdateSettings: "mates.updateSettings",
  matesCardAction: "mates.cardAction",
  matesSuggest: "mates.suggest",
  matesCancelDelegation: "mates.cancelDelegation",
  matesMergeProof: "mates.mergeProof",
  matesMerge: "mates.merge",
  matesUpdateBranch: "mates.updateBranch",
  matesApplyLocal: "mates.applyLocal",
  matesStopAll: "mates.stopAll",
  matesReact: "mates.react",
  matesMarkRead: "mates.markRead",
  matesAddRule: "mates.addRule",
  matesRemoveRule: "mates.removeRule",
  subscribeMatesEvents: "mates.subscribe",

  // Inbox chat recaps (Beta). See packages/contracts/src/chatRecaps.ts.
  inboxRecapsList: "inbox.recaps.list",
  inboxRecapsMarkRead: "inbox.recaps.markRead",
  inboxRecapsMarkAllRead: "inbox.recaps.markAllRead",
  subscribeInboxRecapsEvents: "inbox.recaps.subscribe",
} as const;

// ── Push Event Channels ──────────────────────────────────────────────

export const WS_CHANNELS = {
  automationEvent: "automation.event",
  canvasEvent: "canvas.event",
  todoEvent: "todo.event",
  secretRequestEvent: "secretRequest.event",
  gitActionProgress: "git.actionProgress",
  gitWorktreeSetupProgress: "git.worktreeSetupProgress",
  projectProvisionProgress: "project.provisionProgress",
  terminalEvent: "terminal.event",
  projectDevServerEvent: "project.devServerEvent",
  projectAgentEvent: "projectAgent.event",
  matesEvent: "mates.event",
  inboxRecapsEvent: "inbox.recaps.event",
  serverWelcome: "server.welcome",
  serverMaintenanceUpdated: "server.maintenanceUpdated",
  serverConfigUpdated: "server.configUpdated",
  serverProviderStatusesUpdated: "server.providerStatusesUpdated",
  serverKeepAwakeUpdated: "server.keepAwakeUpdated",
  serverSettingsUpdated: "server.settingsUpdated",
} as const;

// -- Tagged Union of all request body schemas ─────────────────────────

const tagRequestBody = <const Tag extends string, const Fields extends Schema.Struct.Fields>(
  tag: Tag,
  schema: Schema.Struct<Fields>,
) =>
  schema.mapFields(
    Struct.assign({ _tag: Schema.tag(tag) }),
    // PreserveChecks is safe here. No existing schema should have checks depending on the tag
    { unsafePreserveChecks: true },
  );

const WebSocketRequestBody = Schema.Union([
  tagRequestBody(COORDINATION_WS_METHODS.list, ThreadCoordinationListInput),
  tagRequestBody(COORDINATION_WS_METHODS.cancelWait, ThreadCoordinationCancelWaitInput),
  tagRequestBody(COORDINATION_WS_METHODS.answerQuestion, ThreadCoordinationAnswerQuestionInput),
  // Orchestration methods
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.dispatchCommand,
    Schema.Struct({ command: ClientOrchestrationCommand }),
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.importThread, OrchestrationImportThreadInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.settleTurnDispatch, OrchestrationSettleTurnDispatchInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.listProjectImports, ListProjectImportsInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.listProjectImportThreads, ListProjectImportThreadsInput),
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.findProjectImportSessions,
    FindProjectImportSessionsInput,
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.importProject, ImportProjectInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.loadProjectImportHistory, LoadProjectImportHistoryInput),
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.regenerateThreadTitle,
    OrchestrationRegenerateThreadTitleInput,
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getSnapshot, OrchestrationGetSnapshotInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getShellSnapshot, OrchestrationGetShellSnapshotInput),
  tagRequestBody(
    ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot,
    OrchestrationGetThreadDetailSnapshotInput,
  ),
  tagRequestBody(ORCHESTRATION_WS_METHODS.searchThreads, OrchestrationSearchThreadsInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.repairState, OrchestrationRepairStateInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getTurnDiff, OrchestrationGetTurnDiffInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getFullThreadDiff, OrchestrationGetFullThreadDiffInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.artifact, ArtifactRequest),
  tagRequestBody(ORCHESTRATION_WS_METHODS.getInlineVisual, OrchestrationGetInlineVisualInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.replayEvents, OrchestrationReplayEventsInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.markThreadSeen, OrchestrationMarkThreadSeenInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.subscribeShell, OrchestrationSubscribeShellInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.unsubscribeShell, OrchestrationUnsubscribeShellInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.subscribeThread, OrchestrationSubscribeThreadInput),
  tagRequestBody(ORCHESTRATION_WS_METHODS.unsubscribeThread, OrchestrationUnsubscribeThreadInput),

  // Project Search
  tagRequestBody(WS_METHODS.projectsDiscoverScripts, ProjectDiscoverScriptsInput),
  tagRequestBody(WS_METHODS.projectsListDirectories, ProjectListDirectoriesInput),
  tagRequestBody(WS_METHODS.projectsSearchEntries, ProjectSearchEntriesInput),
  tagRequestBody(WS_METHODS.projectsSearchLocalEntries, ProjectSearchLocalEntriesInput),
  tagRequestBody(WS_METHODS.projectsSearchContent, ProjectSearchContentInput),
  tagRequestBody(WS_METHODS.projectsPrewarmSearchIndex, ProjectPrewarmSearchIndexInput),
  tagRequestBody(WS_METHODS.editorIntelligence, EditorIntelligenceInput),
  tagRequestBody(WS_METHODS.editorDebugStart, EditorDebugStartInput),
  tagRequestBody(WS_METHODS.editorDebugAction, EditorDebugActionInput),
  tagRequestBody(WS_METHODS.editorDebugPoll, EditorDebugPollInput),
  tagRequestBody(WS_METHODS.projectsReadFile, ProjectReadFileInput),
  tagRequestBody(WS_METHODS.projectsSubscribeFileChange, ProjectWatchFileInput),
  tagRequestBody(
    WS_METHODS.projectsResolveWorkspaceFileReferences,
    ProjectResolveWorkspaceFileReferencesInput,
  ),
  tagRequestBody(
    WS_METHODS.projectsResolveOutOfRootFileReference,
    ProjectResolveOutOfRootFileReferenceInput,
  ),
  tagRequestBody(WS_METHODS.projectsResolveEntry, ProjectResolveEntryInput),
  tagRequestBody(
    WS_METHODS.projectsCreateLocalFilePreviewGrant,
    ProjectCreateLocalFilePreviewGrantInput,
  ),
  tagRequestBody(WS_METHODS.projectsWriteFile, ProjectWriteFileInput),
  tagRequestBody(WS_METHODS.projectsRunDevServer, ProjectRunDevServerInput),
  tagRequestBody(WS_METHODS.projectsStopDevServer, ProjectStopDevServerInput),
  tagRequestBody(WS_METHODS.projectsListDevServers, Schema.Struct({})),
  tagRequestBody(WS_METHODS.subscribeProjectDevServerEvents, Schema.Struct({})),
  tagRequestBody(WS_METHODS.projectsProvisionFromGitHub, GitHubProjectProvisionInput),

  // Filesystem browse
  // Studio
  tagRequestBody(WS_METHODS.studioListThreadOutputs, StudioListThreadOutputsInput),

  tagRequestBody(WS_METHODS.filesystemBrowse, FilesystemBrowseInput),
  tagRequestBody(WS_METHODS.filesystemStat, FilesystemStatInput),
  tagRequestBody(WS_METHODS.filesystemCreateFolder, FilesystemCreateFolderInput),

  // Device pane (macOS only; the server refuses these off darwin)
  tagRequestBody(DEVICE_WS_METHODS.list, DeviceListInput),
  tagRequestBody(DEVICE_WS_METHODS.boot, DeviceBootInput),
  tagRequestBody(DEVICE_WS_METHODS.shutdown, DeviceShutdownInput),
  tagRequestBody(DEVICE_WS_METHODS.attach, DeviceAttachInput),
  tagRequestBody(DEVICE_WS_METHODS.detach, DeviceDetachInput),
  tagRequestBody(DEVICE_WS_METHODS.getThreadState, DeviceThreadInput),
  tagRequestBody(DEVICE_WS_METHODS.tap, DeviceTapInput),
  tagRequestBody(DEVICE_WS_METHODS.swipe, DeviceSwipeInput),
  tagRequestBody(DEVICE_WS_METHODS.typeText, DeviceTypeTextInput),
  tagRequestBody(DEVICE_WS_METHODS.keyEvent, DeviceKeyEventInput),
  tagRequestBody(DEVICE_WS_METHODS.pressButton, DevicePressButtonInput),
  tagRequestBody(DEVICE_WS_METHODS.installApp, DeviceInstallAppInput),
  tagRequestBody(DEVICE_WS_METHODS.launchApp, DeviceLaunchAppInput),
  tagRequestBody(DEVICE_WS_METHODS.openUrl, DeviceOpenUrlInput),
  tagRequestBody(DEVICE_WS_METHODS.screenshot, DeviceScreenshotInput),
  tagRequestBody(DEVICE_WS_METHODS.startRecording, DeviceStartRecordingInput),
  tagRequestBody(DEVICE_WS_METHODS.stopRecording, DeviceStopRecordingInput),
  tagRequestBody(DEVICE_WS_METHODS.describeUi, DeviceDescribeUiInput),
  tagRequestBody(DEVICE_WS_METHODS.scrollToElement, DeviceScrollToElementInput),
  tagRequestBody(DEVICE_WS_METHODS.subscribeEvents, Schema.Struct({})),

  // Shell methods
  tagRequestBody(WS_METHODS.shellOpenInEditor, OpenInEditorInput),

  // Git methods
  tagRequestBody(WS_METHODS.gitPull, GitPullInput),
  tagRequestBody(WS_METHODS.gitGithubRepository, GitHubRepositoryInput),
  tagRequestBody(WS_METHODS.gitStatus, GitStatusInput),
  tagRequestBody(WS_METHODS.gitReadWorkingTreeDiff, GitReadWorkingTreeDiffInput),
  tagRequestBody(WS_METHODS.gitBlameLine, GitBlameLineInput),
  tagRequestBody(WS_METHODS.gitReadFileAtRev, GitReadFileAtRevInput),
  tagRequestBody(WS_METHODS.gitWorkingTreeDiffStats, GitReadWorkingTreeDiffInput),
  tagRequestBody(WS_METHODS.gitSummarizeDiff, GitSummarizeDiffInput),
  tagRequestBody(WS_METHODS.gitRunStackedAction, GitRunStackedActionInput),
  tagRequestBody(WS_METHODS.gitListBranches, GitListBranchesInput),
  tagRequestBody(WS_METHODS.gitListRecentCommits, GitListRecentCommitsInput),
  tagRequestBody(WS_METHODS.gitCreateWorktree, GitCreateWorktreeInput),
  tagRequestBody(WS_METHODS.gitCreateDetachedWorktree, GitCreateDetachedWorktreeInput),
  tagRequestBody(WS_METHODS.gitRemoveWorktree, GitRemoveWorktreeInput),
  tagRequestBody(WS_METHODS.gitCreateBranch, GitCreateBranchInput),
  tagRequestBody(WS_METHODS.gitCheckout, GitCheckoutInput),
  tagRequestBody(WS_METHODS.gitStashAndCheckout, GitStashAndCheckoutInput),
  tagRequestBody(WS_METHODS.gitStashDrop, GitStashDropInput),
  tagRequestBody(WS_METHODS.gitStashInfo, GitStashInfoInput),
  tagRequestBody(WS_METHODS.gitRemoveIndexLock, GitRemoveIndexLockInput),
  tagRequestBody(WS_METHODS.gitInit, GitInitInput),
  tagRequestBody(WS_METHODS.gitStageFiles, GitStageFilesInput),
  tagRequestBody(WS_METHODS.gitUnstageFiles, GitUnstageFilesInput),
  tagRequestBody(WS_METHODS.gitHandoffThread, GitHandoffThreadInput),
  tagRequestBody(WS_METHODS.gitResolvePullRequest, GitPullRequestRefInput),
  tagRequestBody(WS_METHODS.gitPullRequestSnapshot, GitPullRequestSnapshotInput),
  tagRequestBody(WS_METHODS.gitPreparePullRequestThread, GitPreparePullRequestThreadInput),

  // Global pull requests
  tagRequestBody(WS_METHODS.pullRequestsDetail, PullRequestDetailInput),
  tagRequestBody(WS_METHODS.pullRequestsDiff, PullRequestDetailInput),
  tagRequestBody(WS_METHODS.pullRequestsAction, PullRequestActionInput),
  tagRequestBody(WS_METHODS.pullRequestsComment, PullRequestCommentInput),
  tagRequestBody(WS_METHODS.pullRequestsEditTitle, PullRequestEditTitleInput),
  tagRequestBody(WS_METHODS.pullRequestsSetPinned, PullRequestSetPinnedInput),
  tagRequestBody(WS_METHODS.pullRequestsGetAutoFix, PullRequestAutoFixGetInput),
  tagRequestBody(WS_METHODS.pullRequestsSetAutoFix, PullRequestAutoFixSetInput),

  // GitHub inbox (pull requests and issues)
  tagRequestBody(WS_METHODS.githubInboxList, GitHubInboxListInput),
  tagRequestBody(WS_METHODS.githubInboxIssueDetail, GitHubIssueDetailInput),
  tagRequestBody(WS_METHODS.githubInboxIssueComment, GitHubIssueCommentInput),

  // Terminal methods
  tagRequestBody(WS_METHODS.terminalOpen, TerminalOpenInput),
  tagRequestBody(WS_METHODS.terminalWrite, TerminalWriteInput),
  tagRequestBody(WS_METHODS.terminalAckOutput, TerminalAckOutputInput),
  tagRequestBody(WS_METHODS.terminalResize, TerminalResizeInput),
  tagRequestBody(WS_METHODS.terminalClear, TerminalClearInput),
  tagRequestBody(WS_METHODS.terminalRestart, TerminalRestartInput),
  tagRequestBody(WS_METHODS.terminalClose, TerminalCloseInput),

  // Server meta
  tagRequestBody(WS_METHODS.serverGetRuntimeStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverGetConfig, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverGetEnvironment, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverGetComposerCatalog, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverReadAttachment, ServerReadAttachmentInput),
  tagRequestBody(WS_METHODS.serverReadFileImage, ServerReadFileImageInput),
  tagRequestBody(WS_METHODS.serverUploadAttachment, ServerUploadAttachmentInput),
  tagRequestBody(WS_METHODS.serverDesktopUpdateStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverDesktopUpdate, ServerDesktopUpdateInput),
  tagRequestBody(WS_METHODS.serverGetMaintenanceInventory, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverGetSettings, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverUpdateSettings, ServerUpdateSettingsInput),
  tagRequestBody(WS_METHODS.serverRefreshProviders, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverUpdateProvider, ServerProviderUpdateInput),
  tagRequestBody(WS_METHODS.serverListExternalMcpIntegrations, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverCreateExternalMcpIntegration, ExternalMcpCreateIntegrationInput),
  tagRequestBody(WS_METHODS.serverRevokeExternalMcpIntegration, ExternalMcpRevokeIntegrationInput),
  tagRequestBody(WS_METHODS.serverRefreshExternalMcpPairing, ExternalMcpRefreshPairingInput),
  tagRequestBody(WS_METHODS.serverListExternalMcpBotBindings, ExternalMcpListBotBindingsInput),
  tagRequestBody(WS_METHODS.serverUpsertExternalMcpBotBinding, ExternalMcpUpsertBotBindingInput),
  tagRequestBody(WS_METHODS.serverRemoveExternalMcpBotBinding, ExternalMcpRemoveBotBindingInput),
  tagRequestBody(WS_METHODS.serverSetExternalMcpCallerIdentity, ExternalMcpSetCallerIdentityInput),
  tagRequestBody(
    WS_METHODS.serverRotateExternalMcpCallerSecret,
    ExternalMcpRotateCallerSecretInput,
  ),
  tagRequestBody(
    WS_METHODS.serverDisableExternalMcpCallerIdentity,
    ExternalMcpDisableCallerIdentityInput,
  ),
  tagRequestBody(
    WS_METHODS.serverListExternalMcpPushDestinations,
    ExternalMcpListPushDestinationsInput,
  ),
  tagRequestBody(
    WS_METHODS.serverCreateExternalMcpPushDestination,
    ExternalMcpCreatePushDestinationInput,
  ),
  tagRequestBody(
    WS_METHODS.serverRotateExternalMcpPushDestinationSecret,
    ExternalMcpRotatePushDestinationSecretInput,
  ),
  tagRequestBody(
    WS_METHODS.serverSetExternalMcpPushDestinationBinding,
    ExternalMcpSetPushDestinationBindingInput,
  ),
  tagRequestBody(WS_METHODS.serverRemoveExternalMcpPushDestination, ExternalMcpPushDestinationRef),
  tagRequestBody(WS_METHODS.serverReadExternalMcpPushDeliveryStatus, ExternalMcpPushDestinationRef),
  tagRequestBody(WS_METHODS.serverListMcpConnectors, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverListMcpConnectorProposals, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverResolveMcpConnectorProposal, McpConnectorResolveProposalInput),
  tagRequestBody(WS_METHODS.serverGetMcpConnectorProposal, McpConnectorGetProposalInput),
  tagRequestBody(
    WS_METHODS.serverCompleteMcpConnectorAuthorization,
    McpConnectorCompleteAuthorizationInput,
  ),
  Schema.Union([
    tagRequestBody(WS_METHODS.serverConnectMcpConnector, McpConnectorConnectInput.members[0]),
    tagRequestBody(WS_METHODS.serverConnectMcpConnector, McpConnectorConnectInput.members[1]),
    tagRequestBody(WS_METHODS.serverConnectMcpConnector, McpConnectorConnectInput.members[2]),
  ]),
  tagRequestBody(WS_METHODS.serverDisconnectMcpConnector, McpConnectorDisconnectInput),
  tagRequestBody(WS_METHODS.serverReadHostedWorkspace, HostedWorkspaceReadInput),
  Schema.Union([
    tagRequestBody(WS_METHODS.serverReadHostedBots, HostedBotsReadInput.members[0]),
    tagRequestBody(WS_METHODS.serverReadHostedBots, HostedBotsReadInput.members[1]),
    tagRequestBody(WS_METHODS.serverReadHostedBots, HostedBotsReadInput.members[2]),
    tagRequestBody(WS_METHODS.serverReadHostedBots, HostedBotsReadInput.members[3]),
    tagRequestBody(WS_METHODS.serverReadHostedBots, HostedBotsReadInput.members[4]),
  ]),
  tagRequestBody(WS_METHODS.serverGetMcpConnectorSetup, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverListWorktrees, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverGetStorageUsage, ServerStorageUsageInput),
  tagRequestBody(WS_METHODS.serverCleanupStorage, ServerStorageCleanupInput),
  tagRequestBody(WS_METHODS.serverPreviewWebsite, ServerPreviewWebsiteInput),
  tagRequestBody(WS_METHODS.serverListLocalServers, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverStopLocalServer, ServerStopLocalServerInput),
  tagRequestBody(WS_METHODS.serverGetProviderUsageSnapshot, ServerGetProviderUsageSnapshotInput),
  tagRequestBody(WS_METHODS.serverListProviderUsage, ServerListProviderUsageInput),
  tagRequestBody(WS_METHODS.serverReadProviderUsageSummary, ServerReadProviderUsageSummaryInput),
  tagRequestBody(WS_METHODS.serverConsumeCodexResetCredit, ServerConsumeCodexResetCreditInput),
  tagRequestBody(WS_METHODS.statsGetProfileStats, StatsGetProfileStatsInput),
  tagRequestBody(WS_METHODS.statsGetProfileTokenStats, StatsGetProfileTokenStatsInput),
  tagRequestBody(WS_METHODS.statsGetRecap, StatsGetRecapInput),
  tagRequestBody(WS_METHODS.statsGetUsageAnalytics, StatsGetUsageAnalyticsInput),
  tagRequestBody(WS_METHODS.serverGetDiagnostics, Schema.Struct({})),
  tagRequestBody(WS_METHODS.serverReadThreadDiagnostics, ServerReadThreadDiagnosticsInput),
  tagRequestBody(WS_METHODS.serverPrewarmVoice, ServerVoicePrewarmInput),
  tagRequestBody(WS_METHODS.serverTranscribeVoice, ServerVoiceTranscriptionInput),
  tagRequestBody(WS_METHODS.serverGenerateThreadRecap, ServerGenerateThreadRecapInput),
  tagRequestBody(
    WS_METHODS.serverGenerateComposerPrediction,
    ServerGenerateComposerPredictionInput,
  ),
  tagRequestBody(WS_METHODS.serverGenerateAutomationIntent, ServerGenerateAutomationIntentInput),
  tagRequestBody(WS_METHODS.serverUpsertKeybinding, KeybindingRule),
  tagRequestBody(WS_METHODS.serverEditKeybindings, ServerEditKeybindingsInput),

  // Provider discovery
  tagRequestBody(WS_METHODS.providerGetComposerCapabilities, ProviderGetComposerCapabilitiesInput),
  tagRequestBody(WS_METHODS.providerCompactThread, ProviderCompactThreadInput),
  tagRequestBody(WS_METHODS.providerPrewarmThread, ProviderPrewarmThreadInput),
  tagRequestBody(WS_METHODS.providerClaudeCacheKeepWarm, ProviderClaudeCacheKeepWarmInput),
  tagRequestBody(WS_METHODS.providerListCommands, ProviderListCommandsInput),
  tagRequestBody(WS_METHODS.providerListSkills, ProviderListSkillsInput),
  tagRequestBody(WS_METHODS.providerListSkillsCatalog, ProviderSkillsCatalogInput),
  tagRequestBody(WS_METHODS.providerListPlugins, ProviderListPluginsInput),
  tagRequestBody(WS_METHODS.providerReadPlugin, ProviderReadPluginInput),
  tagRequestBody(WS_METHODS.providerListModels, ProviderListModelsInput),
  tagRequestBody(WS_METHODS.providerListAgents, ProviderListAgentsInput),
  tagRequestBody(WS_METHODS.providerListMcpServers, ProviderListMcpServersInput),
  tagRequestBody(WS_METHODS.providerReloadMcpServers, ProviderListMcpServersInput),
  tagRequestBody(WS_METHODS.providerConnectMcpServer, ProviderMcpServerActionInput),
  tagRequestBody(WS_METHODS.providerDisconnectMcpServer, ProviderMcpServerActionInput),
  tagRequestBody(WS_METHODS.providerRestartMcpServer, ProviderMcpServerActionInput),
  tagRequestBody(WS_METHODS.providerAddMcpServer, ProviderAddMcpServerInput),
  tagRequestBody(WS_METHODS.providerChatGptConnector, Schema.Struct({})),
  tagRequestBody(WS_METHODS.providerRestartChatGptTunnel, Schema.Struct({})),
  tagRequestBody(WS_METHODS.providerRotateChatGptSecret, Schema.Struct({})),
  tagRequestBody(WS_METHODS.providerOpenChatGptLogin, ProviderOpenChatGptLoginInput),

  // Account
  tagRequestBody(WS_METHODS.accountStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountRecordOpening, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountBillingStatus, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountBillingCheckout, AccountBillingCheckoutRequest),
  tagRequestBody(WS_METHODS.accountBillingPortal, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountSendOtp, AccountSendOtpInput),
  tagRequestBody(WS_METHODS.accountAuthenticateOtp, AccountAuthenticateOtpInput),
  tagRequestBody(WS_METHODS.accountBeginSso, AccountBeginSsoInput),
  tagRequestBody(WS_METHODS.accountCompleteSso, AccountCompleteSsoInput),
  tagRequestBody(WS_METHODS.accountCancelSso, AccountCompleteSsoInput),
  tagRequestBody(WS_METHODS.accountUsageSummary, AccountUsageSummaryInput),
  tagRequestBody(WS_METHODS.accountSaveInboxRecap, AccountSaveInboxRecapInput),
  tagRequestBody(WS_METHODS.accountListInboxRecaps, ListSavedInboxRecapsInput),
  tagRequestBody(WS_METHODS.accountDeleteInboxRecap, SavedInboxRecapIdInput),
  tagRequestBody(WS_METHODS.accountUpdateProfile, AccountUpdateProfileInput),
  tagRequestBody(WS_METHODS.accountUploadAvatar, AccountUploadAvatarInput),
  tagRequestBody(WS_METHODS.accountDeleteAvatar, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountDelete, AccountDeleteInput),
  tagRequestBody(WS_METHODS.accountSignOut, Schema.Struct({})),
  tagRequestBody(WS_METHODS.accountOpenVerificationUrl, AccountOpenVerificationUrlInput),

  tagRequestBody(WS_METHODS.agentGatewayCall, RemoteAgentCall),
  tagRequestBody(WS_METHODS.remoteThreadHandoff, RemoteThreadHandoffInput),
  tagRequestBody(WS_METHODS.remoteThreadHandoffExport, RemoteThreadHandoffSource),
  tagRequestBody(WS_METHODS.remoteThreadHandoffReceive, RemoteThreadHandoffReceiveInput),
  tagRequestBody(WS_METHODS.remoteThreadHandoffWorkspace, RemoteThreadHandoffWorkspaceInput),

  // Hosts
  tagRequestBody(WS_METHODS.hostsList, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsUpdate, HostsUpdateInput),
  tagRequestBody(WS_METHODS.hostsDelete, HostsHostInput),
  tagRequestBody(WS_METHODS.hostsListDevices, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsRevokeDevice, HostsRevokeDeviceInput),
  tagRequestBody(WS_METHODS.hostsApproveDeviceLink, LinkDeviceApproveRequest),
  tagRequestBody(WS_METHODS.hostsRequestGrant, HostsHostInput),
  tagRequestBody(WS_METHODS.hostsEnrollment, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsUnlinkLocalHost, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsListSessions, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsEndSession, EndHostSessionInput),
  tagRequestBody(WS_METHODS.hostsBeginSyncKeyPairing, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsOfferSyncKey, SyncKeyPairingRequest),
  tagRequestBody(WS_METHODS.hostsReceiveSyncKey, Schema.Struct({})),
  tagRequestBody(WS_METHODS.hostsConfirmSyncKey, ConfirmSyncKeyPairingRequest),
  tagRequestBody(WS_METHODS.hostsRemoteAccess, RemoteAccessInput),
  tagRequestBody(WS_METHODS.hostsConnect, HostsConnectInput),
  tagRequestBody(WS_METHODS.hostsDisconnect, HostsDisconnectInput),
  tagRequestBody(WS_METHODS.hostsListConnections, Schema.Struct({})),

  // Automation methods
  tagRequestBody(WS_METHODS.automationList, AutomationListInput),
  tagRequestBody(WS_METHODS.automationGetMemory, AutomationGetMemoryInput),
  tagRequestBody(WS_METHODS.automationCreate, AutomationCreateInput),
  tagRequestBody(WS_METHODS.automationUpdate, AutomationUpdateInput),
  tagRequestBody(WS_METHODS.automationDelete, AutomationDeleteInput),
  tagRequestBody(WS_METHODS.automationRunNow, AutomationRunNowInput),
  tagRequestBody(WS_METHODS.automationCancelRun, AutomationCancelRunInput),
  tagRequestBody(WS_METHODS.automationMarkRunRead, AutomationMarkRunReadInput),
  tagRequestBody(WS_METHODS.automationArchiveRun, AutomationArchiveRunInput),
  tagRequestBody(WS_METHODS.automationResolveProposal, AutomationResolveProposalInput),
  tagRequestBody(WS_METHODS.subscribeAutomationEvents, Schema.Struct({})),

  // Mind methods
  tagRequestBody(WS_METHODS.mindList, MindListInput),
  tagRequestBody(WS_METHODS.mindSearch, MindSearchInput),
  tagRequestBody(WS_METHODS.mindForget, MindForgetInput),
  tagRequestBody(WS_METHODS.mindSetPinned, MindSetPinnedInput),
  tagRequestBody(WS_METHODS.mindAffirm, MindAffirmInput),
  tagRequestBody(WS_METHODS.mindUpdate, MindUpdateInput),
  tagRequestBody(WS_METHODS.mindCreate, MindCreateInput),
  tagRequestBody(WS_METHODS.mindHistory, MindHistoryInput),
  tagRequestBody(WS_METHODS.mindProfileGet, MindProfileGetInput),
  tagRequestBody(WS_METHODS.mindProfileSet, MindProfileSetInput),
  tagRequestBody(WS_METHODS.subscribeCanvasEvents, Schema.Struct({})),
  tagRequestBody(WS_METHODS.canvasList, CanvasListInput),
  tagRequestBody(WS_METHODS.canvasGet, CanvasWorkInput),
  tagRequestBody(WS_METHODS.canvasGetAsset, CanvasAssetInput),
  tagRequestBody(WS_METHODS.canvasCopyAssets, CanvasCopyAssetsInput),
  tagRequestBody(WS_METHODS.canvasCreate, CanvasCreateInput),
  tagRequestBody(WS_METHODS.canvasCreateFolder, CanvasCreateInput),
  tagRequestBody(WS_METHODS.canvasUpdate, CanvasResourceUpdateInput),
  tagRequestBody(WS_METHODS.canvasDuplicate, CanvasDuplicateInput),
  tagRequestBody(WS_METHODS.canvasChangePages, CanvasPageChangeInput),
  tagRequestBody(WS_METHODS.canvasBindChat, CanvasBindChatInput),
  tagRequestBody(WS_METHODS.canvasLayout, CanvasPageLayoutInput),
  tagRequestBody(WS_METHODS.canvasEditLayers, CanvasEditLayersInput),
  tagRequestBody(WS_METHODS.canvasRestoreFrames, CanvasRestoreFramesInput),
  tagRequestBody(WS_METHODS.canvasChangeComments, CanvasCommentChangeInput),
  tagRequestBody(WS_METHODS.canvasImportImage, CanvasImportImageInput),
  tagRequestBody(WS_METHODS.canvasFontCatalog, Schema.Struct({})),
  tagRequestBody(WS_METHODS.canvasAddFont, CanvasAddFontInput),
  tagRequestBody(WS_METHODS.canvasTurnActivity, CanvasTurnActivityInput),
  tagRequestBody(WS_METHODS.canvasRestoreTurn, CanvasRestoreTurnInput),
  tagRequestBody(WS_METHODS.canvasSubmitRender, CanvasSubmitRenderInput),
  tagRequestBody(WS_METHODS.canvasSetChatSelection, CanvasChatSelectionInput),
  // Todo methods
  tagRequestBody(WS_METHODS.todoList, Schema.Struct({})),
  tagRequestBody(WS_METHODS.todoCreate, TodoCreateInput),
  tagRequestBody(WS_METHODS.todoUpdate, TodoUpdateInput),
  tagRequestBody(WS_METHODS.todoDelete, TodoDeleteInput),
  tagRequestBody(WS_METHODS.todoMissionCreate, TodoMissionCreateInput),
  tagRequestBody(WS_METHODS.todoMissionUpdate, TodoMissionUpdateInput),
  tagRequestBody(WS_METHODS.todoMissionDelete, TodoMissionDeleteInput),
  tagRequestBody(WS_METHODS.subscribeTodoEvents, Schema.Struct({})),
  tagRequestBody(WS_METHODS.externalCliSessionsList, ExternalCliSessionListInput),
  tagRequestBody(WS_METHODS.subscribeExternalCliSessions, ExternalCliSessionListInput),
  // Secret request methods
  tagRequestBody(WS_METHODS.secretRequestFulfill, SecretRequestFulfillInput),
  tagRequestBody(WS_METHODS.secretRequestCancel, SecretRequestCancelInput),
  tagRequestBody(WS_METHODS.subscribeSecretRequestEvents, Schema.Struct({})),
  tagRequestBody(WS_METHODS.externalCliSessionsImport, ExternalCliSessionImportInput),
  tagRequestBody(WS_METHODS.secretRequestAnswer, SecretRequestAnswerStruct).pipe(Schema.redact),
  tagRequestBody(WS_METHODS.projectAgentGetOverview, ProjectAgentGetOverviewInput),
  tagRequestBody(WS_METHODS.projectAgentListSummaries, ProjectAgentListSummariesInput),
  tagRequestBody(WS_METHODS.projectAgentConfigure, ProjectAgentConfigureInput),
  tagRequestBody(WS_METHODS.projectAgentResolveProposal, ProjectAgentResolveProposalInput),
  tagRequestBody(WS_METHODS.projectAgentListProposals, ProjectAgentListProposalsInput),
  tagRequestBody(WS_METHODS.projectAgentLinkProject, ProjectAgentLinkProjectInput),
  tagRequestBody(WS_METHODS.projectAgentUnlinkProject, ProjectAgentUnlinkProjectInput),
  tagRequestBody(WS_METHODS.projectAgentMoveThreadToHub, ProjectAgentMoveThreadToHubInput),
  tagRequestBody(WS_METHODS.projectAgentStartGoal, ProjectAgentStartGoalInput),
  tagRequestBody(WS_METHODS.projectAgentUpdateGoal, ProjectAgentUpdateGoalInput),
  tagRequestBody(WS_METHODS.projectAgentPauseGoal, ProjectAgentGoalControlInput),
  tagRequestBody(WS_METHODS.projectAgentResumeGoal, ProjectAgentGoalControlInput),
  tagRequestBody(WS_METHODS.projectAgentStopGoal, ProjectAgentGoalControlInput),
  tagRequestBody(WS_METHODS.projectAgentListTasks, ProjectAgentListTasksInput),
  tagRequestBody(WS_METHODS.projectAgentUpdateTask, ProjectAgentUpdateTaskInput),
  tagRequestBody(WS_METHODS.projectAgentCreateTask, ProjectAgentCreateTaskInput),
  tagRequestBody(WS_METHODS.projectAgentListEvidence, ProjectAgentListEvidenceInput),
  tagRequestBody(WS_METHODS.projectAgentListThreadIndex, ProjectAgentListThreadIndexInput),
  tagRequestBody(WS_METHODS.projectAgentExcludeThread, ProjectAgentExcludeThreadInput),
  tagRequestBody(WS_METHODS.projectAgentBackfillSummaries, ProjectAgentBackfillInput),
  tagRequestBody(WS_METHODS.projectAgentListActivity, ProjectAgentListActivityInput),
  tagRequestBody(WS_METHODS.projectAgentListDocuments, ProjectAgentListDocumentsInput),
  tagRequestBody(WS_METHODS.projectAgentReadDocument, ProjectAgentReadDocumentInput),
  tagRequestBody(WS_METHODS.projectAgentWriteDocument, ProjectAgentWriteDocumentInput),
  tagRequestBody(WS_METHODS.projectAgentExportDocuments, ProjectAgentExportDocumentsInput),
  tagRequestBody(WS_METHODS.projectAgentRefreshDigest, ProjectAgentRefreshDigestInput),
  tagRequestBody(WS_METHODS.projectAgentPauseGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentResumeGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentArchiveGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentUnarchiveGroup, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentRestartCoordinator, ProjectAgentGroupControlInput),
  tagRequestBody(WS_METHODS.projectAgentClearGroup, ProjectAgentClearGroupInput),
  tagRequestBody(WS_METHODS.projectAgentDeleteGroup, ProjectAgentDeleteGroupInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryList, ProjectAgentLibraryListInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryMkdir, ProjectAgentLibraryMkdirInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryRename, ProjectAgentLibraryRenameInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryDelete, ProjectAgentLibraryDeleteInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryHistory, ProjectAgentLibraryHistoryInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryRestore, ProjectAgentLibraryRestoreInput),
  tagRequestBody(WS_METHODS.projectAgentLibraryStatus, ProjectAgentLibraryStatusInput),
  tagRequestBody(WS_METHODS.projectAgentResolveWorker, ProjectAgentResolveWorkerInput),
  tagRequestBody(WS_METHODS.subscribeProjectAgentEvents, ProjectAgentSubscribeInput),

  // Decisions
  tagRequestBody(WS_METHODS.decisionsListResolvers, Schema.Struct({})),
  tagRequestBody(WS_METHODS.decisionsSaveResolver, DecisionsSaveResolverInput),
  tagRequestBody(WS_METHODS.decisionsCheckResolver, DecisionsResolverIdInput),
  tagRequestBody(WS_METHODS.decisionsRemoveResolver, DecisionsResolverIdInput),
  tagRequestBody(WS_METHODS.decisionsListRequests, DecisionsListRequestsInput),
  tagRequestBody(WS_METHODS.decisionsResolve, DecisionsResolveInput),
  tagRequestBody(WS_METHODS.matesList, MatesListInput),
  tagRequestBody(WS_METHODS.matesEnsureMain, MatesEnsureMainInput),
  tagRequestBody(WS_METHODS.matesCreate, MatesCreateInput),
  tagRequestBody(WS_METHODS.matesUpdate, MatesUpdateInput),
  tagRequestBody(WS_METHODS.matesRemove, MatesRemoveInput),
  tagRequestBody(WS_METHODS.matesUpdateSettings, MatesUpdateSettingsInput),
  tagRequestBody(WS_METHODS.matesCardAction, MatesCardActionInput),
  tagRequestBody(WS_METHODS.matesSuggest, MatesSuggestInput),
  tagRequestBody(WS_METHODS.matesCancelDelegation, MatesCancelDelegationInput),
  tagRequestBody(WS_METHODS.matesMergeProof, MatesMergeProofInput),
  tagRequestBody(WS_METHODS.matesMerge, MatesMergeInput),
  tagRequestBody(WS_METHODS.matesUpdateBranch, MatesUpdateBranchInput),
  tagRequestBody(WS_METHODS.matesStopAll, MatesStopAllInput),
  tagRequestBody(WS_METHODS.matesReact, MatesReactInput),
  tagRequestBody(WS_METHODS.matesMarkRead, MatesMarkReadInput),
  tagRequestBody(WS_METHODS.matesAddRule, MatesAddRuleInput),
  tagRequestBody(WS_METHODS.matesRemoveRule, MatesRemoveRuleInput),
  tagRequestBody(WS_METHODS.subscribeMatesEvents, MatesSubscribeInput),
  tagRequestBody(WS_METHODS.inboxRecapsList, ChatRecapsListInput),
  tagRequestBody(WS_METHODS.inboxRecapsMarkRead, ChatRecapsMarkReadInput),
  tagRequestBody(WS_METHODS.inboxRecapsMarkAllRead, ChatRecapsMarkAllReadInput),
  tagRequestBody(WS_METHODS.subscribeInboxRecapsEvents, ChatRecapsSubscribeInput),
]);

export const WebSocketRequest = Schema.Struct({
  id: TrimmedNonEmptyString,
  body: WebSocketRequestBody,
});
export type WebSocketRequest = typeof WebSocketRequest.Type;

export const WebSocketResponse = Schema.Struct({
  id: TrimmedNonEmptyString,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(
    Schema.Struct({
      message: Schema.String,
    }),
  ),
});
export type WebSocketResponse = typeof WebSocketResponse.Type;

export const WsPushSequence = NonNegativeInt;
export type WsPushSequence = typeof WsPushSequence.Type;

export const WsWelcomePayload = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  homeDir: Schema.optional(TrimmedNonEmptyString),
  chatWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  studioWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  groupsWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  projectName: TrimmedNonEmptyString,
  bootstrapProjectId: Schema.optional(ProjectId),
  bootstrapThreadId: Schema.optional(ThreadId),
});
export type WsWelcomePayload = typeof WsWelcomePayload.Type;

export interface WsPushPayloadByChannel {
  readonly [WS_CHANNELS.serverWelcome]: WsWelcomePayload;
  readonly [WS_CHANNELS.serverMaintenanceUpdated]: ServerLifecycleStreamEvent;
  readonly [WS_CHANNELS.serverConfigUpdated]: typeof ServerConfigUpdatedPayload.Type;
  readonly [WS_CHANNELS.serverProviderStatusesUpdated]: typeof ServerProviderStatusesUpdatedPayload.Type;
  readonly [WS_CHANNELS.serverKeepAwakeUpdated]: typeof ServerKeepAwakeUpdatedPayload.Type;
  readonly [WS_CHANNELS.serverSettingsUpdated]: typeof ServerSettingsUpdatedPayload.Type;
  readonly [WS_CHANNELS.automationEvent]: typeof AutomationStreamEvent.Type;
  readonly [WS_CHANNELS.canvasEvent]: typeof CanvasStreamEvent.Type;
  readonly [WS_CHANNELS.todoEvent]: typeof TodoStreamEvent.Type;
  readonly [WS_CHANNELS.secretRequestEvent]: typeof SecretRequestStreamEvent.Type;
  readonly [WS_CHANNELS.projectAgentEvent]: typeof ProjectAgentStreamEvent.Type;
  readonly [WS_CHANNELS.matesEvent]: typeof MateStreamEvent.Type;
  readonly [WS_CHANNELS.inboxRecapsEvent]: typeof ChatRecapStreamEvent.Type;
  readonly [WS_CHANNELS.gitActionProgress]: typeof GitActionProgressEvent.Type;
  readonly [WS_CHANNELS.gitWorktreeSetupProgress]: typeof GitWorktreeSetupProgressEvent.Type;
  readonly [WS_CHANNELS.projectProvisionProgress]: typeof GitHubProjectProvisionProgressEvent.Type;
  readonly [WS_CHANNELS.terminalEvent]: typeof TerminalEvent.Type;
  readonly [WS_CHANNELS.projectDevServerEvent]: typeof ProjectDevServerEvent.Type;
  readonly [DEVICE_WS_CHANNELS.event]: typeof DeviceEvent.Type;
  readonly [COMPUTER_WS_CHANNELS.event]: typeof ComputerEvent.Type;
  readonly [ORCHESTRATION_WS_CHANNELS.domainEvent]: OrchestrationEvent;
  readonly [ORCHESTRATION_WS_CHANNELS.shellEvent]: OrchestrationShellStreamItem;
  readonly [ORCHESTRATION_WS_CHANNELS.threadEvent]: OrchestrationThreadStreamItem;
}

export type WsPushChannel = keyof WsPushPayloadByChannel;
export type WsPushData<C extends WsPushChannel> = WsPushPayloadByChannel[C];

const makeWsPushSchema = <const Channel extends string, Payload extends Schema.Schema<any>>(
  channel: Channel,
  payload: Payload,
) =>
  Schema.Struct({
    type: Schema.Literal("push"),
    sequence: WsPushSequence,
    channel: Schema.Literal(channel),
    data: payload,
  });

export const WsPushServerWelcome = makeWsPushSchema(WS_CHANNELS.serverWelcome, WsWelcomePayload);
export const WsPushServerMaintenanceUpdated = makeWsPushSchema(
  WS_CHANNELS.serverMaintenanceUpdated,
  ServerLifecycleStreamEvent,
);
export const WsPushServerConfigUpdated = makeWsPushSchema(
  WS_CHANNELS.serverConfigUpdated,
  ServerConfigUpdatedPayload,
);
export const WsPushServerProviderStatusesUpdated = makeWsPushSchema(
  WS_CHANNELS.serverProviderStatusesUpdated,
  ServerProviderStatusesUpdatedPayload,
);
export const WsPushServerSettingsUpdated = makeWsPushSchema(
  WS_CHANNELS.serverSettingsUpdated,
  ServerSettingsUpdatedPayload,
);
export const WsPushServerKeepAwakeUpdated = makeWsPushSchema(
  WS_CHANNELS.serverKeepAwakeUpdated,
  ServerKeepAwakeUpdatedPayload,
);
export const WsPushAutomationEvent = makeWsPushSchema(
  WS_CHANNELS.automationEvent,
  AutomationStreamEvent,
);
export const WsPushCanvasEvent = makeWsPushSchema(WS_CHANNELS.canvasEvent, CanvasStreamEvent);
export const WsPushTodoEvent = makeWsPushSchema(WS_CHANNELS.todoEvent, TodoStreamEvent);
export const WsPushSecretRequestEvent = makeWsPushSchema(
  WS_CHANNELS.secretRequestEvent,
  SecretRequestStreamEvent,
);
export const WsPushProjectAgentEvent = makeWsPushSchema(
  WS_CHANNELS.projectAgentEvent,
  ProjectAgentStreamEvent,
);
export const WsPushMatesEvent = makeWsPushSchema(WS_CHANNELS.matesEvent, MateStreamEvent);
export const WsPushInboxRecapsEvent = makeWsPushSchema(
  WS_CHANNELS.inboxRecapsEvent,
  ChatRecapStreamEvent,
);
export const WsPushGitActionProgress = makeWsPushSchema(
  WS_CHANNELS.gitActionProgress,
  GitActionProgressEvent,
);
export const WsPushGitWorktreeSetupProgress = makeWsPushSchema(
  WS_CHANNELS.gitWorktreeSetupProgress,
  GitWorktreeSetupProgressEvent,
);
export const WsPushProjectProvisionProgress = makeWsPushSchema(
  WS_CHANNELS.projectProvisionProgress,
  GitHubProjectProvisionProgressEvent,
);
export const WsPushTerminalEvent = makeWsPushSchema(WS_CHANNELS.terminalEvent, TerminalEvent);
export const WsPushProjectDevServerEvent = makeWsPushSchema(
  WS_CHANNELS.projectDevServerEvent,
  ProjectDevServerEvent,
);
export const WsPushDeviceEvent = makeWsPushSchema(DEVICE_WS_CHANNELS.event, DeviceEvent);
export const WsPushComputerEvent = makeWsPushSchema(COMPUTER_WS_CHANNELS.event, ComputerEvent);
export const WsPushOrchestrationDomainEvent = makeWsPushSchema(
  ORCHESTRATION_WS_CHANNELS.domainEvent,
  OrchestrationEvent,
);
export const WsPushOrchestrationShellEvent = makeWsPushSchema(
  ORCHESTRATION_WS_CHANNELS.shellEvent,
  OrchestrationShellStreamItem,
);
export const WsPushOrchestrationThreadEvent = makeWsPushSchema(
  ORCHESTRATION_WS_CHANNELS.threadEvent,
  OrchestrationThreadStreamItem,
);

export const WsPushChannelSchema = Schema.Literals([
  WS_CHANNELS.gitActionProgress,
  WS_CHANNELS.gitWorktreeSetupProgress,
  WS_CHANNELS.projectProvisionProgress,
  WS_CHANNELS.serverWelcome,
  WS_CHANNELS.serverMaintenanceUpdated,
  WS_CHANNELS.serverConfigUpdated,
  WS_CHANNELS.serverProviderStatusesUpdated,
  WS_CHANNELS.serverKeepAwakeUpdated,
  WS_CHANNELS.serverSettingsUpdated,
  WS_CHANNELS.automationEvent,
  WS_CHANNELS.canvasEvent,
  WS_CHANNELS.todoEvent,
  WS_CHANNELS.secretRequestEvent,
  WS_CHANNELS.projectAgentEvent,
  WS_CHANNELS.matesEvent,
  WS_CHANNELS.inboxRecapsEvent,
  WS_CHANNELS.terminalEvent,
  WS_CHANNELS.projectDevServerEvent,
  DEVICE_WS_CHANNELS.event,
  COMPUTER_WS_CHANNELS.event,
  ORCHESTRATION_WS_CHANNELS.domainEvent,
  ORCHESTRATION_WS_CHANNELS.shellEvent,
  ORCHESTRATION_WS_CHANNELS.threadEvent,
]);
export type WsPushChannelSchema = typeof WsPushChannelSchema.Type;

export const WsPush = Schema.Union([
  WsPushServerWelcome,
  WsPushServerMaintenanceUpdated,
  WsPushServerConfigUpdated,
  WsPushServerProviderStatusesUpdated,
  WsPushServerKeepAwakeUpdated,
  WsPushServerSettingsUpdated,
  WsPushAutomationEvent,
  WsPushCanvasEvent,
  WsPushTodoEvent,
  WsPushSecretRequestEvent,
  WsPushProjectAgentEvent,
  WsPushMatesEvent,
  WsPushInboxRecapsEvent,
  WsPushGitActionProgress,
  WsPushGitWorktreeSetupProgress,
  WsPushProjectProvisionProgress,
  WsPushTerminalEvent,
  WsPushProjectDevServerEvent,
  WsPushDeviceEvent,
  WsPushComputerEvent,
  WsPushOrchestrationDomainEvent,
  WsPushOrchestrationShellEvent,
  WsPushOrchestrationThreadEvent,
]);
export type WsPush = typeof WsPush.Type;

export type WsPushMessage<C extends WsPushChannel> = Extract<WsPush, { channel: C }>;

export const WsPushEnvelopeBase = Schema.Struct({
  type: Schema.Literal("push"),
  sequence: WsPushSequence,
  channel: WsPushChannelSchema,
  data: Schema.Unknown,
});
export type WsPushEnvelopeBase = typeof WsPushEnvelopeBase.Type;

// ── Union of all server → client messages ─────────────────────────────

export const WsResponse = Schema.Union([WebSocketResponse, WsPush]);
export type WsResponse = typeof WsResponse.Type;
