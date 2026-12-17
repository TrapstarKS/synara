import {
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  WS_METHODS,
  WS_PEER_ACTOR_HUMAN,
  type ClientOrchestrationCommand,
  type WsPeerActor,
} from "@synara/contracts";

/**
 * The project id a paired computer puts in `thread.create` for a chat that belongs to no
 * project (the "Chats" entry of its project chip). The owning server never treats it as a
 * project: it creates the chat's own folder under its default chats location, exactly as a
 * project-less chat started on that computer does, and rewrites the command to that project.
 * The peer never names a path.
 */
export const PEER_PROJECTLESS_CHAT_PROJECT_ID = ProjectId.makeUnsafe("synara:peer-chat");

/**
 * Method policy for `peer` sessions (a paired computer's bridge), decision D5.
 * Every key of WS_METHODS and ORCHESTRATION_WS_METHODS is classified here, so
 * adding a method fails typecheck until someone decides. Everything else
 * (computer.*, device.*, coordination.*, unknown names) is denied.
 * `maintenance` (UPD-04, D-110) is denied unless the companion holds a live
 * maintenance grant for the session's peer; admission checks it per call.
 * `human` requires an attested human actor and explicit admission for the method.
 * Mates management (BOTN-D08) stays closed pending BOTN-D10.
 */
export type PeerMethodAccess = "allow" | "deny" | "maintenance" | "human";

