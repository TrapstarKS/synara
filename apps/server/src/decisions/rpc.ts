// FILE: decisions/rpc.ts
// Purpose: The owner's decision RPC handlers (DEC-17), as one owner-guarded unit.
// Layer: server RPC handlers
//
// Every handler here runs behind `requireOwnerRole` (a paired client-role
// session is refused; a remote owner follows the current session auth), and
// the guard runs before the handler effect is built. Writes share one
// process-wide limit of 10 per minute. No result or error carries a stored
// secret: secrets only go in, and the generated custom-http HMAC secret comes
// back once, from the `saveResolver` call that created it. Errors never attach
// their cause, since a failed secret-store call could quote what it was given.

import {
  type DecisionAuditRecord,
  DecisionAuditRecord as DecisionAuditRecordSchema,
  type DecisionRequestCursor,
  type DecisionResolverMonthUsage,
  type DecisionResolverId,
  type DecisionRpcErrorCode,
  type DecisionValue,
  type DecisionsListRequestsInput,
  type DecisionsResolveInput,
  type DecisionsResolverIdInput,
  type DecisionsSaveResolverInput,
  WS_METHODS,
  WsRpcError,
} from "@synara/contracts";
import { normalizeAnswer } from "@synara/shared/decisions/normalize";
import { Effect, Schema } from "effect";

import { requireOwnerRole } from "../wsOwnerOnly.ts";
import type {
  DecisionRepositoryShape,
  DecisionRequestRecord,
  DecisionResolverRecord,
} from "./Services/DecisionRepository.ts";
import type { DecisionDeliveryShape } from "./Services/DecisionDelivery.ts";
import { DecisionServiceError, type DecisionServiceShape } from "./Services/DecisionService.ts";

export const DECISION_RPC_WRITE_LIMIT = 10;
export const DECISION_RPC_WRITE_WINDOW_MS = 60_000;

export interface DecisionRpcHandlerDeps {
  readonly service: DecisionServiceShape;
  readonly repository: DecisionRepositoryShape;
  /** Sends the owner's answer to the asking thread (DEC-15); the sweep retries a failure. */
  readonly delivery?: Pick<DecisionDeliveryShape, "deliver"> | undefined;
  readonly now?: () => number;
}

const rpcError = (code: DecisionRpcErrorCode, message: string, retryAfterMs?: number) =>
  new WsRpcError({
    message,
    code,
    retryable: code === "rate_limited",
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });

/**
 * Keeps the service's own message and code (they never name a secret); any
 * other failure (repository, secret store) becomes the fallback message.
 */
const toDecisionRpcError = (cause: unknown, fallbackMessage: string): WsRpcError => {
  if (cause instanceof WsRpcError) return cause;
  if (cause instanceof DecisionServiceError) return rpcError(cause.code, cause.message);
  return new WsRpcError({ message: fallbackMessage });
};

/** Sliding window over the last `limit` write timestamps, shared by every connection. */
export const makeWriteLimiter = (
  now: () => number,
  limit = DECISION_RPC_WRITE_LIMIT,
  windowMs = DECISION_RPC_WRITE_WINDOW_MS,
) => {
  const writes: number[] = [];
  return Effect.suspend(() => {
    const at = now();
    while (writes.length > 0 && (writes[0] ?? 0) <= at - windowMs) writes.shift();
    if (writes.length >= limit) {
      const retryAfterMs = Math.max((writes[0] ?? at) + windowMs - at, 1);
      return Effect.fail(
        rpcError("rate_limited", "Too many decision changes; try again shortly.", retryAfterMs),
      );
    }
    writes.push(at);
    return Effect.void;
  });
};

/** The `normalizeAnswer` input shape of a typed value (see `valueJsonSchemaOf`). */
const rawAnswerOf = (value: DecisionValue): unknown => {
  switch (value.type) {
    case "single_choice":
      return value.optionId ?? { other: value.other };
    case "multi_choice":
      return value.optionIds;
    case "boolean":
    case "percent":
    case "number":
    case "structured":
      return value.value;
    case "scale":
      return value.level;
    case "weighted_split":
      return value.weights;
    case "ranking":
      return value.order;
  }
};

