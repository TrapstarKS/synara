import {
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
  WsRpcError,
  type ClientOrchestrationCommand,
  type OrchestrationCommand,
} from "@synara/contracts";
import { Effect, Option } from "effect";

import { sanitizePeerDispatchCommand as limitPeerCommandPayload } from "./orchestration/dispatchCommandNormalization";
import type { ProjectionPendingInteractionRepositoryShape } from "./persistence/Services/ProjectionPendingInteractions";
import { CurrentWsSessionRole } from "./wsConnectionSessions";

/**
 * Method policy for `peer` sessions (a paired computer's bridge), decision D5.
 * Every key of WS_METHODS and ORCHESTRATION_WS_METHODS is classified here, so
 * adding a method fails typecheck until someone decides. Everything else
 * (computer.*, device.*, coordination.*, unknown names) is denied.
 */
export type PeerMethodAccess = "allow" | "deny";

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
  projectsReadFile: "deny",
  projectsSubscribeFileChange: "deny",
  projectsResolveWorkspaceFileReferences: "deny",
  projectsResolveOutOfRootFileReference: "deny",
  projectsCreateLocalFilePreviewGrant: "deny",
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
  serverDesktopUpdateStatus: "deny",
  serverDesktopUpdate: "deny",
  serverGetSettings: "deny",
  serverUpdateSettings: "deny",
  serverRefreshProviders: "deny",
  serverUpdateProvider: "deny",
  serverListExternalMcpIntegrations: "deny",
  serverCreateExternalMcpIntegration: "deny",
  serverRevokeExternalMcpIntegration: "deny",
  serverRefreshExternalMcpPairing: "deny",
  serverReadHostedWorkspace: "deny",
  serverListMcpConnectors: "deny",
  serverListMcpConnectorProposals: "deny",
  serverResolveMcpConnectorProposal: "deny",
  serverConnectMcpConnector: "deny",
  serverDisconnectMcpConnector: "deny",
  serverGetMcpConnectorSetup: "deny",
  serverListWorktrees: "deny",
  serverGetStorageUsage: "deny",
  serverCleanupStorage: "deny",
  serverListLocalServers: "deny",
  serverStopLocalServer: "deny",
  serverGetProviderUsageSnapshot: "deny",
  serverListProviderUsage: "deny",
  serverConsumeCodexResetCredit: "deny",
  statsGetProfileStats: "deny",
  statsGetProfileTokenStats: "deny",
  statsGetRecap: "deny",
  statsGetUsageAnalytics: "deny",
  serverGetDiagnostics: "deny",
  serverReadThreadDiagnostics: "deny",
  serverPrewarmVoice: "deny",
  serverTranscribeVoice: "deny",
  serverGenerateThreadRecap: "deny",
  serverGenerateComposerPrediction: "deny",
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
  providerListCommands: "deny",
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
  projectAgentGetOverview: "deny",
  projectAgentListSummaries: "deny",
  projectAgentConfigure: "deny",
  projectAgentLinkProject: "deny",
  projectAgentUnlinkProject: "deny",
  projectAgentStartGoal: "deny",
  projectAgentUpdateGoal: "deny",
  projectAgentPauseGoal: "deny",
  projectAgentResumeGoal: "deny",
  projectAgentStopGoal: "deny",
  projectAgentListTasks: "deny",
  projectAgentUpdateTask: "deny",
  projectAgentCreateTask: "deny",
  projectAgentListEvidence: "deny",
  projectAgentListThreadIndex: "deny",
  projectAgentExcludeThread: "deny",
  projectAgentBackfillSummaries: "deny",
  projectAgentListActivity: "deny",
  projectAgentListDocuments: "deny",
  projectAgentReadDocument: "deny",
  projectAgentWriteDocument: "deny",
  projectAgentExportDocuments: "deny",
  projectAgentRefreshDigest: "deny",
  projectAgentPauseGroup: "deny",
  projectAgentResumeGroup: "deny",
  projectAgentArchiveGroup: "deny",
  projectAgentUnarchiveGroup: "deny",
  projectAgentRestartCoordinator: "deny",
  projectAgentDeleteGroup: "deny",
  projectAgentLibraryList: "deny",
  projectAgentLibraryMkdir: "deny",
  projectAgentLibraryRename: "deny",
  projectAgentLibraryDelete: "deny",
  projectAgentLibraryHistory: "deny",
  projectAgentLibraryRestore: "deny",
  projectAgentLibraryStatus: "deny",
  projectAgentResolveWorker: "deny",
  subscribeProjectAgentEvents: "deny",
  projectAgentMoveThreadToHub: "deny",
  serverGetMaintenanceInventory: "deny",
  // Peer registry is the desktop owner's admin surface; a peer never manages peers.
  peersList: "deny",
  peersAdd: "deny",
  peersRemove: "deny",
  mindCreate: "deny",
  todoMissionCreate: "deny",
  todoMissionUpdate: "deny",
  todoMissionDelete: "deny",
  externalCliSessionsImport: "deny",
  secretRequestFulfill: "deny",
  secretRequestCancel: "deny",
  subscribeSecretRequestEvents: "deny",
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
  replayEvents: "deny",
  listProviderDeliveryBlockers: "allow",
  reconcileProviderDelivery: "deny",
  prepareQuitResume: "deny",
  // DEV-80: seen state is the owner's; outside the D5 allowlist.
  markThreadSeen: "deny",
  subscribeShell: "allow",
  unsubscribeShell: "allow",
  subscribeThread: "allow",
  unsubscribeThread: "allow",
} as const satisfies Record<keyof typeof ORCHESTRATION_WS_METHODS, PeerMethodAccess>;

