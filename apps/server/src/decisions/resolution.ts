import { createHash, randomUUID } from "node:crypto";

import {
  DecisionResult as DecisionResultSchema,
  DecisionValue as DecisionValueSchema,
  type DecisionErrorCode,
  type DecisionId,
  type DecisionResolvedBy,
  type DecisionResolverConfig,
  type DecisionResolverId,
  type DecisionResolverKind,
  type DecisionResult,
  type DecisionSpec,
  type DecisionType,
  type DecisionValue,
  type ProjectId,
  decisionBotCardThreadOf,
} from "@synara/contracts";
import { cutDecisionContext } from "@synara/shared/decisions/decisionSchema";
import { normalizeAnswer } from "@synara/shared/decisions/normalize";
import { Effect, Layer, Option, Schema } from "effect";

import { resolveWithCustomHttp } from "./adapters/customHttp.ts";
import type { DecisionFetch } from "./adapters/http.ts";
import { makeJevCircuit, resolveWithJev, type JevCircuit } from "./adapters/jev.ts";
import { resolveWithOpenAi } from "./adapters/openai.ts";
import { resolveByRule } from "./adapters/rule.ts";
import { checkDecisionRate, checkResolverBudget } from "./budget.ts";
import {
  DecisionRepository,
  type DecisionRequestRecord,
  type DecisionResolverRecord,
} from "./Services/DecisionRepository.ts";
import {
  DecisionResolution,
  DecisionResolutionError,
  type DecideResult,
  type DecisionAttempt,
  type DecisionResolutionShape,
} from "./Services/DecisionResolution.ts";
import {
  DecisionService,
  type DecisionCheckOutcome,
  type DecisionResolverProbe,
} from "./Services/DecisionService.ts";

// D-145: API resolvers answer synchronously (default 10 s, max 60 s); a human
// answers asynchronously, 24 h by default.
export const DECISION_DEFAULT_TIMEOUT_MS = 10_000;
export const DECISION_HUMAN_DEADLINE_MS = 24 * 60 * 60_000;
/** Marks a provisional value that came from the agent's own recommendation. */
export const RECOMMENDATION_MODEL = "agent-recommendation";

// --- Outbound text ---------------------------------------------------------