/** Start of the UTC month containing `at`, as the ISO timestamp the audit rows use. */
export const monthStartOf = (at: number): string => {
  const date = new Date(at);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
};

const decodeAuditRecord = Schema.decodeUnknownEffect(DecisionAuditRecordSchema);

/** Drops the nulls the repository uses for absent columns. Never carries the context. */
const toAuditRecord = (record: DecisionRequestRecord) =>
  decodeAuditRecord({
    decisionId: record.decisionId,
    projectId: record.projectId,
    callerKind: record.callerKind,
    ...(record.callerThreadId === null ? {} : { callerThreadId: record.callerThreadId }),
    resolverId: record.resolverId,
    type: record.type,
    question: record.question,
    contextDigest: record.contextDigest,
    status: record.status,
    ...(record.value === null ? {} : { value: record.value }),
    ...(record.probabilities === null ? {} : { probabilities: record.probabilities }),
    ...(record.confidence === null ? {} : { confidence: record.confidence }),
    ...(record.resolvedBy === null ? {} : { resolvedBy: record.resolvedBy }),
    costNanoUsd: record.costNanoUsd,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    ...(record.idempotencyKey === null ? {} : { idempotencyKey: record.idempotencyKey }),
    deadlineAt: record.deadlineAt,
    createdAt: record.createdAt,
    ...(record.resolvedAt === null ? {} : { resolvedAt: record.resolvedAt }),
    ...(record.errorCode === null ? {} : { errorCode: record.errorCode }),
  }).pipe(
    Effect.mapError(() => new WsRpcError({ message: "A stored decision could not be read." })),
  );