export const PEER_WS_METHOD_ACCESS = {
  agentGatewayCall: "deny",
  projectsDiscoverScripts: "deny",
  projectsListDirectories: "deny",
  projectsSearchEntries: "deny",
  projectsSearchLocalEntries: "deny",
  projectsSearchContent: "deny",
  projectsPrewarmSearchIndex: "deny",
  editorIntelligence: "deny",
  editorDebugStart: "deny",
  editorDebugAction: "deny",
  editorDebugPoll: "deny",
  // Read-only file access for the owner's paired computers (owner decision 2026-12-11): file
  // links and markdown files of a remote thread open in the reading window. Never writes.
  projectsReadFile: "allow",
  projectsSubscribeFileChange: "deny",
  projectsResolveWorkspaceFileReferences: "deny",
  projectsResolveOutOfRootFileReference: "deny",
  // A read grant for an absolute path outside the thread's workspace, used by projectsReadFile.
  projectsCreateLocalFilePreviewGrant: "allow",
  projectsWriteFile: "deny",
  projectsRunDevServer: "deny",
  projectsStopDevServer: "deny",
  projectsListDevServers: "deny",
  subscribeProjectDevServerEvents: "deny",
  projectsProvisionFromGitHub: "deny",
  studioListThreadOutputs: "deny",
  filesystemBrowse: "deny",
  filesystemStat: "deny",
  shellOpenInEditor: "deny",
  gitPull: "deny",
  gitGithubRepository: "deny",
  gitStatus: "allow",
  gitReadWorkingTreeDiff: "allow",
  gitBlameLine: "deny",
  gitReadFileAtRev: "deny",
  gitWorkingTreeDiffStats: "deny",
  gitSummarizeDiff: "deny",
  gitRunStackedAction: "deny",
  gitListBranches: "deny",
  gitListRecentCommits: "deny",
  gitCreateWorktree: "deny",
  gitCreateDetachedWorktree: "deny",
  gitRemoveWorktree: "deny",
  gitCreateBranch: "deny",
  gitCheckout: "deny",
  gitStashAndCheckout: "deny",
  gitStashDrop: "deny",
  gitStashInfo: "deny",
  gitRemoveIndexLock: "deny",
  gitInit: "deny",
  gitStageFiles: "deny",
  gitUnstageFiles: "deny",
  gitHandoffThread: "deny",
  gitResolvePullRequest: "deny",
  gitPullRequestSnapshot: "deny",
  gitPreparePullRequestThread: "deny",
  githubInboxList: "deny",
  githubInboxIssueDetail: "deny",
  githubInboxIssueComment: "deny",
  pullRequestsDetail: "deny",
  pullRequestsDiff: "deny",
  pullRequestsAction: "deny",
  pullRequestsComment: "deny",
  pullRequestsEditTitle: "deny",
  pullRequestsSetPinned: "deny",
  pullRequestsGetAutoFix: "deny",
  pullRequestsSetAutoFix: "deny",
  terminalOpen: "deny",
  terminalWrite: "deny",
  terminalAckOutput: "deny",
  terminalResize: "deny",
  terminalClear: "deny",
  terminalRestart: "deny",
  terminalClose: "deny",
  serverGetRuntimeStatus: "allow",
  serverGetConfig: "deny",
  serverGetEnvironment: "allow",
  // Provider accounts and Orchestra support for the composer's pickers, without identity,
  // credentials or paths, so a chat started from a paired computer matches a local one.
  serverGetComposerCatalog: "allow",
  // Images of a thread the peer already reads, bounded and raster-only (DEV-54).
  serverReadAttachment: "allow",
  // Image files of this computer (markdown images, file links), bounded and raster-only.
  serverReadFileImage: "allow",
  // Attaches an image or file to a message for a thread of this computer: bounded, raster-only
  // images, staged for the sending session like the HTTP upload a local window uses.
  serverUploadAttachment: "allow",
  serverDesktopUpdateStatus: "maintenance",
  serverDesktopUpdate: "maintenance",
  serverGetSettings: "deny",
  serverUpdateSettings: "deny",
  serverRefreshProviders: "deny",
  serverUpdateProvider: "maintenance",
  serverListExternalMcpIntegrations: "deny",
  serverCreateExternalMcpIntegration: "deny",
  serverRevokeExternalMcpIntegration: "deny",
  serverRefreshExternalMcpPairing: "deny",
  serverReadHostedWorkspace: "deny",
  serverListMcpConnectors: "deny",
  serverListMcpConnectorProposals: "deny",
  // Paired-device view only: the server hides command, arguments, folder, env keys and URL
  // paths from a non-owner session and refuses to approve a stdio connector for one.
  serverResolveMcpConnectorProposal: "allow",
  serverConnectMcpConnector: "deny",
  serverDisconnectMcpConnector: "deny",
  serverGetMcpConnectorSetup: "deny",
  serverListWorktrees: "deny",
  serverGetStorageUsage: "deny",
  serverCleanupStorage: "deny",
  serverListLocalServers: "deny",
  // Proxies this computer's dev servers; not for paired computers.
  serverPreviewWebsite: "deny",
  serverStopLocalServer: "deny",
  serverGetProviderUsageSnapshot: "deny",
  serverListProviderUsage: "deny",
  // Usage windows, percentages, reset times and display labels of this computer's provider
  // accounts, with identity (email, organization, ids), credentials, paths and banked-reset
  // ids removed on the server, so the Usage section of a thread of this computer matches the
  // one shown here (owner decision, 2026-12-10).
  serverReadProviderUsageSummary: "allow",
  serverConsumeCodexResetCredit: "deny",
  statsGetProfileStats: "deny",
  statsGetProfileTokenStats: "deny",
  statsGetRecap: "deny",
  statsGetUsageAnalytics: "deny",
  serverGetDiagnostics: "deny",
  // Sanitized event/runtime pages of a thread the peer already reads; backs the agent tools
  // synara_read_thread_events / _runtime_events / _diagnose_thread on a paired computer.
  serverReadThreadDiagnostics: "allow",
  serverPrewarmVoice: "deny",
  serverTranscribeVoice: "deny",
  // The recap of a thread the peer already reads, generated here with this computer's own
  // accounts. For a peer the server derives the folder and model from the thread and ignores
  // the request's cwd, provider options, codex home and model fields (owner decision, 2026-12-10).
  serverGenerateThreadRecap: "allow",
  // The host derives the conversation and account from the settled thread and turn IDs.
  serverGenerateComposerPrediction: "human",
  serverGenerateAutomationIntent: "deny",
  serverUpsertKeybinding: "deny",
  serverEditKeybindings: "deny",
  subscribeServerLifecycle: "deny",
  subscribeServerConfig: "deny",
  subscribeServerProviderStatuses: "deny",
  subscribeServerKeepAwake: "deny",
  subscribeServerSettings: "deny",
  subscribeTerminalEvents: "deny",
  subscribeOrchestrationDomainEvents: "deny",
  providerGetComposerCapabilities: "allow",
  providerCompactThread: "deny",
  providerPrewarmThread: "deny",
  providerClaudeCacheKeepWarm: "deny",
  // A chat on a paired computer needs its native commands (e.g. /compact for a summary resume).
  providerListCommands: "allow",
  providerListSkills: "deny",
  providerListSkillsCatalog: "deny",
  providerListPlugins: "deny",
  providerReadPlugin: "deny",
  providerListModels: "allow",
  providerListAgents: "deny",
  providerListMcpServers: "deny",
  providerReloadMcpServers: "deny",
  providerConnectMcpServer: "deny",
  providerDisconnectMcpServer: "deny",
  providerRestartMcpServer: "deny",
  providerChatGptConnector: "deny",
  providerRestartChatGptTunnel: "deny",
  providerRotateChatGptSecret: "deny",
  providerOpenChatGptLogin: "deny",
  providerAddMcpServer: "deny",
  accountStatus: "deny",
  accountBillingStatus: "deny",
  accountBillingCheckout: "deny",
  accountBillingPortal: "deny",
  accountSendOtp: "deny",
  accountAuthenticateOtp: "deny",
  accountBeginSso: "deny",
  accountCompleteSso: "deny",
  accountCancelSso: "deny",
  accountUsageSummary: "deny",
  accountSaveInboxRecap: "deny",
  accountListInboxRecaps: "deny",
  accountDeleteInboxRecap: "deny",
  accountUpdateProfile: "deny",
  accountUploadAvatar: "deny",
  accountDeleteAvatar: "deny",
  accountDelete: "deny",
  accountSignOut: "deny",
  accountOpenVerificationUrl: "deny",
  hostsList: "deny",
  hostsUpdate: "deny",
  hostsDelete: "deny",
  hostsListDevices: "deny",
  hostsRevokeDevice: "deny",
  hostsApproveDeviceLink: "deny",
  hostsRequestGrant: "deny",
  hostsEnrollment: "deny",
  hostsUnlinkLocalHost: "deny",
  hostsListSessions: "deny",
  hostsEndSession: "deny",
  hostsBeginSyncKeyPairing: "deny",
  hostsOfferSyncKey: "deny",
  hostsReceiveSyncKey: "deny",
  hostsConfirmSyncKey: "deny",
  hostsRemoteAccess: "deny",
  hostsConnect: "deny",
  hostsDisconnect: "deny",
  hostsListConnections: "deny",
  automationList: "deny",
  automationGetMemory: "deny",
  automationCreate: "deny",
  automationUpdate: "deny",
  automationDelete: "deny",
  automationRunNow: "deny",
  automationCancelRun: "deny",
  automationMarkRunRead: "deny",
  automationArchiveRun: "deny",
  automationResolveProposal: "deny",
  subscribeAutomationEvents: "deny",
  mindList: "deny",
  mindSearch: "deny",
  mindForget: "deny",
  mindSetPinned: "deny",
  mindAffirm: "deny",
  mindUpdate: "deny",
  mindHistory: "deny",
  mindProfileGet: "deny",
  mindProfileSet: "deny",
  todoList: "deny",
  todoCreate: "deny",
  todoUpdate: "deny",
  todoDelete: "deny",
  subscribeTodoEvents: "deny",
  externalCliSessionsList: "deny",
  subscribeExternalCliSessions: "deny",
  // Hub reads (owner decision, 2026-12-10): a paired computer lists this computer's Hubs,
  // their members and work, so its sidebar files Hub workers under Hubs, not Recent.
  projectAgentGetOverview: "allow",
  projectAgentListSummaries: "allow",
  projectAgentConfigure: "deny",
  projectAgentResolveProposal: "allow",
  projectAgentListProposals: "allow",
  projectAgentLinkProject: "deny",
  projectAgentUnlinkProject: "deny",
  projectAgentStartGoal: "deny",
  projectAgentUpdateGoal: "deny",
  projectAgentPauseGoal: "deny",
  projectAgentResumeGoal: "deny",
  projectAgentStopGoal: "deny",
  projectAgentListTasks: "allow",
  projectAgentUpdateTask: "deny",
  projectAgentCreateTask: "deny",
  projectAgentListEvidence: "allow",
  projectAgentListThreadIndex: "allow",
  projectAgentExcludeThread: "deny",
  projectAgentBackfillSummaries: "deny",
  projectAgentListActivity: "allow",
  projectAgentListDocuments: "allow",
  projectAgentReadDocument: "allow",
  projectAgentWriteDocument: "deny",
  projectAgentExportDocuments: "deny",
  projectAgentRefreshDigest: "deny",
  projectAgentPauseGroup: "deny",
  projectAgentResumeGroup: "deny",
  projectAgentArchiveGroup: "deny",
  projectAgentUnarchiveGroup: "deny",
  projectAgentRestartCoordinator: "deny",
  projectAgentClearGroup: "deny",
  projectAgentDeleteGroup: "deny",
  projectAgentLibraryList: "deny",
  projectAgentLibraryMkdir: "deny",
  projectAgentLibraryRename: "deny",
  projectAgentLibraryDelete: "deny",
  projectAgentLibraryHistory: "deny",
  projectAgentLibraryRestore: "deny",
  projectAgentLibraryStatus: "deny",
  projectAgentResolveWorker: "deny",
  subscribeProjectAgentEvents: "allow",
  projectAgentMoveThreadToHub: "deny",
  serverGetMaintenanceInventory: "maintenance",
  // Peer registry is the desktop owner's admin surface; a peer never manages peers.
  peersList: "deny",
  peersAdd: "deny",
  peersRemove: "deny",
  peersRename: "deny",
  peersListRequests: "deny",
  peersAcceptRequest: "deny",
  peersDeclineRequest: "deny",
  // A peer never grants itself "may update this machine" (D-110).
  peersMaintenanceList: "deny",
  peersSetMaintenanceGrant: "deny",
  peersSetAgentsAllowed: "deny",
  peersSetHubBridge: "deny",
  peersRenew: "deny",
  peersCreatePairingLink: "deny",
  subscribePeers: "deny",
  mindCreate: "deny",
  todoMissionCreate: "deny",
  todoMissionUpdate: "deny",
  todoMissionDelete: "deny",
  externalCliSessionsImport: "deny",
  secretRequestFulfill: "human",
  secretRequestCancel: "human",
  subscribeSecretRequestEvents: "human",
  // Decision resolvers and answers are the owner's (DEC-17); a peer never registers or resolves.
  decisionsListResolvers: "deny",
  decisionsSaveResolver: "deny",
  decisionsCheckResolver: "deny",
  decisionsRemoveResolver: "deny",
  decisionsListRequests: "deny",
  decisionsResolve: "deny",
  // BOT-96: bot bindings and caller identity are owner-only.
  serverListExternalMcpBotBindings: "deny",
  serverUpsertExternalMcpBotBinding: "deny",
  serverRemoveExternalMcpBotBinding: "deny",
  serverSetExternalMcpCallerIdentity: "deny",
  serverRotateExternalMcpCallerSecret: "deny",
  serverDisableExternalMcpCallerIdentity: "deny",
  // BOT-37: push destinations are owner-only (URL and secret never leave the owner).
  serverListExternalMcpPushDestinations: "deny",
  serverCreateExternalMcpPushDestination: "deny",
  serverRotateExternalMcpPushDestinationSecret: "deny",
  serverSetExternalMcpPushDestinationBinding: "deny",
  serverRemoveExternalMcpPushDestination: "deny",
  serverReadExternalMcpPushDeliveryStatus: "deny",
  // BOT-50: same guard as serverReadHostedWorkspace (owner-only hosted workspace reads).
  serverReadHostedBots: "deny",
  // Upstream 1.8 methods (remote handoff, design canvas, Inbox recaps, secret answers,
  // connector proposals): owner-only for peers until each one is reviewed against D5.
  remoteThreadHandoff: "deny",
  remoteThreadHandoffExport: "deny",
  remoteThreadHandoffReceive: "deny",
  remoteThreadHandoffWorkspace: "deny",
  // File or folder check before a file link opens; read-only.
  projectsResolveEntry: "allow",
  filesystemCreateFolder: "deny",
  serverGetMcpConnectorProposal: "allow",
  serverCompleteMcpConnectorAuthorization: "deny",
  accountRecordOpening: "deny",
  subscribeCanvasEvents: "deny",
  canvasList: "deny",
  canvasGet: "deny",
  canvasGetAsset: "deny",
  canvasCopyAssets: "deny",
  canvasCreate: "deny",
  canvasCreateFolder: "deny",
  canvasUpdate: "deny",
  canvasDuplicate: "deny",
  canvasChangePages: "deny",
  canvasBindChat: "deny",
  canvasLayout: "deny",
  canvasEditLayers: "deny",
  canvasRestoreFrames: "deny",
  canvasChangeComments: "deny",
  canvasImportImage: "deny",
  canvasFontCatalog: "deny",
  canvasAddFont: "deny",
  canvasTurnActivity: "deny",
  canvasRestoreTurn: "deny",
  canvasSubmitRender: "deny",
  canvasSetChatSelection: "deny",
  secretRequestAnswer: "deny",
  // BOTN-D08 (absorbs BOTN-30): Mates on a paired computer. Reading, chat and stopping work are
  // open; the chat itself goes through dispatchCommand. cardAction is narrowed per card kind on
  // the server (only delegation Start/Not now). Management is `human` (BOTN-D10).
  matesList: "allow",
  subscribeMatesEvents: "allow",
  matesMarkRead: "allow",
  matesReact: "allow",
  matesCardAction: "allow",
  matesCancelDelegation: "allow",
  matesStopAll: "allow",
  matesMergeProof: "allow",
  matesEnsureMain: "human",
  matesCreate: "human",
  matesUpdate: "human",
  matesRemove: "human",
  matesUpdateSettings: "human",
  matesSuggest: "human",
  matesMerge: "human",
  matesUpdateBranch: "human",
  matesApplyLocal: "human",
  matesAddRule: "human",
  matesRemoveRule: "human",
  inboxRecapsList: "deny",
  inboxRecapsMarkRead: "deny",
  inboxRecapsMarkAllRead: "deny",
  subscribeInboxRecapsEvents: "deny",
} as const satisfies Record<keyof typeof WS_METHODS, PeerMethodAccess>;

