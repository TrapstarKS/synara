import { HubProposal } from "@synara/contracts";
import { Effect, Layer, Option, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { toPersistenceSqlOrDecodeError } from "../Errors.ts";
import {
  ProjectAgentProposalRepository,
  type ProjectAgentProposalRepositoryShape,
} from "../Services/ProjectAgentProposalRepository.ts";

const ProposalRow = Schema.Struct({
  proposalId: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  callerThreadId: Schema.String,
  targetProjectId: Schema.NullOr(Schema.String),
  payload: Schema.fromJsonString(Schema.Unknown),
  baseRevision: Schema.NullOr(Schema.Number),
  failure: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  resolvedAt: Schema.NullOr(Schema.String),
});

const decodeRow = Schema.decodeUnknownEffect(ProposalRow);
const decodeProposal = Schema.decodeUnknownEffect(HubProposal);
const encodeProposal = Schema.encodeEffect(HubProposal);

/** SQL NULL columns are absent optional fields in the contract. */
const toProposal = (raw: unknown) =>
  decodeRow(raw).pipe(
    Effect.flatMap((row) =>
      decodeProposal(Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null))),
    ),
  );

const makeProjectAgentProposalRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = sql.literal(`
    proposal_id AS "proposalId",
    kind,
    state,
    caller_thread_id AS "callerThreadId",
    target_project_id AS "targetProjectId",
    payload_json AS "payload",
    base_revision AS "baseRevision",
    failure,
    created_at AS "createdAt",
    resolved_at AS "resolvedAt"`);

  const withErrors =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            `ProjectAgentProposalRepository.${operation}:query`,
            `ProjectAgentProposalRepository.${operation}:decodeRow`,
          ),
        ),
      );

  const getByRequestKey = (requestKey: string) =>
    sql`SELECT ${columns} FROM project_agent_proposals WHERE request_key = ${requestKey}`.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, toProposal)),
    );

  const insertOrGet: ProjectAgentProposalRepositoryShape["insertOrGet"] = ({
    proposal,
    requestId,
    expiresAt,
  }) =>
    Effect.gen(function* () {
      const requestKey = `${proposal.callerThreadId}:${requestId}`;
      const encoded = yield* encodeProposal(proposal);
      const inserted = yield* sql`
        INSERT INTO project_agent_proposals (
          proposal_id, request_key, kind, state, caller_thread_id, target_project_id,
          payload_json, base_revision, failure, created_at, resolved_at, expires_at
        ) VALUES (
          ${encoded.proposalId}, ${requestKey}, ${encoded.kind}, ${encoded.state},
          ${encoded.callerThreadId}, ${encoded.targetProjectId ?? null},
          ${JSON.stringify(encoded.payload)}, ${encoded.baseRevision ?? null},
          ${encoded.failure ?? null}, ${encoded.createdAt}, ${encoded.resolvedAt ?? null},
          ${expiresAt}
        )
        ON CONFLICT (request_key) DO NOTHING
        RETURNING proposal_id
      `;
      const [stored] = yield* getByRequestKey(requestKey);
      if (stored === undefined) {
        return yield* Effect.die(new Error(`proposal ${requestKey} missing after insert`));
      }
      return { proposal: stored, created: inserted.length > 0 };
    }).pipe(withErrors("insertOrGet"));

  const get: ProjectAgentProposalRepositoryShape["get"] = (proposalId) =>
    sql`SELECT ${columns} FROM project_agent_proposals WHERE proposal_id = ${proposalId}`.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, toProposal)),
      Effect.map((proposals) => Option.fromNullishOr(proposals[0])),
      withErrors("get"),
    );

  const listPending: ProjectAgentProposalRepositoryShape["listPending"] = ({
    callerThreadId,
    targetProjectId,
  }) =>
    sql`
      SELECT ${columns} FROM project_agent_proposals
      WHERE state = 'pending'
        AND (${callerThreadId ?? null} IS NULL OR caller_thread_id = ${callerThreadId ?? null})
        AND (${targetProjectId ?? null} IS NULL OR target_project_id = ${targetProjectId ?? null})
      ORDER BY created_at ASC, proposal_id ASC
    `.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, toProposal)),
      withErrors("listPending"),
    );

  const markResolved: ProjectAgentProposalRepositoryShape["markResolved"] = ({
    proposalId,
    from,
    to,
    resolvedAt,
    failure,
  }) =>
    sql`
      UPDATE project_agent_proposals
      SET state = ${to}, resolved_at = ${resolvedAt}, failure = ${failure ?? null}
      WHERE proposal_id = ${proposalId} AND state = ${from}
      RETURNING proposal_id
    `.pipe(
      Effect.map((rows) => rows.length === 1),
      withErrors("markResolved"),
    );

  const expireStale: ProjectAgentProposalRepositoryShape["expireStale"] = (now) =>
    sql`
      UPDATE project_agent_proposals
      SET state = 'expired', resolved_at = ${now}
      WHERE state = 'pending' AND expires_at <= ${now}
      RETURNING ${columns}
    `.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, toProposal)),
      withErrors("expireStale"),
    );

  return {
    insertOrGet,
    get,
    listPending,
    markResolved,
    expireStale,
  } satisfies ProjectAgentProposalRepositoryShape;
});

export const ProjectAgentProposalRepositoryLive = Layer.effect(
  ProjectAgentProposalRepository,
  makeProjectAgentProposalRepository,
);