function allowedValues<K extends string>(
  methods: Record<K, string>,
  access: Record<K, PeerMethodAccess>,
): string[] {
  return (Object.keys(access) as K[])
    .filter((key) => access[key] === "allow")
    .map((key) => methods[key]);
}

const peerAllowedMethods: ReadonlySet<string> = new Set([
  ...allowedValues(WS_METHODS, PEER_WS_METHOD_ACCESS),
  // dispatchCommand is narrowed per command.type (DEV-23/DEV-25); settleTurnDispatch only settles.
  ...allowedValues(ORCHESTRATION_WS_METHODS, PEER_ORCHESTRATION_METHOD_ACCESS),
]);

/** Default-deny: true only for methods D5 allows a `peer` session to call. */
export function isPeerMethodAllowed(method: string): boolean {
  return peerAllowedMethods.has(method);
}

/**
 * command.type policy for `peer` sessions on orchestration.dispatchCommand
 * (decision D5). Keyed by every literal of OrchestrationCommand (client and
 * internal), so a new command type fails typecheck until classified. Internal
 * types cannot arrive over the wire; they are listed deny so the record stays
 * exhaustive. Payload limits (approval-required runtime mode on create, no
 * "always allow" approvals) belong to the dispatch filter (DEV-25/DEV-26).
 */
export const PEER_COMMAND_TYPE_ACCESS = {
  "space.create": "deny",
  "space.meta.update": "deny",
  "space.reorder": "deny",
  "space.delete": "deny",
  "space.projects.assign": "deny",
  "project.create": "deny",
  "project.meta.update": "deny",
  "project.delete": "deny",
  "thread.create": "allow",
  "thread.handoff.create": "deny",
  "thread.fork.create": "deny",
  "thread.delete": "deny",
  "thread.archive": "deny",
  "thread.unarchive": "deny",
  "thread.meta.update": "deny",
  "thread.pull-request.link": "deny",
  "thread.pull-request.unlink": "deny",
  "thread.pinned-message.add": "deny",
  "thread.pinned-message.remove": "deny",
  "thread.pinned-message.done.set": "deny",
  "thread.pinned-message.label.set": "deny",
  "thread.runtime-mode.set": "deny",
  "thread.interaction-mode.set": "allow",
  "thread.turn.start": "allow",
  "thread.turn.resume": "deny",
  "thread.claude-cache.respond": "deny",
  "thread.turn.interrupt": "allow",
  "thread.task.stop": "deny",
  "thread.task.background": "deny",
  "thread.approval.respond": "allow",
  "thread.user-input.respond": "allow",
  "thread.checkpoint.revert": "deny",
  "thread.message.edit-and-resend": "deny",
  "thread.activity.append": "deny",
  "thread.session.stop": "deny",
  // Internal-only commands (not in ClientOrchestrationCommand).
  "thread.usage-limit.admit": "deny",
  "thread.usage-limit.source": "deny",
  "thread.usage-limit.schedule": "deny",
  "thread.usage-limit.defer": "deny",
  "thread.usage-limit.started": "deny",
  "thread.usage-limit.finish": "deny",
  "thread.usage-limit.resume": "deny",
  "thread.usage-limit.cancel": "deny",
  "thread.usage-limit.cancel-turn": "deny",
  "thread.claude-cache.compacted": "deny",
  "thread.claude-cache.set": "deny",
  "thread.session.set": "deny",
  "thread.goal.continue": "deny",
  "thread.messages.import": "deny",
  "thread.message.assistant.delta": "deny",
  "thread.message.assistant.complete": "deny",
  "thread.message.user.bind-turn": "deny",
  "thread.message.user.set-turn-boundary": "deny",
  "thread.proposed-plan.upsert": "deny",
  "thread.turn.diff.complete": "deny",
  "thread.revert.complete": "deny",
  "thread.conversation.rollback": "deny",
  "thread.conversation.rollback.complete": "deny",
  "thread.turn.dispatch-queued": "deny",
  "thread.sidechat.activity.record": "deny",
  "thread.sidechat.expire": "deny",
  "thread.pull-request.sync": "deny",
} as const satisfies Record<OrchestrationCommand["type"], PeerMethodAccess>;

