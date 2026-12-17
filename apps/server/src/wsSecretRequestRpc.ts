import {
  type SecretRequest,
  type SecretRequestCancelInput,
  type SecretRequestFulfillInput,
  type SecretRequestStreamEvent,
  WS_METHODS,
  WS_PEER_ACTOR_HUMAN,
  WsRpcError,
} from "@synara/contracts";
import { generatePairingKeyPair, type PairingKeyPair } from "@synara/shared/hostSecrets";
import { openSecretRequestValue } from "@synara/shared/secretRequest";
import { Effect, Stream } from "effect";

import type { SecretRequestServiceShape } from "./secrets/SecretRequestService";
import { SECRET_FILE_TTL_MS } from "./secrets/TemporarySecretFiles";
import type { SecretValueRegistryShape } from "./secrets/secretValueRegistry";
import { CurrentWsPeerActor, CurrentWsSessionRole } from "./wsConnectionSessions";
import { requireOwnerRole } from "./wsOwnerOnly";

export interface SecretRequestRpcHandlerDeps {
  readonly secretRequests: SecretRequestServiceShape | undefined;
  readonly secretValues: SecretValueRegistryShape | undefined;
}

const unavailable = () => new WsRpcError({ message: "Secret request unavailable." });

// Check the authenticated connection again here. Never accept a role from a payload.
const authorize = Effect.gen(function* () {
  if (
    (yield* CurrentWsSessionRole) === "peer" &&
    (yield* CurrentWsPeerActor) === WS_PEER_ACTOR_HUMAN
  )
    return "peer" as const;
  yield* requireOwnerRole;
  return "owner" as const;
});

// Never attach a cause. Both crypto and file errors can carry sensitive data.
function publicError(cause: unknown) {
  return cause instanceof WsRpcError ? cause : unavailable();
}

export function makeSecretRequestRpcHandlers({
  secretRequests,
  secretValues,
}: SecretRequestRpcHandlerDeps) {
  // The service keeps the same immutable pending object until it settles. A
  // reconnect gets the same public key, and no completed request pins a key.
  const keys = new WeakMap<SecretRequest, Promise<PairingKeyPair>>();
  const forPeer = (request: SecretRequest) =>
    Effect.tryPromise(async () => {
      if (request.status !== "pending") return request;
      let pair = keys.get(request);
      if (!pair) {
        pair = generatePairingKeyPair();
        keys.set(request, pair);
      }
      return { ...request, recipientPublicJwk: (await pair).publicJwk };
    }).pipe(Effect.mapError(publicError));

  return {
    [WS_METHODS.secretRequestFulfill]: (input: SecretRequestFulfillInput) =>
      Effect.gen(function* () {
        const role = yield* authorize;
        if (!secretRequests || !secretValues) return yield* unavailable();
        const { id, value: payload } = input;
        const request = yield* secretRequests.get(id);
        if (
          request?.status !== "pending" ||
          input.delivery !== (request.target ? "secretRef" : "file")
        )
          return yield* unavailable();
        let value: string;
        if (role === "peer") {
          const pair = keys.get(request);
          if (!pair || typeof payload === "string") return yield* unavailable();
          value = yield* Effect.tryPromise(async () =>
            openSecretRequestValue(request, payload, (await pair).privateKey),
          );
        } else {
          if (typeof payload !== "string") return yield* unavailable();
          value = payload;
        }
        if (request.target) {
          // A one-use reference stays in memory only. Never copy it to the file mask registry.
          yield* secretRequests.fulfill({ id, threadId: request.threadId, value });
          return;
        }
        // Roll back just this registration if another owner won the race.
        yield* Effect.uninterruptible(
          Effect.suspend(() => {
            const release = secretValues.maskFile(value, SECRET_FILE_TTL_MS);
            return secretRequests
              .fulfill({ id, threadId: request.threadId, value })
              .pipe(Effect.onError(() => Effect.sync(release)));
          }),
        );
      }).pipe(Effect.mapError(publicError)),
    [WS_METHODS.secretRequestCancel]: (input: SecretRequestCancelInput) =>
      Effect.gen(function* () {
        const role = yield* authorize;
        if (!secretRequests) return yield* unavailable();
        const request = yield* secretRequests.get(input.id);
        if (
          request?.status !== "pending" ||
          (role === "peer" && input.threadId !== request.threadId)
        )
          return yield* unavailable();
        yield* secretRequests.cancel(input.id, { pendingOnly: true });
      }).pipe(Effect.mapError(publicError)),
    [WS_METHODS.subscribeSecretRequestEvents]: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const role = yield* authorize;
          if (!secretRequests) return yield* unavailable();
          const project =
            role === "peer" ? forPeer : (request: SecretRequest) => Effect.succeed(request);
          // Listen before reading so an answer during the snapshot can't leave a stale card.
          const changes = yield* secretRequests.subscribeChanges;
          const pending = (yield* secretRequests.list).filter(
            (request) => request.status === "pending",
          );
          const snapshot: SecretRequestStreamEvent = {
            type: "snapshot",
            requests: yield* Effect.forEach(pending, project),
          };
          return Stream.concat(
            Stream.make(snapshot),
            changes.pipe(
              Stream.mapEffect(project),
              Stream.map(
                (request): SecretRequestStreamEvent => ({ type: "secretRequest.updated", request }),
              ),
            ),
          );
        }),
      ),
  };
}
