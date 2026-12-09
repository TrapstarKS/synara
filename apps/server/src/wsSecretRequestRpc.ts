// FILE: wsSecretRequestRpc.ts
// Purpose: The secret-request RPC handlers (#144), as one owner-guarded unit.
// Layer: server RPC handlers
//
// D4: only the local owner answers a secret request. Every handler here runs
// behind `requireOwnerRole` before any work, so a paired or remote client-role
// session can neither read the pending requests nor fulfill or cancel one.
//
// Fulfill is the only RPC that carries a secret value. The value goes to the
// SecretValueRegistry (masking) and the SecretRequestService (0600 file) and
// nowhere else: RPC spans carry no payload, and errors here never attach a
// cause, so nothing built from the request reaches a log or the client.

import {
  type SecretRequestCancelInput,
  type SecretRequestFulfillInput,
  type SecretRequestStreamEvent,
  WS_METHODS,
  WsRpcError,
} from "@synara/contracts";
import { Effect, Stream } from "effect";

import { SecretRequestError, type SecretRequestServiceShape } from "./secrets/SecretRequestService";
import type { SecretValueRegistryShape } from "./secrets/secretValueRegistry";
import { requireOwnerRole } from "./wsOwnerOnly";

export interface SecretRequestRpcHandlerDeps {
  /** Undefined when the host does not run the service; every call is refused. */
  readonly secretRequests: SecretRequestServiceShape | undefined;
  readonly secretValues: SecretValueRegistryShape | undefined;
}

const unavailable = () => new WsRpcError({ message: "Secret requests are unavailable." });

/** Message only, never `cause`: the cause chain may have touched the value. */
const toSecretWsRpcError = (cause: unknown, fallbackMessage: string) =>
  cause instanceof WsRpcError
    ? cause
    : new WsRpcError({
        message: cause instanceof SecretRequestError ? cause.message : fallbackMessage,
      });

export function makeSecretRequestRpcHandlers({
  secretRequests,
  secretValues,
}: SecretRequestRpcHandlerDeps) {
  const ownerOnly = <A>(make: () => Effect.Effect<A, unknown>, fallbackMessage: string) =>
    requireOwnerRole.pipe(
      Effect.flatMap(make),
      Effect.mapError((cause) => toSecretWsRpcError(cause, fallbackMessage)),
    );

  return {
    [WS_METHODS.secretRequestFulfill]: (input: SecretRequestFulfillInput) =>
      ownerOnly(
        () =>
          Effect.gen(function* () {
            if (!secretRequests || !secretValues) return yield* unavailable();
            const { id } = input;
            const request = yield* secretRequests.get(id);
            if (!request) return yield* new SecretRequestError({ reason: "not-found", id });
            // Masked before the file exists; kept registered afterwards because
            // the agent can still echo the value once the file is gone.
            // ponytail: never unregistered, so values live for the process; drop on request end if that matters.
            yield* secretValues.register(input.value);
            yield* secretRequests
              .fulfill({ id, threadId: request.threadId, value: input.value })
              .pipe(Effect.onError(() => secretValues.unregister(input.value)));
          }),
        "Failed to fulfill secret request",
      ),
    [WS_METHODS.secretRequestCancel]: (input: SecretRequestCancelInput) =>
      ownerOnly(
        () =>
          Effect.gen(function* () {
            if (!secretRequests) return yield* unavailable();
            yield* secretRequests.cancel(input.id);
          }),
        "Failed to cancel secret request",
      ),
    /** Status only: requests and their updates never carry a value or path. */
    [WS_METHODS.subscribeSecretRequestEvents]: () =>
      Stream.unwrap(
        ownerOnly(
          () =>
            Effect.gen(function* () {
              if (!secretRequests) return yield* unavailable();
              const snapshot: SecretRequestStreamEvent = {
                type: "snapshot",
                requests: yield* secretRequests.list,
              };
              // ponytail: an update landing between list and subscribe is missed; subscribe-first needs the service to expose its PubSub.
              return Stream.concat(
                Stream.make(snapshot),
                secretRequests.changes.pipe(
                  Stream.map(
                    (request): SecretRequestStreamEvent => ({
                      type: "secretRequest.updated",
                      request,
                    }),
                  ),
                ),
              );
            }),
          "Secret request event stream failed",
        ),
      ),
  };
}
