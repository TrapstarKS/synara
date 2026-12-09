import {
  DecisionCallerKind,
  DecisionConfidence,
  DecisionErrorCode,
  DecisionOnTimeout,
  DecisionResolvedBy,
  DecisionResolver,
  DecisionSpec,
  DecisionStatus,
  DecisionType,
  DecisionValue,
} from "@synara/contracts";
import { Effect, Layer, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  DecisionRepository,
  DecisionRepositoryError,
  type DecisionRepositoryShape,
  type DecisionRequestRecord,
  type DecisionResolverRecord,
} from "../Services/DecisionRepository.ts";

interface ResolverRow {
  readonly resolverId: string;
  readonly name: string;
  readonly kind: string;
  readonly configJson: string;
  readonly grantJson: string;
  readonly enabled: number;
  readonly monthlyCapUsdMicros: number | null;
  readonly secretHint: string | null;
  readonly state: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RequestRow {
  readonly decisionId: string;
  readonly projectId: string;
  readonly callerKind: string;
  readonly callerThreadId: string | null;
  readonly callerAgentId: string | null;
  readonly resolverId: string;
  readonly type: string;
  readonly question: string;
  readonly specJson: string;
  readonly contextDigest: string;
  readonly status: string;
  readonly valueJson: string | null;
  readonly probabilitiesJson: string | null;
  readonly confidence: number | null;
  readonly resolvedByJson: string | null;
  readonly costNanoUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly idempotencyKey: string | null;
  readonly deadlineAt: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly errorCode: string | null;
  readonly onTimeout: string | null;
  readonly recommendationJson: string | null;
  readonly deliveredAt: string | null;
}

// Typed parts of a request row; decoding rejects a corrupt or foreign value.
const RequestColumns = Schema.Struct({
  callerKind: DecisionCallerKind,
  type: DecisionType,
  spec: DecisionSpec,
  status: DecisionStatus,
  value: Schema.NullOr(DecisionValue),
  probabilities: Schema.NullOr(Schema.Record(Schema.String, DecisionConfidence)),
  confidence: Schema.NullOr(DecisionConfidence),
  resolvedBy: Schema.NullOr(DecisionResolvedBy),
  errorCode: Schema.NullOr(DecisionErrorCode),
  onTimeout: Schema.NullOr(DecisionOnTimeout),
  recommendation: Schema.NullOr(DecisionValue),
});

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_SWEEP_SIZE = 100;
// D-148 retention deletes in bounded batches so one sweep never holds the writer long.
const PRUNE_BATCH_SIZE = 500;
const MAX_PAGE_SIZE = 200;
const USD_MICROS = 1_000_000;

const repositoryError = (operation: string) => (cause: unknown) =>
  new DecisionRepositoryError({
    message: `Decision repository failed during ${operation}.`,
    cause,
  });

const parseJson = (column: string, text: string | null) =>
  text === null
    ? Effect.succeed(null)
    : Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: (cause) =>
          new DecisionRepositoryError({ message: `Corrupt JSON in ${column}.`, cause }),
      });

const corrupt = (what: string) => (cause: unknown) =>
  new DecisionRepositoryError({ message: `Stored ${what} does not match its schema.`, cause });

const decodeResolver = Schema.decodeUnknownEffect(DecisionResolver);
const decodeRequestColumns = Schema.decodeUnknownEffect(RequestColumns);

const toResolverRecord = (row: ResolverRow) =>
  Effect.gen(function* () {
    const resolver = yield* decodeResolver({
      resolverId: row.resolverId,
      name: row.name,
      kind: row.kind,
      config: yield* parseJson("config_json", row.configJson),
      grant: yield* parseJson("grant_json", row.grantJson),
      enabled: row.enabled !== 0,
      ...(row.monthlyCapUsdMicros === null
        ? {}
        : { monthlyCapUsd: row.monthlyCapUsdMicros / USD_MICROS }),
      ...(row.secretHint === null ? {} : { secretHint: row.secretHint }),
      state: row.state,
    }).pipe(Effect.mapError(corrupt(`resolver ${row.resolverId}`)));
    return {
      ...resolver,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    } satisfies DecisionResolverRecord;
  });

