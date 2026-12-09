// FILE: decisions/forwardAgentesChat.ts
// Purpose: DEC-22. Forwards a pending human decision to the agentes.chat bots bound to its
//          project, through the existing push outbox (BOT-33/BOT-34). The bot reads the
//          question with `synara_get_decision`, asks the owner there, and answers with
//          `synara_resolve_decision`; the first answer, in Synara or agentes.chat, wins.
// Layer: server decisions runtime
//
// Off unless the resolver is `human` with `forward: "agentes-chat"`, and then only toward an
// active push destination routed to a binding of the decision's project that has the
// `decisions:use` capability and an unexpired `decisions` grant. With no such binding nothing
// is sent. The envelope carries `decisionId` only (the push envelope never carries text);
// the question leaves only through the authenticated, grant-checked external tool.
// agentes.chat is AGPL: this side speaks only HTTP/MCP to it and copies none of its code.

import {
  type DecisionResolver,
  DecisionId,
  EXTERNAL_MCP_PUSH_EVENT_TYPE,
  type ExternalMcpBotBinding,
  ProjectId,
  ThreadId,
} from "@synara/contracts";
import { Effect, Layer, ServiceMap } from "effect";

import { grantIsOn } from "../externalMcp/botGrants.ts";
import {
  PushDestinations,
  type ExternalMcpPushDestinationView,
} from "../externalMcp/push/destinations.ts";
import { PushOutbox, type PushOutboxShape } from "../externalMcp/push/pushOutbox.ts";
import { ExternalMcpRepository } from "../externalMcp/Services/ExternalMcpRepository.ts";
import { DecisionRepository, type DecisionRequestRecord } from "./Services/DecisionRepository.ts";

export const DECISION_FORWARD_CAPABILITY = "decisions:use" as const;

/** True when the owner asked this human resolver to also ask in agentes.chat. */
export const forwardsToAgentesChat = (resolver: Pick<DecisionResolver, "config"> | null) =>
  resolver?.config.kind === "human" && resolver.config.forward === "agentes-chat";

/** One push per decision and destination, replay included. */
export const decisionRequestedDedupeKey = (decisionId: string) =>
  `decision:${decisionId}:requested`;

export type AgentesChatForwardResult =
  /** The resolver does not forward, or the decision is no longer open. */
  | { readonly kind: "off" }
  /** Forwarding needs the thread that holds the Synara card. */
  | { readonly kind: "no_thread" }
  /** Destinations that took the event (`enqueued` or an earlier `duplicate`). */
  | { readonly kind: "forwarded"; readonly destinationIds: ReadonlyArray<string> }
  /** Destinations or bindings could not be read; the Synara card still stands. */
  | { readonly kind: "failed" };

type ForwardDestination = Pick<
  ExternalMcpPushDestinationView,
  "destinationId" | "integrationId" | "projectIds" | "status" | "bindingId"
>;

export interface AgentesChatForwardDeps {
  readonly listDestinations: () => Effect.Effect<ReadonlyArray<ForwardDestination>, unknown>;
  readonly listBotBindings: (
    integrationId: string,
  ) => Effect.Effect<ReadonlyArray<ExternalMcpBotBinding>, unknown>;
  readonly enqueue: PushOutboxShape["enqueue"];
  readonly now?: () => Date;
}

/** The binding a destination routes to may answer decisions in `projectId` right now. */
export const bindingCanAnswerDecisions = (
  binding: Pick<ExternalMcpBotBinding, "projectId" | "capabilities" | "writeGrants">,
  projectId: string,
  nowMs: number,
) =>
  binding.projectId === projectId &&
  binding.capabilities.includes(DECISION_FORWARD_CAPABILITY) &&
  grantIsOn(binding.writeGrants.decisions, nowMs);

/**
 * Enqueues `decision-requested` toward every eligible destination. Best effort: a failure is
 * logged without decision text and never fails the decision, whose Synara card still stands.
 */
