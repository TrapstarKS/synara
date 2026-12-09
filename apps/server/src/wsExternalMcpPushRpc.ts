// FILE: wsExternalMcpPushRpc.ts
// Purpose: The external MCP push destination RPC handlers (BOT-37), as one owner-guarded unit.
// Layer: server RPC handlers
//
// Same enumerable owner boundary as wsHostsRpc.ts: every handler built here runs behind the
// owner session check and the loopback-only check that guards the rest of external MCP
// management, and the tests iterate this module's keys. The guard runs before the handler
// effect is built, so a refused session touches no destination, outbox or secret state.
//
// The webhook URL and the signing secret are credentials. They enter only through create and
// rotate; every output is rebuilt field by field from the destination view, so neither can
// leak into a response even if the service view grows. Errors carry the service message and
// code only, never the cause.

import {
  type ExternalMcpPushDeliveryStatus,
  type ExternalMcpPushDestination,
  ProjectId,
  WS_METHODS,
  WsRpcError,
} from "@synara/contracts";
import { Effect, Schema } from "effect";

import { ExternalMcpError } from "./externalMcp/Services/ExternalMcpService";
import type {
  ExternalMcpPushDestinationView,
  PushDestinationsShape,
} from "./externalMcp/push/destinations";
import type { PushOutboxShape } from "./externalMcp/push/pushOutbox";
import { requireWsOwnerSession } from "./wsOwnerAuthorization";

export const EXTERNAL_MCP_LOOPBACK_ONLY_MESSAGE =
  "External MCP management is available only on a loopback-only instance.";

export interface ExternalMcpPushRpcHandlerDeps {
  readonly destinations: PushDestinationsShape;
  readonly outbox: Pick<PushOutboxShape, "deliveryStats">;
  /** True when the server binds loopback only and has no public URL. */
  readonly loopbackOnly: boolean;
}

const toPushWsRpcError = (cause: unknown, fallbackMessage: string): WsRpcError => {
  if (Schema.is(WsRpcError)(cause)) return cause;
  if (cause instanceof ExternalMcpError) {
    return new WsRpcError({ message: cause.message, code: cause.code });
  }
  return new WsRpcError({ message: fallbackMessage });
};

/** Explicit field copy: the URL and the secret are not in the view and cannot be added here. */
export const toPushDestinationContract = (
  view: ExternalMcpPushDestinationView,
): ExternalMcpPushDestination => ({
  destinationId: view.destinationId,
  integrationId: view.integrationId,
  projectIds: view.projectIds.map((id) => ProjectId.makeUnsafe(id)),
  originFilter: view.originFilter,
  status: view.status,
  bindingId: view.bindingId,
  createdAt: view.createdAt,
  updatedAt: view.updatedAt,
});

export function makeExternalMcpPushRpcHandlers({
  destinations,
  outbox,
  loopbackOnly,
}: ExternalMcpPushRpcHandlerDeps) {
  const requireOwner = Effect.gen(function* () {
    yield* requireWsOwnerSession;
    if (!loopbackOnly) {
      return yield* Effect.fail(new WsRpcError({ message: EXTERNAL_MCP_LOOPBACK_ONLY_MESSAGE }));
    }
  });
  const ownerRpc = <A, E>(make: () => Effect.Effect<A, E>, fallbackMessage: string) =>
    requireOwner.pipe(
      Effect.flatMap(make),
      Effect.mapError((cause) => toPushWsRpcError(cause, fallbackMessage)),
    );

  return {
    [WS_METHODS.serverListExternalMcpPushDestinations]: (input: {
      readonly integrationId?: string | undefined;
    }) =>
      ownerRpc(
        () =>
          destinations
            .list(input?.integrationId !== undefined ? { integrationId: input.integrationId } : {})
            .pipe(Effect.map((views) => views.map(toPushDestinationContract))),
        "Failed to list push destinations",
      ),
    [WS_METHODS.serverCreateExternalMcpPushDestination]: (input: {
      readonly integrationId: string;
      readonly projectIds: ReadonlyArray<string>;
      readonly url: string;
      readonly secret: string;
      readonly bindingId?: string | null | undefined;
    }) =>
      ownerRpc(
        () =>
          destinations
            .create({
              integrationId: input.integrationId,
              projectIds: input.projectIds,
              url: input.url,
              secret: input.secret,
              ...(input.bindingId !== undefined ? { bindingId: input.bindingId } : {}),
            })
            .pipe(Effect.map(toPushDestinationContract)),
        "Failed to create push destination",
      ),
    [WS_METHODS.serverRotateExternalMcpPushDestinationSecret]: (input: {
      readonly destinationId: string;
      readonly secret: string;
    }) =>
      ownerRpc(
        () =>
          destinations
            .rotateSecret({ destinationId: input.destinationId, secret: input.secret })
            .pipe(Effect.map(toPushDestinationContract)),
        "Failed to rotate push destination secret",
      ),
    [WS_METHODS.serverSetExternalMcpPushDestinationBinding]: (input: {
      readonly destinationId: string;
      readonly bindingId: string | null;
    }) =>
      ownerRpc(
        () =>
          destinations
            .setBinding({ destinationId: input.destinationId, bindingId: input.bindingId })
            .pipe(Effect.map(toPushDestinationContract)),
        "Failed to route push destination",
      ),
    [WS_METHODS.serverRemoveExternalMcpPushDestination]: (input: {
      readonly destinationId: string;
    }) =>
      ownerRpc(
        () => destinations.remove(input.destinationId).pipe(Effect.map((removed) => ({ removed }))),
        "Failed to remove push destination",
      ),
    [WS_METHODS.serverReadExternalMcpPushDeliveryStatus]: (input: {
      readonly destinationId: string;
    }) =>
      ownerRpc(
        () =>
          Effect.gen(function* () {
            const destination = yield* destinations.get(input.destinationId);
            if (!destination) {
              return yield* Effect.fail(
                new WsRpcError({
                  message: "The push destination does not exist.",
                  code: "destination_not_found",
                }),
              );
            }
            const stats = yield* outbox.deliveryStats(destination.destinationId);
            return {
              destinationId: destination.destinationId,
              status: destination.status,
              counts: { ...stats.counts },
              lastDeliveredAt: stats.lastDeliveredAt,
              oldestPendingAt: stats.oldestPendingAt,
            } satisfies ExternalMcpPushDeliveryStatus;
          }),
        "Failed to read push delivery status",
      ),
  };
}