export const PEER_ORCHESTRATION_METHOD_ACCESS = {
  getSnapshot: "deny",
  getShellSnapshot: "allow",
  getThreadDetailSnapshot: "allow",
  searchThreads: "allow",
  dispatchCommand: "allow",
  settleTurnDispatch: "allow",
  importThread: "deny",
  listProjectImports: "deny",
  importProject: "deny",
  loadProjectImportHistory: "deny",
  regenerateThreadTitle: "deny",
  repairState: "deny",
  getTurnDiff: "allow",
  getFullThreadDiff: "allow",
  getInlineVisual: "deny",
  // Artifacts are tied to this computer's Alto account.
  artifact: "deny",
  replayEvents: "deny",
  listProviderDeliveryBlockers: "allow",
  reconcileProviderDelivery: "deny",
  prepareQuitResume: "deny",
  // A paired computer is another window of the same person (owner decision, 2026-12-10):
  // reading a chat there marks it read here too.
  markThreadSeen: "allow",
  subscribeShell: "allow",
  unsubscribeShell: "allow",
  subscribeThread: "allow",
  unsubscribeThread: "allow",
  // Upstream project-import discovery reads local transcripts: owner-only.
  listProjectImportThreads: "deny",
  findProjectImportSessions: "deny",
} as const satisfies Record<keyof typeof ORCHESTRATION_WS_METHODS, PeerMethodAccess>;

