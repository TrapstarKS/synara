import type {
  HubConfigPatch,
  HubMoveRequest,
  HubProposal,
  HubSpec,
  ProjectActivity,
  ProjectAgentBackfillInput,
  ProjectAgentClearGroupInput,
  ProjectAgentConfigureInput,
  ProjectAgentDeleteGroupInput,
  ProjectAgentDeleteGroupResult,
  ProjectAgentForgetInput,
  ProjectAgentForgetResult,
  ProjectAgentGroupControlInput,
  ProjectAgentLibraryAddInput,
  ProjectAgentLibraryAddResult,
  ProjectAgentLibraryListInput,
  ProjectAgentLibraryListResult,
  ProjectAgentLinkProjectInput,
  ProjectAgentLinkRepositoryInput,
  ProjectAgentListThreadsInput,
  ProjectAgentListThreadsResult,
  ProjectAgentRememberInput,
  ProjectAgentRememberResult,
  ProjectAgentUnlinkProjectInput,
  ProjectAgentMoveThreadToHubInput,
  ProjectAgentMoveThreadToHubResult,
  ProjectAgentContextPacket,
  ProjectAgentCreateTaskInput,
  ProjectAgentExcludeThreadInput,
  ProjectAgentExportDocumentsInput,
  ProjectAgentExportDocumentsResult,
  ProjectAgentGetOverviewInput,
  ProjectAgentHubConfigView,
  ProjectAgentListHubsResult,
  ProjectAgentListSummariesInput,
  ProjectAgentListSummariesResult,
  ProjectAgentGoalControlInput,
  ProjectAgentListActivityInput,
  ProjectAgentListActivityResult,
  ProjectAgentListDocumentsInput,
  ProjectAgentListDocumentsResult,
  ProjectAgentListEvidenceInput,
  ProjectAgentListEvidenceResult,
  ProjectAgentListTasksInput,
  ProjectAgentListTasksResult,
  ProjectAgentListThreadIndexInput,
  ProjectAgentListThreadIndexResult,
  ProjectAgentOverview,
  ProjectAgentReadDocumentInput,
  ProjectAgentReadDocumentResult,
  ProjectAgentRefreshDigestInput,
  ProjectAgentReportResultInput,
  ProjectAgentListProposalsInput,
  ProjectAgentListProposalsResult,
  ProjectAgentResolveProposalInput,
  ProjectAgentResolveWorkerInput,
  ProjectAgentResolveWorkerResult,
  ProjectAgentStartGoalInput,
  ProjectAgentStreamEvent,
  ProjectAgentSubscribeInput,
  ProjectAgentUpdateGoalInput,
  ProjectAgentUpdateTaskInput,
  ProjectAgentWriteDocumentInput,
  ProjectDocumentRevision,
  ProjectGoal,
  ProjectId,
  ProjectManagedWorker,
  ProjectTask,
  ProjectThreadIndexEntry,
  ThreadId,
} from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect, Stream } from "effect";

import type { ProjectAgentServiceError } from "../Errors.ts";
import type {
  ReadCoordinatorInput,
  ReadCoordinatorResult,
  SendToCoordinatorInput,
  SendToCoordinatorResult,
} from "../hubCoordinatorMessaging.ts";
import type { ProjectAgentPrincipal } from "../principal.ts";

export type ProposeHubChangeInput = {
  readonly requestId: string;
  /** The thread the proposal is reported to; defaults to the principal's thread. */
  readonly callerThreadId?: ThreadId;
  readonly remoteCaller?: boolean;
} & (
  | {
      readonly kind: "create";
      readonly spec: HubSpec;
      /** Create even when a hub with the same name or a linked repository already exists. */
      readonly allowDuplicate?: boolean;
    }
  | { readonly kind: "update"; readonly projectId: ProjectId; readonly patch: HubConfigPatch }
  | { readonly kind: "move"; readonly move: HubMoveRequest }
);

/**
 * A bot calling through the external MCP server, with its binding's limits.
 * Required for bots: without it a bot's call would carry the owner's scope.
 */
export interface HubChangeBotOrigin {
  readonly kind: "bot";
  readonly label: string;
  readonly runtimeCeiling: "approval-required" | "full-access";
  readonly environmentCeiling: "worktree" | "local";
  /** Projects the binding grants; links and the pickup thread must be inside. */
  readonly allowedProjectIds: ReadonlyArray<ProjectId>;
}