const KEY_PATTERNS =
  /\b(?:sk-(?:or-|proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g;

/** Removes obvious API key shapes before text leaves Synara (security §8). */
export const redactKeyPatterns = (text: string): string => text.replace(KEY_PATTERNS, "[redacted]");

const iso = (at: number) => new Date(at).toISOString();

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// --- Adapters --------------------------------------------------------------

export interface DecisionAdapterRequest {
  readonly decisionId: string;
  readonly projectId: string;
  readonly resolver: DecisionResolverRecord;
  readonly secret: string | null;
  readonly question: string;
  /** Cut to 8,000 characters and redacted. */
  readonly context?: string;
  readonly spec: DecisionSpec;
  readonly recommendation?: DecisionValue;
  readonly why?: string;
  readonly deadlineAt: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface DecisionAdapterAnswer {
  readonly value: DecisionValue;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly confidence?: number;
  readonly rationale?: string;
  readonly model?: string;
  readonly costNanoUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export type DecisionAdapterOutcome =
  | { readonly ok: true; readonly value: DecisionAdapterAnswer }
  | {
      readonly ok: false;
      readonly code: DecisionErrorCode;
      /** A fixed label such as "missing_key"; never provider text. */
      readonly reason?: string;
      readonly costNanoUsd?: number;
    };

export type DecisionAdapter = (request: DecisionAdapterRequest) => Promise<DecisionAdapterOutcome>;
export type ApiResolverKind = Exclude<DecisionResolverKind, "human">;
export type DecisionAdapters = Readonly<Record<ApiResolverKind, DecisionAdapter>>;

/** Whether a resolver kind can answer a type at all (the adapter may still refuse). */
export const resolverSupportsType = (
  kind: DecisionResolverKind,
  type: DecisionType,
  config?: DecisionResolverConfig,
): boolean => {
  switch (kind) {
    case "jev":
      return type !== "structured";
    case "openai":
      // The Decisions API answers predicate, choice and score only, never free JSON.
      return !(config?.kind === "openai" && config.api === "decisions" && type === "structured");
    case "rule":
      return type !== "scale" && type !== "percent" && type !== "structured";
    default:
      return true;
  }
};

const isPaid = (kind: DecisionResolverKind) =>
  kind === "jev" || kind === "openai" || kind === "custom-http";

const missingKey = { ok: false, code: "resolver_down", reason: "missing_key" } as const;

/** The production adapters. `fetch` is injectable; tests never reach the network. */
export const makeDefaultDecisionAdapters = (
  options: { readonly fetch?: DecisionFetch; readonly circuit?: JevCircuit } = {},
): DecisionAdapters => {
  const circuit = options.circuit ?? makeJevCircuit();
  const fetch = options.fetch;
  return {
    jev: async (request) => {
      const { resolver } = request;
      if (resolver.config.kind !== "jev") return { ok: false, code: "resolver_down" };
      if (request.secret === null) return missingKey;
      // A saved key or config bumps updatedAt, so a replaced key is not held back.
      const circuitKey = `${resolver.resolverId}@${resolver.updatedAt}`;
      const blocked = circuit.check(circuitKey);
      if (blocked !== null) return { ok: false, code: "resolver_down", reason: blocked };
      const outcome = await resolveWithJev({
        config: resolver.config,
        key: request.secret,
        question: request.question,
        ...(request.context === undefined ? {} : { context: request.context }),
        ...(request.recommendation === undefined ? {} : { recommendation: request.recommendation }),
        ...(request.why === undefined ? {} : { why: request.why }),
        spec: request.spec,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        ...(fetch === undefined ? {} : { fetch }),
      });
      circuit.record(circuitKey, outcome);
      return outcome.ok
        ? { ok: true, value: outcome.value }
        : { ok: false, code: outcome.code, reason: outcome.reason };
    },
    openai: async (request) => {
      const { resolver } = request;
      if (resolver.config.kind !== "openai") return { ok: false, code: "resolver_down" };
      if (request.secret === null) return missingKey;
      const outcome = await resolveWithOpenAi({
        config: resolver.config,
        key: request.secret,
        question: request.question,
        ...(request.context === undefined ? {} : { context: request.context }),
        spec: request.spec,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        ...(fetch === undefined ? {} : { fetch }),
      });
      return outcome.ok
        ? { ok: true, value: outcome.value }
        : {
            ok: false,
            code: outcome.code,
            reason: outcome.reason,
            ...(outcome.costNanoUsd === undefined ? {} : { costNanoUsd: outcome.costNanoUsd }),
          };
    },
    "custom-http": async (request) => {
      const { resolver } = request;
      if (resolver.config.kind !== "custom-http") return { ok: false, code: "resolver_down" };
      if (request.secret === null) return missingKey;
      const base = fetch ?? (globalThis.fetch as DecisionFetch);
      const outcome = await resolveWithCustomHttp({
        url: resolver.config.url,
        secret: request.secret,
        request: {
          decisionId: request.decisionId as DecisionId,
          projectId: request.projectId as ProjectId,
          question: request.question,
          ...(request.context === undefined ? {} : { context: request.context }),
          spec: request.spec,
          deadlineAt: request.deadlineAt,
        },
        // The adapter owns its own deadline; the caller's cancellation joins it here.
        fetch: (url, init) =>
          base(url, {
            ...init,
            signal: init.signal ? AbortSignal.any([init.signal, request.signal]) : request.signal,
          }),
        timeoutMs: request.timeoutMs,
      });
      if (!outcome.ok) return { ok: false, code: outcome.code };
      const { value, probabilities, confidence, rationale } = outcome.value;
      return {
        ok: true,
        value: {
          value,
          ...(probabilities === undefined ? {} : { probabilities }),
          ...(confidence === undefined ? {} : { confidence }),
          ...(rationale === undefined ? {} : { rationale }),
          costNanoUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
        },
      };
    },
    rule: async (request) => {
      const { resolver } = request;
      if (resolver.config.kind !== "rule") return { ok: false, code: "resolver_down" };
      const result = resolveByRule({
        decisionId: request.decisionId as DecisionId,
        resolverId: resolver.resolverId as DecisionResolverId,
        config: resolver.config,
        spec: request.spec,
      });
      if (result.status !== "resolved" || result.value === undefined) {
        return { ok: false, code: result.error?.code ?? "unsupported_type" };
      }
      return {
        ok: true,
        value: {
          value: result.value,
          ...(result.probabilities === undefined ? {} : { probabilities: result.probabilities }),
          ...(result.resolvedBy.model === undefined ? {} : { model: result.resolvedBy.model }),
          costNanoUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
        },
      };
    },
  };
};

const PROBE_SPEC: DecisionSpec = {
  type: "boolean",
  trueCriteria: "The connection works.",
  falseCriteria: "The connection does not work.",
};

/**
 * Settings › "Testar" (DEC-17/18): one tiny boolean decision through the
 * resolver's adapter. A refused or missing key is "invalid"; anything else that
 * fails is "unreachable" and leaves the state alone.
 */
export const makeDecisionResolverProbe =
  (adapters: DecisionAdapters): DecisionResolverProbe =>
  (resolver, secret) => {
    const kind = resolver.kind;
    if (kind === "human") return Effect.succeed("ready");
    const adapter = adapters[kind];
    return Effect.tryPromise({
      try: (signal) =>
        adapter({
          decisionId: `check-${randomUUID()}`,
          projectId: "check",
          resolver,
          secret,
          question: "Connectivity check from Synara. Answer true.",
          spec: PROBE_SPEC,
          deadlineAt: new Date(Date.now() + DECISION_DEFAULT_TIMEOUT_MS).toISOString(),
          timeoutMs: DECISION_DEFAULT_TIMEOUT_MS,
          signal,
        }),
      catch: () => "unreachable" as const,
    }).pipe(
      Effect.map((outcome): DecisionCheckOutcome => {
        if (outcome.ok) return "ready";
        return outcome.reason === "invalid_key" || outcome.reason === "missing_key"
          ? "invalid"
          : "unreachable";
      }),
      Effect.orElseSucceed((): DecisionCheckOutcome => "unreachable"),
    );
  };

// --- Post-validation -------------------------------------------------------

const decodeValue = Schema.decodeUnknownOption(DecisionValueSchema);

/** The wire shape of a value (`valueJsonSchemaOf`), so `normalizeAnswer` can re-check it. */
export const rawDecisionValue = (value: DecisionValue): unknown => {
  switch (value.type) {
    case "single_choice":
      return value.optionId ?? { other: value.other };
    case "multi_choice":
      return value.optionIds;
    case "scale":
      return value.level;
    case "weighted_split":
      return value.weights;
    case "ranking":
      return value.order;
    default:
      return value.value;
  }
};

/**
 * A decoded value that also fits its spec (option ids, ranges, step, schema), or
 * null. A resolver answer is untrusted data even after its adapter normalized it.
 */
export const checkDecisionValue = (spec: DecisionSpec, value: unknown): DecisionValue | null => {
  const decoded = decodeValue(value);
  if (Option.isNone(decoded) || decoded.value.type !== spec.type) return null;
  const normalized = normalizeAnswer(spec, rawDecisionValue(decoded.value));
  return normalized.ok ? normalized.value : null;
};

// --- Results ---------------------------------------------------------------

const decodeResult = Schema.decodeUnknownOption(DecisionResultSchema);

/** The agent-facing result of a stored request; falls back to the minimal valid shape. */
export const decisionResultOf = (
  record: DecisionRequestRecord,
  kind: DecisionResolverKind,
): DecisionResult => {
  const resolvedBy: DecisionResolvedBy = record.resolvedBy ?? {
    kind,
    resolverId: record.resolverId as DecisionResolverId,
  };
  const candidate = {
    decisionId: record.decisionId,
    status: record.status,
    ...(record.value === null ? {} : { value: record.value }),
    ...(record.probabilities === null ? {} : { probabilities: record.probabilities }),
    ...(record.confidence === null ? {} : { confidence: record.confidence }),
    resolvedBy,
    ...(record.errorCode === null ? {} : { error: { code: record.errorCode } }),
  };
  return Option.getOrElse(decodeResult(candidate), () => ({
    decisionId: record.decisionId as DecisionId,
    status: "failed" as const,
    resolvedBy,
    error: { code: record.errorCode ?? ("invalid_answer" as const) },
  }));
};

// --- Engine ----------------------------------------------------------------

export interface DecisionResolutionOptions {
  /**
   * The owner's default resolver id, read on every decision. Used when a request names no
   * resolver or `auto`; "" or an id that is not granted, enabled and able to answer falls
   * back to the first resolver that fits, in registration order.
   */
  readonly defaultResolverId?: Effect.Effect<string | undefined>;
  readonly adapters?: Partial<DecisionAdapters>;
  readonly fetch?: DecisionFetch;
  readonly now?: () => number;
  readonly randomId?: () => string;
}

const refuse = (code: DecisionResolutionError["code"], message: string) =>
  new DecisionResolutionError({ code, message });

export const makeDecisionResolution = (options: DecisionResolutionOptions = {}) =>
  Effect.gen(function* () {
    const repository = yield* DecisionRepository;
    const service = yield* DecisionService;
    const adapters: DecisionAdapters = {
      ...makeDefaultDecisionAdapters(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...options.adapters,
    };
    const now = options.now ?? Date.now;
    const randomId = options.randomId ?? randomUUID;

    const kindOf = (resolverId: string) =>
      repository.get(resolverId).pipe(
        Effect.map((resolver): DecisionResolverKind => resolver?.kind ?? "human"),
        Effect.orElseSucceed((): DecisionResolverKind => "human"),
      );

    const resultOf: DecisionResolutionShape["resultOf"] = (record) =>
      (record.resolvedBy ? Effect.succeed(record.resolvedBy.kind) : kindOf(record.resolverId)).pipe(
        Effect.map((kind) => decisionResultOf(record, kind)),
      );

    const unavailable = () =>
      refuse("unavailable", "Decisions are unavailable right now; nothing was decided.");

    const readStored = (decisionId: string) =>
      repository.getRequest(decisionId).pipe(
        Effect.mapError(unavailable),
        Effect.flatMap((record) => (record ? Effect.succeed(record) : Effect.fail(unavailable()))),
      );

    const decide: DecisionResolutionShape["decide"] = (requester, input, hooks) => {
      // Set once the audit row exists; cleared when a person owns it.
      let openDecisionId: string | null = null;
      // An interrupted turn gets no late message: the row closes as a delivered timeout.
      const closeInterrupted = Effect.suspend(() => {
        if (openDecisionId === null) return Effect.void;
        const at = iso(now());
        return repository
          .resolveRequest({
            decisionId: openDecisionId,
            status: "failed",
            errorCode: "timeout",
            costNanoUsd: 0,
            inputTokens: 0,
            outputTokens: 0,
            resolvedAt: at,
            deliveredAt: at,
          })
          .pipe(Effect.ignore);
      });
      return Effect.gen(function* () {
        const { projectId } = requester;
        const callerThreadId = requester.threadId;

        // 1. Idempotency: the same key returns the earlier request unchanged.
        if (input.idempotencyKey !== undefined) {
          const existing = yield* repository
            .findByIdempotency(projectId, input.idempotencyKey)
            .pipe(Effect.mapError(unavailable));
          if (existing) {
            return {
              result: yield* resultOf(existing),
              attempts: [],
              duplicate: true,
              record: existing,
            } satisfies DecideResult;
          }
        }

        // 2. Grant, read from the database on every call (D-143).
        const granted = yield* (
          requester.kind === "agent" && requester.ownerChosen === true
            ? service
                .list()
                .pipe(
                  Effect.map((resolvers) =>
                    resolvers.filter(({ enabled, state }) => enabled && state !== "invalid"),
                  ),
                )
            : service.resolversFor(
                requester.kind === "agent"
                  ? { kind: "agent", projectId, role: requester.role }
                  : { kind: "bot", projectId },
              )
        ).pipe(Effect.mapError(unavailable));
        if (granted.length === 0) {
          const registered = yield* repository.list().pipe(Effect.mapError(unavailable));
          return yield* registered.some(({ enabled, state }) => enabled && state !== "invalid")
            ? refuse("not_granted", "No decision resolver is granted to you.")
            : refuse("no_resolver", "No decision resolver is registered.");
        }

        // 3. Resolver choice. `auto` prefers the owner's default resolver when it can answer,
        // else the first API resolver (registration order) that supports the type; a human
        // is the fallback, not the default.
        const type = input.spec.type;
        // A bot's card goes to the thread its human resolver names for the project (DEC-21),
        // so only that resolver can own it.
        const ownsCard = (resolver: DecisionResolverRecord) =>
          requester.kind === "agent" ||
          (requester.threadId !== null &&
            decisionBotCardThreadOf(resolver.config, projectId) === requester.threadId);
        let human = requester.humanReachable
          ? granted.find((resolver) => resolver.kind === "human" && ownsCard(resolver))
          : undefined;
        const apis = granted.filter(
          (resolver) =>
            resolver.kind !== "human" && resolverSupportsType(resolver.kind, type, resolver.config),
        );
        let primary: DecisionResolverRecord | undefined;
        if (input.resolverId !== undefined && input.resolverId !== "auto") {
          primary = granted.find((resolver) => resolver.resolverId === input.resolverId);
          if (!primary) {
            return yield* refuse(
              "not_granted",
              `Resolver ${input.resolverId} is not granted to you.`,
            );
          }
          if (!resolverSupportsType(primary.kind, type, primary.config)) {
            return yield* refuse(
              "unsupported_type",
              `Resolver ${primary.name} cannot answer a ${type} decision.`,
            );
          }
          if (primary.kind === "human") {
            if (!requester.humanReachable || !ownsCard(primary)) {
              return yield* refuse("not_granted", "No person can answer a decision card here.");
            }
            // An explicit human resolver owns the card, not the first human granted.
            human = primary;
          }
        } else {
          // The owner's default resolver leads when it can answer this request; otherwise
          // the first API resolver that supports the type, then a person.
          const defaultId = options.defaultResolverId
            ? yield* options.defaultResolverId
            : undefined;
          const preferred = defaultId
            ? granted.find((resolver) => resolver.resolverId === defaultId)
            : undefined;
          if (preferred && preferred.kind !== "human" && apis.includes(preferred)) {
            primary = preferred;
          } else if (
            preferred?.kind === "human" &&
            requester.humanReachable &&
            ownsCard(preferred)
          ) {
            primary = preferred;
            human = preferred;
          } else {
            primary = apis[0] ?? human;
          }
        }
        if (!primary) {
          return yield* refuse(
            "unsupported_type",
            `No resolver granted to you can answer a ${type} decision.`,
          );
        }

        // 4. Rate (D-146), once per decision.
        const startedAt = now();
        yield* checkDecisionRate({ projectId, callerThreadId, now: new Date(startedAt) }).pipe(
          Effect.provideService(DecisionRepository, repository),
          Effect.mapError((error) =>
            error._tag === "DecisionBudgetError"
              ? refuse("rate_limited", error.message)
              : unavailable(),
          ),
        );

        // Chain (D-144): chosen → at most one other API resolver → human → onTimeout.
        const chain: DecisionResolverRecord[] = [primary];
        // An owner-chosen resolver never hands the request to another one.
        const ownerChosen = requester.kind === "agent" && requester.ownerChosen === true;
        if (primary.kind !== "human" && !ownerChosen) {
          const next = apis.find((resolver) => resolver.resolverId !== primary.resolverId);
          if (next) chain.push(next);
          if (human) chain.push(human);
        }

        // 5. The audit row, pending until something answers.
        const decisionId = randomId();
        const timeoutMs = input.timeoutMs ?? DECISION_DEFAULT_TIMEOUT_MS;
        const apiDeadline = startedAt + timeoutMs;
        const contextText =
          input.context === undefined
            ? undefined
            : redactKeyPatterns(cutDecisionContext(input.context));
        const question = redactKeyPatterns(input.question);
        const why = input.why === undefined ? undefined : redactKeyPatterns(input.why);
        const inserted = yield* repository
          .insertRequest({
            decisionId,
            projectId,
            callerKind: requester.kind,
            callerThreadId,
            callerAgentId: requester.kind === "bot" ? requester.agentId : null,
            resolverId: primary.resolverId,
            type,
            question: input.question,
            spec: input.spec,
            contextDigest: digest(contextText ?? ""),
            status: "pending",
            idempotencyKey: input.idempotencyKey ?? null,
            deadlineAt: iso(
              primary.kind === "human" ? startedAt + DECISION_HUMAN_DEADLINE_MS : apiDeadline,
            ),
            createdAt: iso(startedAt),
            ...(input.onTimeout === undefined ? {} : { onTimeout: input.onTimeout }),
            ...(input.recommendation === undefined ? {} : { recommendation: input.recommendation }),
          })
          .pipe(Effect.mapError(unavailable));
        if (inserted.kind === "duplicate") {
          return {
            result: yield* resultOf(inserted.existing),
            attempts: [],
            duplicate: true,
            record: inserted.existing,
          } satisfies DecideResult;
        }

        openDecisionId = decisionId;
        const attempts: DecisionAttempt[] = [];
        let spent = { costNanoUsd: 0, inputTokens: 0, outputTokens: 0 };
        let lastCode: DecisionErrorCode = "resolver_down";

        const settle = (fields: {
          readonly status: "resolved" | "provisional" | "failed";
          readonly value?: DecisionValue;
          readonly probabilities?: Readonly<Record<string, number>>;
          readonly confidence?: number;
          readonly resolvedBy: DecisionResolvedBy;
          readonly errorCode?: DecisionErrorCode;
        }) =>
          Effect.gen(function* () {
            const at = iso(now());
            yield* repository
              .resolveRequest({
                decisionId,
                ...fields,
                ...spent,
                resolvedAt: at,
                // The caller receives this outcome as the tool result.
                deliveredAt: at,
              })
              .pipe(Effect.mapError(unavailable));
            const record = yield* readStored(decisionId);
            return {
              result: yield* resultOf(record),
              attempts,
              duplicate: false,
              record,
            } satisfies DecideResult;
          });

        // 6. API resolvers, each inside the one request deadline.
        for (const resolver of chain) {
          if (resolver.kind === "human") break;
          const kind: ApiResolverKind = resolver.kind;
          const remaining = apiDeadline - now();
          if (remaining <= 0) {
            lastCode = "timeout";
            attempts.push({
              resolverId: resolver.resolverId,
              kind: resolver.kind,
              outcome: "timeout",
            });
            break;
          }
          if (isPaid(resolver.kind)) {
            const refused = yield* checkResolverBudget({
              resolver,
              question,
              ...(contextText === undefined ? {} : { context: contextText }),
              now: new Date(now()),
            }).pipe(
              Effect.provideService(DecisionRepository, repository),
              Effect.as(null),
              Effect.catch((error) =>
                Effect.succeed<DecisionErrorCode>(
                  error._tag === "DecisionBudgetError" ? error.code : "resolver_down",
                ),
              ),
            );
            if (refused !== null) {
              lastCode = refused;
              attempts.push({
                resolverId: resolver.resolverId,
                kind: resolver.kind,
                outcome: refused,
              });
              continue;
            }
          }
          const secret = isPaid(resolver.kind)
            ? yield* service.readSecret(resolver.resolverId).pipe(Effect.orElseSucceed(() => null))
            : null;
          const adapter = adapters[kind];
          const outcome = yield* Effect.tryPromise({
            try: (signal) =>
              adapter({
                decisionId,
                projectId,
                resolver,
                secret,
                question,
                ...(contextText === undefined ? {} : { context: contextText }),
                spec: input.spec,
                ...(input.recommendation === undefined
                  ? {}
                  : { recommendation: input.recommendation }),
                ...(why === undefined ? {} : { why }),
                deadlineAt: iso(apiDeadline),
                timeoutMs: remaining,
                signal,
              }),
            catch: () => "adapter_threw" as const,
          }).pipe(
            // The engine enforces the deadline too, even when an adapter ignores
            // `timeoutMs` and `signal`; the timeout interrupts and aborts `signal`.
            Effect.timeoutOption(remaining),
            Effect.map(
              Option.getOrElse(
                (): DecisionAdapterOutcome => ({ ok: false, code: "timeout", reason: "deadline" }),
              ),
            ),
            Effect.orElseSucceed(
              (): DecisionAdapterOutcome => ({
                ok: false,
                code: "resolver_down",
                reason: "adapter_error",
              }),
            ),
          );

          const cost = outcome.ok ? outcome.value.costNanoUsd : (outcome.costNanoUsd ?? 0);
          spent = {
            costNanoUsd: spent.costNanoUsd + cost,
            inputTokens: spent.inputTokens + (outcome.ok ? outcome.value.inputTokens : 0),
            outputTokens: spent.outputTokens + (outcome.ok ? outcome.value.outputTokens : 0),
          };
          if (!outcome.ok) {
            lastCode = outcome.code;
            attempts.push({
              resolverId: resolver.resolverId,
              kind: resolver.kind,
              outcome: outcome.code,
              ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            });
            continue;
          }

          // 7. Post-validation: the value against the spec (DEC-13 parallel), then
          // the whole result against the contract.
          const answer = outcome.value;
          const resolvedBy: DecisionResolvedBy = {
            kind: resolver.kind,
            resolverId: resolver.resolverId as DecisionResolverId,
            ...(answer.model === undefined ? {} : { model: answer.model }),
          };
          const normalized = checkDecisionValue(input.spec, answer.value);
          const checked =
            normalized === null
              ? Option.none()
              : decodeResult({
                  decisionId,
                  status: "resolved",
                  value: normalized,
                  ...(answer.probabilities === undefined
                    ? {}
                    : { probabilities: answer.probabilities }),
                  ...(answer.confidence === undefined ? {} : { confidence: answer.confidence }),
                  resolvedBy,
                });
          if (normalized === null || Option.isNone(checked) || normalized.type !== type) {
            lastCode = "invalid_answer";
            attempts.push({
              resolverId: resolver.resolverId,
              kind: resolver.kind,
              outcome: "invalid_answer",
            });
            continue;
          }

          // 8. minConfidence: no confidence, or a lower one, escalates (DEC-09 note).
          if (
            input.minConfidence !== undefined &&
            (answer.confidence === undefined || answer.confidence < input.minConfidence)
          ) {
            attempts.push({
              resolverId: resolver.resolverId,
              kind: resolver.kind,
              outcome: "low_confidence",
            });
            continue;
          }

          attempts.push({ resolverId: resolver.resolverId, kind: resolver.kind, outcome: "ok" });
          return yield* settle({
            status: "resolved",
            value: normalized,
            ...(answer.probabilities === undefined ? {} : { probabilities: answer.probabilities }),
            ...(answer.confidence === undefined ? {} : { confidence: answer.confidence }),
            resolvedBy,
          });
        }

        // 9. A person answers later (DEC-15 delivers it).
        if (human) {
          openDecisionId = null;
          const handed = yield* repository
            .updatePending({
              decisionId,
              resolverId: human.resolverId,
              deadlineAt: iso(now() + DECISION_HUMAN_DEADLINE_MS),
              ...spent,
            })
            .pipe(Effect.mapError(unavailable));
          const record = yield* readStored(decisionId);
          if (handed && hooks?.onHumanPending) {
            yield* hooks.onHumanPending(record, { context: contextText, why }).pipe(Effect.ignore);
          }
          return {
            result: yield* resultOf(record),
            attempts,
            duplicate: false,
            record,
          } satisfies DecideResult;
        }

        // 10. onTimeout (D-144): the agent's recommendation as a marked provisional
        // answer, or a failure. Never an invented value.
        if (input.onTimeout !== "fail" && input.recommendation !== undefined) {
          return yield* settle({
            status: "provisional",
            value: input.recommendation,
            resolvedBy: {
              kind: primary.kind,
              resolverId: primary.resolverId as DecisionResolverId,
              model: RECOMMENDATION_MODEL,
            },
          });
        }
        return yield* settle({
          status: "failed",
          resolvedBy: { kind: primary.kind, resolverId: primary.resolverId as DecisionResolverId },
          errorCode: lastCode,
        });
      }).pipe(Effect.onInterrupt(() => closeInterrupted));
    };

    return { decide, resultOf } satisfies DecisionResolutionShape;
  });

export const makeDecisionResolutionLive = (options: DecisionResolutionOptions = {}) =>
  Layer.effect(DecisionResolution, makeDecisionResolution(options));

export const DecisionResolutionLive = makeDecisionResolutionLive();