function methodsWith<K extends string>(
  methods: Record<K, string>,
  access: Record<K, PeerMethodAccess>,
  value: PeerMethodAccess = "allow",
): string[] {
  return (Object.keys(access) as K[])
    .filter((key) => access[key] === value)
    .map((key) => methods[key]);
}

const peerMaintenanceMethods: ReadonlySet<string> = new Set(
  methodsWith(WS_METHODS, PEER_WS_METHOD_ACCESS, "maintenance"),
);

const peerHumanOnlyMethods: ReadonlySet<string> = new Set(
  methodsWith(WS_METHODS, PEER_WS_METHOD_ACCESS, "human"),
);

const peerAllowedMethods: ReadonlySet<string> = new Set([
  ...methodsWith(WS_METHODS, PEER_WS_METHOD_ACCESS),
  // dispatchCommand is narrowed per command.type (DEV-23/DEV-25); settleTurnDispatch only settles.
  ...methodsWith(ORCHESTRATION_WS_METHODS, PEER_ORCHESTRATION_METHOD_ACCESS),
]);

/** Only the connection's attested actor can grant access beyond the default peer policy. */
export function isPeerMethodAllowed(method: string, actor?: WsPeerActor): boolean {
  if (peerAllowedMethods.has(method)) return true;
  return (
    actor === WS_PEER_ACTOR_HUMAN &&
    (method === WS_METHODS.serverGenerateComposerPrediction ||
      method === WS_METHODS.secretRequestFulfill ||
      method === WS_METHODS.secretRequestCancel ||
      method === WS_METHODS.subscribeSecretRequestEvents) &&
    isPeerHumanOnlyMethod(method)
  );
}