/** Default-deny: true only for the command types D5 allows a `peer` to dispatch. */
export function isPeerCommandTypeAllowed(type: string): boolean {
  return Object.hasOwn(PEER_COMMAND_TYPE_ACCESS, type)
    ? PEER_COMMAND_TYPE_ACCESS[type as keyof typeof PEER_COMMAND_TYPE_ACCESS] === "allow"
    : false;
}

export const PEER_COMMAND_DENIED_MESSAGE = "This command is not available to a paired computer.";

/**
 * dispatchCommand guard (DEV-25): the connection-pinned role decides, never the
 * payload. Only `peer` sessions are narrowed; owner and client pass unchanged.
 */
export function requirePeerCommandTypeAllowed(command: { readonly type: string }) {
  return Effect.gen(function* () {
    if ((yield* CurrentWsSessionRole) === "peer" && !isPeerCommandTypeAllowed(command.type)) {
      return yield* Effect.fail(new WsRpcError({ message: PEER_COMMAND_DENIED_MESSAGE }));
    }
  });
}

export const PEER_WORKSPACE_DENIED_MESSAGE =
  "A paired computer cannot choose the working directory or worktree of a thread.";
export const PEER_ACCEPT_FOR_SESSION_DENIED_MESSAGE =
  "A paired computer cannot approve a request for the whole session.";
export const PEER_STALE_INTERACTION_MESSAGE =
  "This request is no longer current on this computer. Refresh and answer it again.";

/** Looks up the durable pending-interaction row; the authority on its current lifecycle generation. */
export type PeerPendingInteractionLookup =
  ProjectionPendingInteractionRepositoryShape["getByIdentity"];

const denyPeer = (message: string) => Effect.fail(new WsRpcError({ message }));

/**
 * dispatchCommand payload guard (DEV-27, decision D5), run after the
 * command.type guard. Only `peer` sessions are narrowed; owner and client
 * pass unchanged. Dangerous fields are refused rather than corrected:
 * a workspace path or non-local env mode on thread.create, an
 * `acceptForSession` decision, and an approval or user-input answer whose
 * `lifecycleGeneration` is missing or not the pending row's current one.
 * The only correction is `requestedBy: "user"` on thread.turn.interrupt, so a
 * peer cannot pass its interrupt off as agent or system intent. Without a
 * lookup (or when it fails) answers are refused: fail closed.
 */
export function sanitizePeerDispatchCommand<C extends ClientOrchestrationCommand>(
  command: C,
  lookupPendingInteraction: PeerPendingInteractionLookup | undefined,
): Effect.Effect<C, WsRpcError> {
  return Effect.gen(function* () {
    if ((yield* CurrentWsSessionRole) !== "peer") return command;
    const candidate: ClientOrchestrationCommand = command;
    switch (candidate.type) {
      case "thread.create": {
        if (
          candidate.workingDirectory != null ||
          candidate.worktreePath != null ||
          candidate.associatedWorktreePath != null ||
          candidate.associatedWorktreeBranch != null ||
          candidate.associatedWorktreeRef != null ||
          (candidate.envMode ?? "local") !== "local"
        ) {
          return yield* denyPeer(PEER_WORKSPACE_DENIED_MESSAGE);
        }
        return command;
      }
      case "thread.turn.interrupt":
        return { ...command, requestedBy: "user" };
      case "thread.approval.respond":
      case "thread.user-input.respond": {
        if (
          candidate.type === "thread.approval.respond" &&
          candidate.decision === "acceptForSession"
        ) {
          return yield* denyPeer(PEER_ACCEPT_FOR_SESSION_DENIED_MESSAGE);
        }
        const generation = candidate.lifecycleGeneration;
        if (generation === undefined || lookupPendingInteraction === undefined) {
          return yield* denyPeer(PEER_STALE_INTERACTION_MESSAGE);
        }
        const row = yield* lookupPendingInteraction({
          threadId: candidate.threadId,
          interactionKind: candidate.type === "thread.approval.respond" ? "approval" : "userInput",
          requestId: candidate.requestId,
        }).pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(row) || row.value.lifecycleGeneration !== generation) {
          return yield* denyPeer(PEER_STALE_INTERACTION_MESSAGE);
        }
        return command;
      }
      default:
        return command;
    }
  });
}

/**
 * settleTurnDispatch guard (DEV-51). Settlement finds the original send by its command
 * fingerprint, and a peer's send was fingerprinted after the D5 payload limits (no provider
 * or computer-control fields, approval-required runtime mode). A peer settles that same
 * limited command, so a message its computer already accepted resolves as accepted instead
 * of an identity mismatch. Settlement never starts a turn. Owner and client pass unchanged.
 */
export function limitPeerSettleCommand<C extends ClientOrchestrationCommand>(
  command: C,
): Effect.Effect<C, WsRpcError> {
  return Effect.gen(function* () {
    if ((yield* CurrentWsSessionRole) !== "peer") return command;
    yield* requirePeerCommandTypeAllowed(command);
    return limitPeerCommandPayload(command) as C;
  });
}