const toRequestRecord = (row: RequestRow) =>
  Effect.gen(function* () {
    const columns = yield* decodeRequestColumns({
      callerKind: row.callerKind,
      type: row.type,
      spec: yield* parseJson("spec_json", row.specJson),
      status: row.status,
      value: yield* parseJson("value_json", row.valueJson),
      probabilities: yield* parseJson("probabilities_json", row.probabilitiesJson),
      confidence: row.confidence,
      resolvedBy: yield* parseJson("resolved_by_json", row.resolvedByJson),
      errorCode: row.errorCode,
      onTimeout: row.onTimeout,
      recommendation: yield* parseJson("recommendation_json", row.recommendationJson),
    }).pipe(Effect.mapError(corrupt(`decision request ${row.decisionId}`)));
    return {
      decisionId: row.decisionId,
      projectId: row.projectId,
      callerThreadId: row.callerThreadId,
      callerAgentId: row.callerAgentId,
      resolverId: row.resolverId,
      question: row.question,
      contextDigest: row.contextDigest,
      costNanoUsd: row.costNanoUsd,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      idempotencyKey: row.idempotencyKey,
      deadlineAt: row.deadlineAt,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
      deliveredAt: row.deliveredAt,
      ...columns,
    } satisfies DecisionRequestRecord;
  });

const jsonOrNull = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

