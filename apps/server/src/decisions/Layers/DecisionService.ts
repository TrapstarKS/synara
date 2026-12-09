import { randomBytes, randomUUID } from "node:crypto";

import { DecisionResolver, type DecisionResolverRole } from "@synara/contracts";
import { Effect, Layer, Schema } from "effect";

import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import type { ProjectAgentPrincipal } from "../../projectAgent/principal.ts";
import { makeDecisionResolverProbe, makeDefaultDecisionAdapters } from "../resolution.ts";
import { DecisionRepository } from "../Services/DecisionRepository.ts";
import {
  DecisionService,
  DecisionServiceError,
  type DecisionResolverProbe,
  type DecisionServiceShape,
} from "../Services/DecisionService.ts";

const ALL_ROLES: ReadonlyArray<DecisionResolverRole> = ["coordinator", "worker", "solo"];
const MIN_SECRET_CHARS = 8;
const MAX_SECRET_CHARS = 4_096;
const GENERATED_SECRET_BYTES = 32;

export const decisionSecretName = (resolverId: string) => `decision-resolver/${resolverId}`;

/** The decision role of an agent principal in `projectId`; null for the owner or another project. */
export const decisionRoleOf = (
  principal: ProjectAgentPrincipal,
  projectId: string,
): DecisionResolverRole | null => {
  if (principal.kind === "user" || principal.projectId !== projectId) return null;
  switch (principal.kind) {
    case "coordinator":
      return "coordinator";
    case "worker":
    case "group-member":
      return "worker";
    case "unmanaged":
      return "solo";
  }
};

// Rule and human resolvers need no key. Tests use this; the server layer below
// passes the real adapter probe (DEC-13).
const defaultProbe: DecisionResolverProbe = (resolver) =>
  Effect.succeed(resolver.kind === "rule" || resolver.kind === "human" ? "ready" : "unreachable");

const invalid = (message: string) => new DecisionServiceError({ code: "invalid_input", message });
const notFound = (resolverId: string) =>
  new DecisionServiceError({ code: "not_found", message: `Resolver ${resolverId} not found.` });

const decodeResolver = Schema.decodeUnknownEffect(DecisionResolver);