/** True for the `maintenance` class: allowed to a `peer` only with a live grant. */
export function isPeerMaintenanceMethod(method: string): boolean {
  return peerMaintenanceMethods.has(method);
}

/** A human-only classification by itself does not grant admission. */
export function isPeerHumanOnlyMethod(method: string): boolean {
  return peerHumanOnlyMethods.has(method);
}

/**
 * Thread commands D5 lets a `peer` dispatch. DEV-23 classifies every `command.type`;
 * the controls below read this set until then.
 */
export const PEER_ALLOWED_THREAD_COMMAND_TYPES: ReadonlySet<ClientOrchestrationCommand["type"]> =
  new Set<ClientOrchestrationCommand["type"]>([
    "thread.create",
    "thread.turn.start",
    "thread.turn.interrupt",
    "thread.approval.respond",
    "thread.user-input.respond",
    "thread.async-user-input.dismiss",
    "thread.interaction-mode.set",
    "thread.runtime-mode.set",
  ]);

interface PeerThreadControlRequirement {
  /** WS methods the control calls on the thread's own server. */
  readonly methods: ReadonlyArray<keyof typeof WS_METHODS>;
  /** Orchestration commands the control dispatches to the thread's own server. */
  readonly commands: ReadonlyArray<ClientOrchestrationCommand["type"]>;
  /** The control acts on this window's computer, whatever the thread's server allows. */
  readonly localOnly?: true;
}