/** A direct hub change by a coordinator, a bound bot or the owner (no proposal). */
export type ApplyHubChangeInput = {
  /** Replaying the same requestId from the same caller returns the same result. */
  readonly requestId: string;
  readonly origin?: HubChangeBotOrigin;
} & (
  | {
      readonly kind: "create";
      readonly spec: HubSpec;
      /** Create even when a hub with the same name or a linked repository already exists. */
      readonly allowDuplicate?: boolean;
    }
  | { readonly kind: "update"; readonly projectId: ProjectId; readonly patch: HubConfigPatch }
);

export interface ApplyHubChangeResult {
  readonly projectId: ProjectId;
  /** `HubConfigPatch` keys applied, or "create". */
  readonly appliedFields: ReadonlyArray<string>;
  /** Hub config revision after the change. */
  readonly revision: number;
  /** Where an agent's goal or instructions were saved instead of the owner's documents. */
  readonly agentSetDocuments?: ReadonlyArray<string>;
}

export interface ProposeHubChangeResult {
  /** `HubConfigPatch` keys (or "create") applied without approval. */
  readonly appliedFields: ReadonlyArray<string>;
  readonly proposal: HubProposal | null;
}

/** Server-side choices a caller makes for one configure call; never sent over the wire. */
export interface ProjectAgentConfigureOptions {
  /**
   * A coordinator model change waits for the coordinator's next turn instead of running a
   * check-in now (a mate's engine picked in its chat: each pick would otherwise spend a turn).
   */
  readonly rebindOnNextTurn?: boolean;
}

