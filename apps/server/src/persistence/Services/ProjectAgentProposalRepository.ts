/**
 * Durable storage for hub-change proposals (`project_agent_proposals`, D-HMCP-3).
 *
 * A replayed request (`callerThreadId` + `requestId`) returns the stored proposal,
 * and resolution is a compare-and-set on `state`, so a proposal resolves once.
 * The service owns ids, timestamps, policy, and applying the change.
 */
import type {
  HubProposal,
  HubProposalState,
  IsoDateTime,
  ProjectAgentProposalId,
  ProjectAgentRequestId,
  ProjectId,
  ThreadId,
} from "@synara/contracts";
import { ServiceMap } from "effect";
import type { Effect, Option } from "effect";

import type { ProjectAgentProposalRepositoryError } from "../Errors.ts";

export interface InsertOrGetProposalInput {
  readonly proposal: HubProposal;
  readonly requestId: ProjectAgentRequestId;
  readonly expiresAt: IsoDateTime;
}

export interface InsertOrGetProposalResult {
  /** The stored proposal; on a replay, the earlier one, not `input.proposal`. */
  readonly proposal: HubProposal;
  readonly created: boolean;
}

export interface ListPendingProposalsInput {
  readonly callerThreadId?: ThreadId;
  readonly targetProjectId?: ProjectId;
}

export interface MarkProposalResolvedInput {
  readonly proposalId: ProjectAgentProposalId;
  readonly from: HubProposalState;
  readonly to: HubProposalState;
  readonly resolvedAt: IsoDateTime;
  readonly failure?: string;
}

export interface ProjectAgentProposalRepositoryShape {
  readonly insertOrGet: (
    input: InsertOrGetProposalInput,
  ) => Effect.Effect<InsertOrGetProposalResult, ProjectAgentProposalRepositoryError>;
  readonly get: (
    proposalId: ProjectAgentProposalId,
  ) => Effect.Effect<Option.Option<HubProposal>, ProjectAgentProposalRepositoryError>;
  /** Pending proposals matching every given filter, oldest first. */
  readonly listPending: (
    input: ListPendingProposalsInput,
  ) => Effect.Effect<ReadonlyArray<HubProposal>, ProjectAgentProposalRepositoryError>;
  /** Moves `from` → `to` only while the row is still in `from`; true for the single winner. */
  readonly markResolved: (
    input: MarkProposalResolvedInput,
  ) => Effect.Effect<boolean, ProjectAgentProposalRepositoryError>;
  /** Marks pending proposals with `expires_at <= now` expired and returns them. */
  readonly expireStale: (
    now: IsoDateTime,
  ) => Effect.Effect<ReadonlyArray<HubProposal>, ProjectAgentProposalRepositoryError>;
}

export class ProjectAgentProposalRepository extends ServiceMap.Service<
  ProjectAgentProposalRepository,
  ProjectAgentProposalRepositoryShape
>()("synara/persistence/Services/ProjectAgentProposalRepository") {}