export const forwardDecisionToAgentesChat = (
  deps: AgentesChatForwardDeps,
  input: {
    readonly request: Pick<
      DecisionRequestRecord,
      "decisionId" | "projectId" | "callerThreadId" | "status" | "createdAt"
    >;
    readonly resolver: Pick<DecisionResolver, "config"> | null;
  },
): Effect.Effect<AgentesChatForwardResult> =>
  Effect.gen(function* () {
    const { request, resolver } = input;
    if (!forwardsToAgentesChat(resolver)) return { kind: "off" } as const;
    if (request.status !== "pending" && request.status !== "provisional") {
      return { kind: "off" } as const;
    }
    if (request.callerThreadId === null) return { kind: "no_thread" } as const;
    const nowMs = (deps.now?.() ?? new Date()).getTime();
    const destinations = (yield* deps.listDestinations()).filter(
      (destination) =>
        destination.status === "active" &&
        destination.bindingId !== null &&
        destination.projectIds.includes(request.projectId),
    );
    const bindingsByIntegration = new Map<string, ReadonlyArray<ExternalMcpBotBinding>>();
    const accepted: string[] = [];
    for (const destination of destinations) {
      let bindings = bindingsByIntegration.get(destination.integrationId);
      if (bindings === undefined) {
        bindings = yield* deps.listBotBindings(destination.integrationId);
        bindingsByIntegration.set(destination.integrationId, bindings);
      }
      const binding = bindings.find((entry) => entry.bindingId === destination.bindingId);
      if (!binding || !bindingCanAnswerDecisions(binding, request.projectId, nowMs)) continue;
      const result = yield* deps
        .enqueue({
          destinationId: destination.destinationId,
          dedupeKey: decisionRequestedDedupeKey(request.decisionId),
          envelope: {
            type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
            kind: "decision-requested",
            threadId: ThreadId.makeUnsafe(request.callerThreadId),
            projectId: ProjectId.makeUnsafe(request.projectId),
            decisionId: DecisionId.makeUnsafe(request.decisionId),
            occurredAt: request.createdAt,
          },
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("decision forward to agentes.chat failed to enqueue", {
              destinationId: destination.destinationId,
              error: error.code,
            }).pipe(Effect.as(null)),
          ),
        );
      if (result?.outcome === "enqueued" || result?.outcome === "duplicate") {
        accepted.push(destination.destinationId);
      }
    }
    return { kind: "forwarded", destinationIds: accepted } as const;
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("decision forward to agentes.chat could not read its routes").pipe(
        Effect.as({ kind: "failed" } as const),
      ),
    ),
  );

export interface AgentesChatDecisionForwarderShape {
  /**
   * Called by the human delivery path after it records a pending human decision. Reads the
   * resolver again so a forward the owner just turned off is not sent.
   */
  readonly forward: (
    request: Pick<
      DecisionRequestRecord,
      "decisionId" | "projectId" | "callerThreadId" | "status" | "createdAt" | "resolverId"
    >,
  ) => Effect.Effect<AgentesChatForwardResult>;
}

export class AgentesChatDecisionForwarder extends ServiceMap.Service<
  AgentesChatDecisionForwarder,
  AgentesChatDecisionForwarderShape
>()("synara/decisions/AgentesChatDecisionForwarder") {}

export const AgentesChatDecisionForwarderLive = Layer.effect(
  AgentesChatDecisionForwarder,
  Effect.gen(function* () {
    const destinations = yield* PushDestinations;
    const externalRepository = yield* ExternalMcpRepository;
    const outbox = yield* PushOutbox;
    const decisions = yield* DecisionRepository;
    const deps: AgentesChatForwardDeps = {
      listDestinations: () => destinations.list(),
      listBotBindings: (integrationId) => externalRepository.listBotBindings(integrationId),
      enqueue: outbox.enqueue,
    };
    return {
      forward: (request) =>
        decisions.get(request.resolverId).pipe(
          Effect.catch(() => Effect.succeed(null)),
          Effect.flatMap((resolver) =>
            forwardDecisionToAgentesChat(deps, {
              request,
              resolver: resolver?.enabled === false ? null : resolver,
            }),
          ),
        ),
    } satisfies AgentesChatDecisionForwarderShape;
  }),
);