export function makeDecisionRpcHandlers({
  service,
  repository,
  delivery,
  now = Date.now,
}: DecisionRpcHandlerDeps) {
  const limitWrite = makeWriteLimiter(now);

  const ownerRead = <A, E>(make: () => Effect.Effect<A, E>, fallbackMessage: string) =>
    requireOwnerRole.pipe(
      Effect.flatMap(() =>
        make().pipe(Effect.mapError((cause) => toDecisionRpcError(cause, fallbackMessage))),
      ),
    );
  const ownerWrite = <A, E>(make: () => Effect.Effect<A, E>, fallbackMessage: string) =>
    ownerRead(() => limitWrite.pipe(Effect.flatMap(make)), fallbackMessage);

  const getResolver = (resolverId: string) =>
    repository
      .get(resolverId)
      .pipe(
        Effect.flatMap((found) =>
          found
            ? Effect.succeed(found)
            : Effect.fail(rpcError("not_found", `Resolver ${resolverId} not found.`)),
        ),
      );

  const saveResolver = (input: DecisionsSaveResolverInput) =>
    Effect.gen(function* () {
      const { resolverId, name, config, grant, enabled, monthlyCapUsd, secret } = input;
      if (resolverId === undefined) {
        if (name === undefined || config === undefined || grant === undefined) {
          return yield* rpcError(
            "invalid_input",
            "A new resolver needs a name, a configuration and a project grant.",
          );
        }
        const created = yield* service.register(
          {
            name,
            config,
            grant: {
              projectIds: grant.projectIds,
              ...(grant.roles === undefined ? {} : { roles: grant.roles }),
              ...(grant.bots === undefined ? {} : { bots: grant.bots }),
            },
            ...(enabled === undefined ? {} : { enabled }),
            ...(monthlyCapUsd === undefined || monthlyCapUsd === null ? {} : { monthlyCapUsd }),
          },
          secret,
        );
        return created.generatedSecret === undefined
          ? { resolver: created.resolver }
          : { resolver: created.resolver, generatedSecret: created.generatedSecret };
      }
      const current: DecisionResolverRecord = yield* getResolver(resolverId);
      const resolver = yield* service.update(
        resolverId,
        {
          ...(name === undefined ? {} : { name }),
          ...(config === undefined ? {} : { config }),
          ...(grant === undefined
            ? {}
            : {
                grant: {
                  projectIds: grant.projectIds,
                  roles: grant.roles ?? current.grant.roles,
                  bots: grant.bots ?? current.grant.bots,
                },
              }),
          ...(enabled === undefined ? {} : { enabled }),
          ...(monthlyCapUsd === undefined ? {} : { monthlyCapUsd }),
        },
        secret,
      );
      return { resolver };
    });

  const resolve = ({ decisionId, value }: DecisionsResolveInput) =>
    Effect.gen(function* () {
      const request = yield* repository.getRequest(decisionId);
      if (request === null) {
        return yield* rpcError("not_found", `Decision ${decisionId} not found.`);
      }
      if (request.status !== "pending" && request.status !== "provisional") {
        return yield* rpcError("already_resolved", "This decision is already settled.");
      }
      const at = now();
      if (request.status === "pending" && Date.parse(request.deadlineAt) <= at) {
        return yield* rpcError("expired", "This decision is past its deadline.");
      }
      const normalized =
        value.type === request.spec.type
          ? normalizeAnswer(request.spec, rawAnswerOf(value))
          : ({ ok: false } as const);
      if (!normalized.ok) {
        return yield* rpcError("invalid_answer", "The answer does not fit this decision.");
      }
      const outcome = yield* repository.resolveRequest({
        decisionId,
        status: "resolved",
        value: normalized.value,
        resolvedBy: { kind: "human", resolverId: request.resolverId as DecisionResolverId },
        costNanoUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        resolvedAt: new Date(at).toISOString(),
      });
      if (outcome.kind === "already_resolved") {
        return yield* rpcError("already_resolved", "This decision is already settled.");
      }
      if (delivery) yield* delivery.deliver(decisionId).pipe(Effect.ignore);
      const stored = yield* repository.getRequest(decisionId);
      if (stored === null) {
        return yield* rpcError("not_found", `Decision ${decisionId} not found.`);
      }
      const decision: DecisionAuditRecord = yield* toAuditRecord(stored);
      return { decision };
    });

  return {
    [WS_METHODS.decisionsListResolvers]: () =>
      ownerRead(
        () =>
          Effect.all([service.list(), repository.monthUsage(monthStartOf(now()))]).pipe(
            Effect.map(([resolvers, usage]) => ({
              resolvers,
              // Ids come from rows this server wrote through the same schemas.
              monthUsage: usage as ReadonlyArray<DecisionResolverMonthUsage>,
            })),
          ),
        "Failed to list decision resolvers",
      ),
    [WS_METHODS.decisionsSaveResolver]: (input: DecisionsSaveResolverInput) =>
      ownerWrite(() => saveResolver(input), "Failed to save the decision resolver"),
    [WS_METHODS.decisionsCheckResolver]: ({ resolverId }: DecisionsResolverIdInput) =>
      ownerWrite(
        () =>
          service
            .check(resolverId)
            .pipe(
              Effect.flatMap((outcome) =>
                getResolver(resolverId).pipe(Effect.map((resolver) => ({ outcome, resolver }))),
              ),
            ),
        "Failed to check the decision resolver",
      ),
    [WS_METHODS.decisionsRemoveResolver]: ({ resolverId }: DecisionsResolverIdInput) =>
      ownerWrite(
        () =>
          service.remove(resolverId).pipe(
            Effect.as({ removed: true }),
            Effect.catchIf(
              (error) => error instanceof DecisionServiceError && error.code === "not_found",
              () => Effect.succeed({ removed: false }),
            ),
          ),
        "Failed to remove the decision resolver",
      ),
    [WS_METHODS.decisionsListRequests]: ({
      projectId,
      cursor,
      limit,
    }: DecisionsListRequestsInput) =>
      ownerRead(
        () =>
          repository.listRequests(projectId, cursor ?? null, limit).pipe(
            Effect.flatMap((page) =>
              Effect.forEach(page.items, toAuditRecord).pipe(
                Effect.map((items) => ({
                  items,
                  // Ids come from rows this server wrote through the same schemas.
                  nextCursor: page.nextCursor as DecisionRequestCursor | null,
                })),
              ),
            ),
          ),
        "Failed to list decisions",
      ),
    [WS_METHODS.decisionsResolve]: (input: DecisionsResolveInput) =>
      ownerWrite(() => resolve(input), "Failed to resolve the decision"),
  };
}