export const makeDecisionService = (probe: DecisionResolverProbe = defaultProbe) =>
  Effect.gen(function* () {
    const repository = yield* DecisionRepository;
    const secrets = yield* ServerSecretStore;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const now = () => new Date().toISOString();

    const validate = (candidate: unknown) =>
      // The schema error names the failing field, not the value.
      decodeResolver(candidate).pipe(
        Effect.mapError(() => invalid("Resolver configuration is invalid.")),
        // DEC-21: a bot card thread only for a project the resolver is granted to.
        Effect.filterOrFail(
          ({ config, grant }) =>
            config.kind !== "human" ||
            (config.botCardThreads ?? []).every((entry) =>
              grant.projectIds.includes(entry.projectId),
            ),
          () => invalid("A bot card thread must belong to a granted project."),
        ),
      );

    const checkSecretShape = (kind: DecisionResolver["kind"], secret: string | undefined) => {
      if (secret === undefined) {
        return kind === "jev" || kind === "openai"
          ? Effect.fail(invalid(`A ${kind} resolver needs an API key.`))
          : Effect.void;
      }
      if (kind === "rule" || kind === "human") {
        return Effect.fail(invalid(`A ${kind} resolver takes no secret.`));
      }
      if (secret.trim() !== secret || secret.length < MIN_SECRET_CHARS) {
        return Effect.fail(invalid("The secret is too short or has surrounding spaces."));
      }
      return secret.length > MAX_SECRET_CHARS
        ? Effect.fail(invalid("The secret is too long."))
        : Effect.void;
    };

    const getOrFail = (resolverId: string) =>
      repository
        .get(resolverId)
        .pipe(
          Effect.flatMap((found) =>
            found ? Effect.succeed(found) : Effect.fail(notFound(resolverId)),
          ),
        );

    const readSecret: DecisionServiceShape["readSecret"] = (resolverId) =>
      secrets
        .get(decisionSecretName(resolverId))
        .pipe(Effect.map((bytes) => (bytes ? decoder.decode(bytes) : null)));

    const list: DecisionServiceShape["list"] = () => repository.list();

    const register: DecisionServiceShape["register"] = (input, secret) =>
      Effect.gen(function* () {
        const resolverId = randomUUID();
        const kind = input.config.kind;
        yield* checkSecretShape(kind, secret);
        const generatedSecret =
          secret === undefined && kind === "custom-http"
            ? randomBytes(GENERATED_SECRET_BYTES).toString("hex")
            : undefined;
        const stored = secret ?? generatedSecret;
        const resolver = yield* validate({
          resolverId,
          name: input.name,
          kind,
          config: input.config,
          grant: {
            projectIds: input.grant.projectIds,
            roles: input.grant.roles ?? ALL_ROLES,
            bots: input.grant.bots ?? "none",
          },
          enabled: input.enabled ?? true,
          ...(input.monthlyCapUsd === undefined ? {} : { monthlyCapUsd: input.monthlyCapUsd }),
          ...(stored === undefined ? {} : { secretHint: stored.slice(-4) }),
          state: "unchecked",
        });
        if (stored !== undefined) {
          yield* secrets.set(decisionSecretName(resolverId), encoder.encode(stored));
        }
        yield* repository
          .upsert(resolver, now())
          .pipe(
            Effect.tapError(() =>
              stored === undefined
                ? Effect.void
                : secrets.remove(decisionSecretName(resolverId)).pipe(Effect.ignore),
            ),
          );
        const record = yield* getOrFail(resolverId);
        return generatedSecret === undefined
          ? { resolver: record }
          : { resolver: record, generatedSecret };
      });

    const update: DecisionServiceShape["update"] = (resolverId, input, secret) =>
      Effect.gen(function* () {
        const current = yield* getOrFail(resolverId);
        if (input.config !== undefined && input.config.kind !== current.kind) {
          return yield* invalid("A resolver's kind cannot change.");
        }
        if (secret !== undefined) yield* checkSecretShape(current.kind, secret);
        const reset = secret !== undefined || input.config !== undefined;
        const { createdAt: _createdAt, updatedAt: _updatedAt, monthlyCapUsd, ...base } = current;
        const cap = input.monthlyCapUsd === undefined ? monthlyCapUsd : input.monthlyCapUsd;
        const resolver = yield* validate({
          ...base,
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.config === undefined ? {} : { config: input.config }),
          ...(input.grant === undefined ? {} : { grant: input.grant }),
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          ...(cap === undefined || cap === null ? {} : { monthlyCapUsd: cap }),
          ...(secret === undefined ? {} : { secretHint: secret.slice(-4) }),
          state: reset ? "unchecked" : current.state,
        });
        if (secret !== undefined) {
          yield* secrets.set(decisionSecretName(resolverId), encoder.encode(secret));
        }
        yield* repository.upsert(resolver, now());
        return yield* getOrFail(resolverId);
      });

    const remove: DecisionServiceShape["remove"] = (resolverId) =>
      Effect.gen(function* () {
        if (!(yield* repository.softDelete(resolverId, now()))) {
          return yield* notFound(resolverId);
        }
        yield* secrets.remove(decisionSecretName(resolverId));
      });

    const check: DecisionServiceShape["check"] = (resolverId) =>
      Effect.gen(function* () {
        const current = yield* getOrFail(resolverId);
        const outcome = yield* probe(current, yield* readSecret(resolverId));
        if (outcome === "unreachable" || outcome === current.state) return outcome;
        const { createdAt: _createdAt, updatedAt: _updatedAt, ...base } = current;
        // A refused key is never active: resolversFor skips invalid resolvers.
        yield* repository.upsert({ ...base, state: outcome }, now());
        return outcome;
      });

    const resolversFor: DecisionServiceShape["resolversFor"] = (caller) =>
      repository
        .listForProject(caller.projectId)
        .pipe(
          Effect.map((resolvers) =>
            resolvers.filter(
              ({ enabled, state, grant }) =>
                enabled &&
                state !== "invalid" &&
                (caller.kind === "bot"
                  ? grant.bots === "bound"
                  : grant.roles.includes(caller.role)),
            ),
          ),
        );

    return {
      list,
      register,
      update,
      remove,
      check,
      resolversFor,
      readSecret,
    } satisfies DecisionServiceShape;
  });

export const DecisionServiceLive = Layer.effect(
  DecisionService,
  makeDecisionService(makeDecisionResolverProbe(makeDefaultDecisionAdapters())),
);