export interface ProjectAgentServiceShape {
  readonly notifyWorkItemChanged?: (input: {
    readonly projectId: ProjectId;
    readonly workItemId: string;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  /** A queued Hub task took a freed worker slot: records one coordinator inbox
   * event per work item (deduplicated by its id) and wakes the coordinator. */
  readonly notifyQueuedWorkStarted?: (input: {
    readonly projectId: ProjectId;
    readonly workItemId: string;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly getOverview: (
    input: ProjectAgentGetOverviewInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly getConfigView: (
    input: ProjectAgentGetOverviewInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentHubConfigView, ProjectAgentServiceError>;
  /** Coordinator only: id, name and status of every non-archived hub (D-HMCP-8). */
  readonly listHubs: (
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListHubsResult, ProjectAgentServiceError>;
  /**
   * Resolves typed repository folders to the Synara projects that own them
   * (Windows and POSIX spellings both match). Fails for a folder that is not
   * an existing ordinary project.
   */
  readonly resolveRepositoryPaths: (
    workspacePaths: ReadonlyArray<string>,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ReadonlyArray<ProjectId>, ProjectAgentServiceError>;
  readonly listSummaries: (
    input: ProjectAgentListSummariesInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListSummariesResult, ProjectAgentServiceError>;
  readonly configure: (
    input: ProjectAgentConfigureInput,
    principal: ProjectAgentPrincipal,
    options?: ProjectAgentConfigureOptions,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly linkProject: (
    input: ProjectAgentLinkProjectInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  /** Creates, configures and links a hub from a spec; replaying `requestId` returns the same hub. */
  readonly createHubFromSpec: (
    spec: HubSpec,
    options: { readonly requestId: string },
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  /**
   * An agent's hub change. `classifyHubChange` decides per field: direct fields
   * apply now as the user, the rest become one durable proposal only the owner
   * resolves. Replaying `requestId` from the same thread returns the same proposal.
   */
  readonly proposeHubChange: (
    input: ProposeHubChangeInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProposeHubChangeResult, ProjectAgentServiceError>;
  /**
   * Coordinator or owner: creates or edits a hub at once (owner decision
   * 2026-12-09), audited with the caller as author. Workers, members and
   * threads outside a hub are refused; moves and deletion are never direct.
   */
  readonly applyHubChange: (
    input: ApplyHubChangeInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ApplyHubChangeResult, ProjectAgentServiceError>;
  /** Owner only. Resolves a pending proposal once; accepting applies it as the user. */
  readonly resolveHubProposal: (
    input: ProjectAgentResolveProposalInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<HubProposal, ProjectAgentServiceError>;
  /** Owner only. Pending proposals matching every given filter, oldest first. */
  readonly listHubProposals: (
    input: ProjectAgentListProposalsInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListProposalsResult, ProjectAgentServiceError>;
  /**
   * Queues (or, on the caller's own hub, steers) a message to a hub's
   * coordinator as untrusted data framed with its sender. Workers stay inside
   * their own hub; remote senders (`sender.kind` "remote-agent" or "bot")
   * never steer. Capped and rate-limited per sender and per hub.
   */
  readonly sendToCoordinator: (
    input: SendToCoordinatorInput,
  ) => Effect.Effect<SendToCoordinatorResult, ProjectAgentServiceError>;
  /** Coordinator state, title, recent messages and pending work; another hub gets state only. */
  readonly readCoordinator: (
    input: ReadCoordinatorInput,
  ) => Effect.Effect<ReadCoordinatorResult, ProjectAgentServiceError>;
  /**
   * Hubs owned by Mates (BOTN-04). The common hub tools, internal and external, leave
   * them out; empty when the server runs without Mates.
   */
  readonly listMateHubIds: () => Effect.Effect<ReadonlySet<ProjectId>, ProjectAgentServiceError>;
  readonly unlinkProject: (
    input: ProjectAgentUnlinkProjectInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly moveThreadToHub: (
    input: ProjectAgentMoveThreadToHubInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentMoveThreadToHubResult, ProjectAgentServiceError>;
  readonly linkRepository: (
    input: ProjectAgentLinkRepositoryInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly remember: (
    input: ProjectAgentRememberInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentRememberResult, ProjectAgentServiceError>;
  readonly forget: (
    input: ProjectAgentForgetInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentForgetResult, ProjectAgentServiceError>;
  readonly libraryList: (
    input: ProjectAgentLibraryListInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentLibraryListResult, ProjectAgentServiceError>;
  readonly libraryAdd: (
    input: ProjectAgentLibraryAddInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentLibraryAddResult, ProjectAgentServiceError>;
  readonly listGroupThreads: (
    input: ProjectAgentListThreadsInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListThreadsResult, ProjectAgentServiceError>;
  readonly pauseGroup: (
    input: ProjectAgentGroupControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly resumeGroup: (
    input: ProjectAgentGroupControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly archiveGroup: (
    input: ProjectAgentGroupControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly unarchiveGroup: (
    input: ProjectAgentGroupControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly restartCoordinator: (
    input: ProjectAgentGroupControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly clearGroup: (
    input: ProjectAgentClearGroupInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly deleteGroup: (
    input: ProjectAgentDeleteGroupInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentDeleteGroupResult, ProjectAgentServiceError>;
  readonly assertGroupCoordinatorTurnAllowed: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly assertCallerMayCreateThreadInProject: (input: {
    readonly callerThreadId: ThreadId;
    readonly targetProjectId: ProjectId;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly startGoal: (
    input: ProjectAgentStartGoalInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectGoal, ProjectAgentServiceError>;
  readonly updateGoal: (
    input: ProjectAgentUpdateGoalInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectGoal, ProjectAgentServiceError>;
  readonly pauseGoal: (
    input: ProjectAgentGoalControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectGoal, ProjectAgentServiceError>;
  readonly resumeGoal: (
    input: ProjectAgentGoalControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectGoal, ProjectAgentServiceError>;
  readonly stopGoal: (
    input: ProjectAgentGoalControlInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectGoal, ProjectAgentServiceError>;
  readonly listTasks: (
    input: ProjectAgentListTasksInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListTasksResult, ProjectAgentServiceError>;
  readonly createTask: (
    input: ProjectAgentCreateTaskInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectTask, ProjectAgentServiceError>;
  readonly updateTask: (
    input: ProjectAgentUpdateTaskInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectTask, ProjectAgentServiceError>;
  readonly listActivity: (
    input: ProjectAgentListActivityInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListActivityResult, ProjectAgentServiceError>;
  readonly listDocuments: (
    input: ProjectAgentListDocumentsInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListDocumentsResult, ProjectAgentServiceError>;
  readonly readDocument: (
    input: ProjectAgentReadDocumentInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentReadDocumentResult, ProjectAgentServiceError>;
  readonly writeDocument: (
    input: ProjectAgentWriteDocumentInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectDocumentRevision, ProjectAgentServiceError>;
  readonly exportDocuments: (
    input: ProjectAgentExportDocumentsInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentExportDocumentsResult, ProjectAgentServiceError>;
  readonly refreshDigest: (
    input: ProjectAgentRefreshDigestInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly scheduleDigest: (projectId: ProjectId) => Effect.Effect<void, never>;
  readonly listEvidence: (
    input: ProjectAgentListEvidenceInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListEvidenceResult, ProjectAgentServiceError>;
  readonly listThreadIndex: (
    input: ProjectAgentListThreadIndexInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentListThreadIndexResult, ProjectAgentServiceError>;
  readonly excludeThread: (
    input: ProjectAgentExcludeThreadInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectThreadIndexEntry, ProjectAgentServiceError>;
  readonly backfillSummaries: (
    input: ProjectAgentBackfillInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentOverview, ProjectAgentServiceError>;
  readonly formatContextPacketForTurn: (
    threadId: ThreadId,
  ) => Effect.Effect<string, ProjectAgentServiceError>;
  readonly authorizeManagedGoalCreation: (input: {
    readonly callerThreadId: ThreadId;
    readonly requestedCount: number;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly recordManagedWorkerThreads: (input: {
    readonly callerThreadId: ThreadId;
    readonly requestId: string;
    /** Creation-batch key used by the all-workers-settled roll-up; the caller
     * passes its per-turn operation id so each creation call is one batch. */
    readonly batchId?: string;
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly titles: ReadonlyArray<string>;
    /** The task prompt each thread was created with — stored durably so the
     * stall-recovery ladder can re-dispatch it after a restart. */
    readonly prompts?: ReadonlyArray<string | null>;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly reconcilePendingWakes: (
    recordRecoveredRetry?: (threadId: ThreadId, startSequence: number) => void,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly inspectWorkerHealth: () => Effect.Effect<void, ProjectAgentServiceError>;
  readonly reportResult: (
    input: ProjectAgentReportResultInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectActivity, ProjectAgentServiceError>;
  readonly buildContextPacket: (
    projectId: ProjectId,
    threadId: ThreadId,
  ) => Effect.Effect<ProjectAgentContextPacket, ProjectAgentServiceError>;
  readonly ingestSettledThreadEvent: (input: {
    readonly threadId: ThreadId;
    readonly sourceEventId: string;
    readonly eventType: string;
    /** A final Git checkpoint can have no usable baseline. */
    readonly checkpointStatus?: string;
    readonly checkpointRef?: string;
    readonly providerTurnSucceeded?: true;
    readonly providerTurnFailedAt?: string;
    readonly providerTurnInterruptedAt?: string;
    readonly expectedWorkerCommandId?: string | null;
    /** Confirmed status from the event, even if the projection has already advanced. */
    readonly confirmedInterruption?: {
      readonly sequence: number;
      readonly updatedAt: string;
      readonly lastError: string | null;
    };
    /** Turn the event belongs to — used to classify coordinator check-in
     * turns for the group activity log. */
    readonly turnId?: string;
    readonly createdAt: string;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly processPendingWakes: (
    projectId: ProjectId,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  /**
   * Turn-ownership signal from the reactor: classifies the originating
   * command (coordinator / ladder / user), clears a latched needs-you on any
   * new turn, and re-arms monitoring on a terminally settled worker when the
   * new turn is coordinator- or ladder-originated or an explicit Retry.
   */
  readonly recordWorkerTurnRequest: (input: {
    readonly threadId: ThreadId;
    readonly commandId: string | null;
    readonly messageId?: string;
    readonly expectedWorkerCommandId?: string | null;
    readonly retryRecovery?: {
      readonly worker: Pick<ProjectManagedWorker, "updatedAt" | "settledAt" | "settleOutcome">;
      readonly preserveCompletion: boolean;
    };
    readonly dispatchOrigin: string | null;
    readonly turnId: string | null;
    /** Orchestration event type that carried the request
     * (`thread.turn-start-requested` starts the turn; `thread.turn-queued`
     * only enqueues it behind a running turn and must not take ownership). */
    readonly eventType?: string;
    readonly createdAt: string;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  /**
   * User decision on a "Waiting on you" worker: `stop` interrupts its turn
   * and settles it; `retry` clears the latch and re-dispatches the recorded
   * task prompt under the ladder's ownership.
   */
  readonly resolveWorkerAlert: (
    input: ProjectAgentResolveWorkerInput,
    principal: ProjectAgentPrincipal,
  ) => Effect.Effect<ProjectAgentResolveWorkerResult, ProjectAgentServiceError>;
  readonly resolvePrincipalForThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectAgentPrincipal, ProjectAgentServiceError>;
  readonly assertCallerMayDriveManagedThread: (input: {
    readonly callerThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
  }) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly onProjectDeleted: (
    projectId: ProjectId,
  ) => Effect.Effect<void, ProjectAgentServiceError>;
  readonly streamEvents: (
    input: ProjectAgentSubscribeInput,
  ) => Stream.Stream<ProjectAgentStreamEvent, ProjectAgentServiceError>;
  /** Work-item updates of every Hub, for in-process consumers such as SynMate. */
  readonly streamWorkItemEvents: () => Stream.Stream<
    Extract<ProjectAgentStreamEvent, { readonly type: "work-item-upserted" }>
  >;
}

export class ProjectAgentService extends ServiceMap.Service<
  ProjectAgentService,
  ProjectAgentServiceShape
>()("synara/projectAgent/Services/ProjectAgentService") {}