/**
 * Decision D8: the chat controls a remote (peer) thread can offer. A control shows only when
 * every method and command it needs is allowed to a `peer` session, so the server policy above
 * stays the single source for what a remote thread hides.
 */
export const PEER_THREAD_CONTROL_REQUIREMENTS = {
  terminal: { methods: ["terminalOpen", "terminalWrite"], commands: [] },
  files: {
    methods: ["projectsSearchEntries", "projectsReadFile", "filesystemBrowse"],
    commands: [],
  },
  editor: { methods: ["shellOpenInEditor", "projectsReadFile"], commands: [] },
  browserPanel: { methods: [], commands: [], localOnly: true },
  gitWrite: { methods: ["gitRunStackedAction", "gitCheckout", "gitCreateBranch"], commands: [] },
  pullRequest: { methods: ["gitResolvePullRequest", "pullRequestsDetail"], commands: [] },
  handoff: { methods: ["gitHandoffThread"], commands: ["thread.handoff.create"] },
  fork: { methods: [], commands: ["thread.fork.create"] },
  pins: {
    methods: [],
    commands: [
      "thread.pinned-message.add",
      "thread.pinned-message.remove",
      "thread.pinned-message.done.set",
      "thread.pinned-message.label.set",
    ],
  },
} as const satisfies Record<string, PeerThreadControlRequirement>;

export type PeerThreadControl = keyof typeof PEER_THREAD_CONTROL_REQUIREMENTS;
export type PeerThreadControlVisibility = Readonly<Record<PeerThreadControl, boolean>>;

function isPeerThreadControlAllowed(requirement: PeerThreadControlRequirement): boolean {
  if (requirement.localOnly) return false;
  return (
    requirement.methods.every((method) => PEER_WS_METHOD_ACCESS[method] === "allow") &&
    requirement.commands.every((type) => PEER_ALLOWED_THREAD_COMMAND_TYPES.has(type))
  );
}

function mapThreadControls(
  visible: (requirement: PeerThreadControlRequirement) => boolean,
): PeerThreadControlVisibility {
  const entries = Object.entries(PEER_THREAD_CONTROL_REQUIREMENTS) as Array<
    [PeerThreadControl, PeerThreadControlRequirement]
  >;
  return Object.fromEntries(
    entries.map(([control, requirement]) => [control, visible(requirement)]),
  ) as Record<PeerThreadControl, boolean>;
}

/** Every control, as a chat on this window's own server shows them. */
export const LOCAL_THREAD_CONTROLS: PeerThreadControlVisibility = mapThreadControls(() => true);

/** The controls a remote (peer) thread shows, derived from the method and command policy. */
export const PEER_THREAD_CONTROLS: PeerThreadControlVisibility = mapThreadControls(
  isPeerThreadControlAllowed,
);