export const makeDecisionRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const resolverColumns = sql`
    r.resolver_id AS "resolverId", r.name, r.kind, r.config_json AS "configJson",
    r.grant_json AS "grantJson", r.enabled, r.monthly_cap_usd_micros AS "monthlyCapUsdMicros",
    r.secret_hint AS "secretHint", r.state, r.created_at AS "createdAt",
    r.updated_at AS "updatedAt"
  `;

  const requestColumns = sql`
    decision_id AS "decisionId", project_id AS "projectId", caller_kind AS "callerKind",
    caller_thread_id AS "callerThreadId", caller_agent_id AS "callerAgentId",
    resolver_id AS "resolverId", type, question, spec_json AS "specJson",
    context_digest AS "contextDigest", status, value_json AS "valueJson",
    probabilities_json AS "probabilitiesJson", confidence,
    resolved_by_json AS "resolvedByJson", cost_nano_usd AS "costNanoUsd",
    input_tokens AS "inputTokens", output_tokens AS "outputTokens",
    idempotency_key AS "idempotencyKey", deadline_at AS "deadlineAt",
    created_at AS "createdAt", resolved_at AS "resolvedAt", error_code AS "errorCode",
    on_timeout AS "onTimeout", recommendation_json AS "recommendationJson",
    delivered_at AS "deliveredAt"
  `;

  const list: DecisionRepositoryShape["list"] = () =>
    sql<ResolverRow>`
      SELECT ${resolverColumns}
      FROM decision_resolvers r
      WHERE r.deleted_at IS NULL
      ORDER BY r.created_at ASC, r.resolver_id ASC
    `.pipe(
      Effect.mapError(repositoryError("list")),
      Effect.flatMap((rows) => Effect.forEach(rows, toResolverRecord)),
    );

  const listForProject: DecisionRepositoryShape["listForProject"] = (projectId) =>
    sql<ResolverRow>`
      SELECT ${resolverColumns}
      FROM decision_resolvers r
      JOIN decision_resolver_projects p ON p.resolver_id = r.resolver_id
      WHERE p.project_id = ${projectId} AND r.deleted_at IS NULL
      ORDER BY r.created_at ASC, r.resolver_id ASC
    `.pipe(
      Effect.mapError(repositoryError("listForProject")),
      Effect.flatMap((rows) => Effect.forEach(rows, toResolverRecord)),
    );

  const get: DecisionRepositoryShape["get"] = (resolverId) =>
    sql<ResolverRow>`
      SELECT ${resolverColumns}
      FROM decision_resolvers r
      WHERE r.resolver_id = ${resolverId} AND r.deleted_at IS NULL
    `.pipe(
      Effect.mapError(repositoryError("get")),
      Effect.flatMap(([row]) => (row ? toResolverRecord(row) : Effect.succeed(null))),
    );

  const upsert: DecisionRepositoryShape["upsert"] = (input, now) =>
    Effect.gen(function* () {
      const resolver = yield* decodeResolver(input).pipe(
        Effect.mapError(corrupt(`resolver ${input.resolverId} input`)),
      );
      const capMicros =
        resolver.monthlyCapUsd === undefined
          ? null
          : Math.round(resolver.monthlyCapUsd * USD_MICROS);
      yield* Effect.gen(function* () {
        yield* sql`
          INSERT INTO decision_resolvers (
            resolver_id, name, kind, config_json, grant_json, enabled,
            monthly_cap_usd_micros, secret_hint, state, created_at, updated_at, deleted_at
          ) VALUES (
            ${resolver.resolverId}, ${resolver.name}, ${resolver.kind},
            ${JSON.stringify(resolver.config)}, ${JSON.stringify(resolver.grant)},
            ${resolver.enabled ? 1 : 0}, ${capMicros}, ${resolver.secretHint ?? null},
            ${resolver.state}, ${now}, ${now}, NULL
          )
          ON CONFLICT (resolver_id) DO UPDATE SET
            name = excluded.name,
            kind = excluded.kind,
            config_json = excluded.config_json,
            grant_json = excluded.grant_json,
            enabled = excluded.enabled,
            monthly_cap_usd_micros = excluded.monthly_cap_usd_micros,
            secret_hint = excluded.secret_hint,
            state = excluded.state,
            updated_at = excluded.updated_at,
            deleted_at = NULL
        `;
        yield* sql`
          DELETE FROM decision_resolver_projects WHERE resolver_id = ${resolver.resolverId}
        `;
        yield* Effect.forEach(
          resolver.grant.projectIds,
          (projectId) => sql`
            INSERT INTO decision_resolver_projects (resolver_id, project_id)
            VALUES (${resolver.resolverId}, ${projectId})
          `,
          { discard: true },
        );
      }).pipe(sql.withTransaction, Effect.mapError(repositoryError("upsert")));
    });

  const softDelete: DecisionRepositoryShape["softDelete"] = (resolverId, now) =>
    sql<{ readonly resolverId: string }>`
      UPDATE decision_resolvers
      SET deleted_at = ${now}, updated_at = ${now}, enabled = 0
      WHERE resolver_id = ${resolverId} AND deleted_at IS NULL
      RETURNING resolver_id AS "resolverId"
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(repositoryError("softDelete")),
    );

  const getRequest: DecisionRepositoryShape["getRequest"] = (decisionId) =>
    sql<RequestRow>`
      SELECT ${requestColumns} FROM decision_requests WHERE decision_id = ${decisionId}
    `.pipe(
      Effect.mapError(repositoryError("getRequest")),
      Effect.flatMap(([row]) => (row ? toRequestRecord(row) : Effect.succeed(null))),
    );

  const findByIdempotency: DecisionRepositoryShape["findByIdempotency"] = (
    projectId,
    idempotencyKey,
  ) =>
    sql<RequestRow>`
      SELECT ${requestColumns} FROM decision_requests
      WHERE project_id = ${projectId} AND idempotency_key = ${idempotencyKey}
    `.pipe(
      Effect.mapError(repositoryError("findByIdempotency")),
      Effect.flatMap(([row]) => (row ? toRequestRecord(row) : Effect.succeed(null))),
    );

  const insertRequest: DecisionRepositoryShape["insertRequest"] = (input) =>
    Effect.gen(function* () {
      const inserted = yield* sql<{ readonly decisionId: string }>`
        INSERT INTO decision_requests (
          decision_id, project_id, caller_thread_id, caller_kind, caller_agent_id,
          resolver_id, type, question, spec_json, context_digest, status,
          idempotency_key, deadline_at, created_at, on_timeout, recommendation_json
        ) VALUES (
          ${input.decisionId}, ${input.projectId}, ${input.callerThreadId}, ${input.callerKind},
          ${input.callerAgentId}, ${input.resolverId}, ${input.type}, ${input.question},
          ${JSON.stringify(input.spec)}, ${input.contextDigest}, ${input.status},
          ${input.idempotencyKey}, ${input.deadlineAt}, ${input.createdAt},
          ${input.onTimeout ?? null}, ${jsonOrNull(input.recommendation)}
        )
        ON CONFLICT (project_id, idempotency_key) DO NOTHING
        RETURNING decision_id AS "decisionId"
      `.pipe(Effect.mapError(repositoryError("insertRequest")));
      if (inserted.length > 0) return { kind: "inserted" } as const;
      // Only an idempotency conflict is swallowed; a NULL key never conflicts.
      const existing = yield* findByIdempotency(input.projectId, input.idempotencyKey ?? "");
      if (existing === null) {
        return yield* new DecisionRepositoryError({
          message: `Decision request ${input.decisionId} was not inserted.`,
        });
      }
      return { kind: "duplicate", existing } as const;
    });

  const resolveRequest: DecisionRepositoryShape["resolveRequest"] = (input) =>
    sql<{ readonly decisionId: string }>`
      UPDATE decision_requests SET
        status = ${input.status},
        value_json = ${jsonOrNull(input.value)},
        probabilities_json = ${jsonOrNull(input.probabilities)},
        confidence = ${input.confidence ?? null},
        resolved_by_json = ${jsonOrNull(input.resolvedBy)},
        cost_nano_usd = cost_nano_usd + ${input.costNanoUsd},
        input_tokens = input_tokens + ${input.inputTokens},
        output_tokens = output_tokens + ${input.outputTokens},
        resolved_at = ${input.resolvedAt},
        error_code = ${input.errorCode ?? null},
        delivered_at = ${input.deliveredAt ?? null}
      WHERE decision_id = ${input.decisionId} AND status IN ('pending', 'provisional')
      RETURNING decision_id AS "decisionId"
    `.pipe(
      Effect.map((rows) =>
        rows.length > 0 ? ({ kind: "resolved" } as const) : ({ kind: "already_resolved" } as const),
      ),
      Effect.mapError(repositoryError("resolveRequest")),
    );

  const updatePending: DecisionRepositoryShape["updatePending"] = (input) =>
    sql<{ readonly decisionId: string }>`
      UPDATE decision_requests SET
        resolver_id = ${input.resolverId},
        deadline_at = ${input.deadlineAt},
        cost_nano_usd = cost_nano_usd + ${input.costNanoUsd},
        input_tokens = input_tokens + ${input.inputTokens},
        output_tokens = output_tokens + ${input.outputTokens}
      WHERE decision_id = ${input.decisionId} AND status = 'pending'
      RETURNING decision_id AS "decisionId"
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(repositoryError("updatePending")),
    );

  const listOverduePending: DecisionRepositoryShape["listOverduePending"] = (
    now,
    limit = DEFAULT_SWEEP_SIZE,
  ) =>
    sql<RequestRow>`
      SELECT ${requestColumns} FROM decision_requests
      WHERE status = 'pending' AND delivered_at IS NULL AND deadline_at <= ${now}
      ORDER BY deadline_at ASC, decision_id ASC
      LIMIT ${limit}
    `.pipe(
      Effect.mapError(repositoryError("listOverduePending")),
      Effect.flatMap((rows) => Effect.forEach(rows, toRequestRecord)),
    );

  const listOwedDeliveries: DecisionRepositoryShape["listOwedDeliveries"] = (
    limit = DEFAULT_SWEEP_SIZE,
  ) =>
    sql<RequestRow>`
      SELECT ${requestColumns} FROM decision_requests
      WHERE status <> 'pending' AND delivered_at IS NULL
      ORDER BY resolved_at ASC, decision_id ASC
      LIMIT ${limit}
    `.pipe(
      Effect.mapError(repositoryError("listOwedDeliveries")),
      Effect.flatMap((rows) => Effect.forEach(rows, toRequestRecord)),
    );

  const markDelivered: DecisionRepositoryShape["markDelivered"] = (decisionId, at) =>
    sql<{ readonly decisionId: string }>`
      UPDATE decision_requests SET delivered_at = ${at}
      WHERE decision_id = ${decisionId} AND status <> 'pending' AND delivered_at IS NULL
      RETURNING decision_id AS "decisionId"
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(repositoryError("markDelivered")),
    );

  const pruneSettledBefore: DecisionRepositoryShape["pruneSettledBefore"] = (
    cutoff,
    limit = PRUNE_BATCH_SIZE,
  ) =>
    sql<{ readonly decisionId: string }>`
      DELETE FROM decision_requests
      WHERE decision_id IN (
        SELECT decision_id FROM decision_requests
        WHERE created_at < ${cutoff} AND status <> 'pending' AND delivered_at IS NOT NULL
        LIMIT ${limit}
      )
      RETURNING decision_id AS "decisionId"
    `.pipe(
      Effect.map((rows) => rows.length),
      Effect.mapError(repositoryError("pruneSettledBefore")),
    );

  const monthCost: DecisionRepositoryShape["monthCost"] = (resolverId, monthStart) =>
    sql<{ readonly total: number }>`
      SELECT COALESCE(SUM(cost_nano_usd), 0) AS total
      FROM decision_requests
      WHERE resolver_id = ${resolverId} AND created_at >= ${monthStart}
    `.pipe(
      Effect.map(([row]) => row?.total ?? 0),
      Effect.mapError(repositoryError("monthCost")),
    );

  const monthUsage: DecisionRepositoryShape["monthUsage"] = (monthStart) =>
    sql<{ readonly resolverId: string; readonly costNanoUsd: number; readonly count: number }>`
      SELECT resolver_id AS "resolverId", COALESCE(SUM(cost_nano_usd), 0) AS "costNanoUsd",
        COUNT(*) AS "count"
      FROM decision_requests
      WHERE created_at >= ${monthStart}
      GROUP BY resolver_id
    `.pipe(Effect.mapError(repositoryError("monthUsage")));

  const countRequests: DecisionRepositoryShape["countRequests"] = (input) =>
    sql<{ readonly total: number }>`
      SELECT COUNT(*) AS total
      FROM decision_requests
      WHERE project_id = ${input.projectId} AND created_at >= ${input.since}
        AND (${input.callerThreadId ?? null} IS NULL OR caller_thread_id = ${input.callerThreadId ?? null})
    `.pipe(
      Effect.map(([row]) => row?.total ?? 0),
      Effect.mapError(repositoryError("countRequests")),
    );

  const listRequests: DecisionRepositoryShape["listRequests"] = (
    projectId,
    cursor,
    limit = DEFAULT_PAGE_SIZE,
  ) =>
    Effect.gen(function* () {
      const pageSize = Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE_SIZE);
      const rows = yield* (
        cursor === null
          ? sql<RequestRow>`
              SELECT ${requestColumns} FROM decision_requests
              WHERE project_id = ${projectId}
              ORDER BY created_at DESC, decision_id DESC
              LIMIT ${pageSize + 1}
            `
          : sql<RequestRow>`
              SELECT ${requestColumns} FROM decision_requests
              WHERE project_id = ${projectId}
                AND (created_at < ${cursor.createdAt}
                  OR (created_at = ${cursor.createdAt} AND decision_id < ${cursor.decisionId}))
              ORDER BY created_at DESC, decision_id DESC
              LIMIT ${pageSize + 1}
            `
      ).pipe(Effect.mapError(repositoryError("listRequests")));
      const items = yield* Effect.forEach(rows.slice(0, pageSize), toRequestRecord);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > pageSize && last
            ? { createdAt: last.createdAt, decisionId: last.decisionId }
            : null,
      };
    });

  return {
    list,
    listForProject,
    get,
    upsert,
    softDelete,
    insertRequest,
    resolveRequest,
    updatePending,
    listOverduePending,
    listOwedDeliveries,
    markDelivered,
    pruneSettledBefore,
    getRequest,
    findByIdempotency,
    monthCost,
    monthUsage,
    countRequests,
    listRequests,
  } satisfies DecisionRepositoryShape;
});

export const DecisionRepositoryLive = Layer.effect(DecisionRepository, makeDecisionRepository);
