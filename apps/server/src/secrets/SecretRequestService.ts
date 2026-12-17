import {
  type SecretCheckTarget,
  type SecretRequest,
  SecretRequestId,
  type ThreadId,
} from "@synara/contracts";
import {
  Clock,
  Data,
  Deferred,
  Effect,
  Layer,
  Option,
  PubSub,
  type Scope,
  ServiceMap,
  Stream,
} from "effect";

import { ServerConfig } from "../config";
import { SecretValueRegistry } from "./secretValueRegistry";
import { createTemporarySecretFiles, SECRET_FILE_TTL_MS } from "./TemporarySecretFiles";

export { SECRET_REQUESTS_DIRECTORY } from "./TemporarySecretFiles";

export const SECRET_REQUEST_TTL_MS = 10 * 60 * 1000;

export class SecretRequestError extends Data.TaggedError("SecretRequestError")<{
  readonly reason: "not-found" | "wrong-thread" | "not-pending" | "write-failed";
  readonly id: SecretRequestId;
}> {
  override get message() {
    return `Secret request ${this.id}: ${this.reason}`;
  }
}

export interface SecretRequestServiceShape {
  readonly create: (input: {
    readonly threadId: ThreadId;
    readonly label: string;
    readonly reason: string;
    readonly turnId?: string;
    readonly target?: SecretCheckTarget;
    readonly onAuthorize?: (value: string) => void;
  }) => Effect.Effect<SecretRequest>;
  readonly fulfill: (input: {
    readonly id: SecretRequestId;
    readonly threadId: ThreadId;
    readonly value: string;
  }) => Effect.Effect<
    { readonly request: SecretRequest; readonly path: string | undefined },
    SecretRequestError
  >;
  readonly cancel: (
    id: SecretRequestId,
    options?: { readonly pendingOnly?: boolean },
  ) => Effect.Effect<SecretRequest, SecretRequestError>;
  readonly filePathOf: (id: SecretRequestId) => string | undefined;
  readonly endTurn: (threadId: ThreadId, matches?: (id: string) => boolean) => Effect.Effect<void>;
  readonly get: (id: SecretRequestId) => Effect.Effect<SecretRequest | undefined>;
  readonly list: Effect.Effect<ReadonlyArray<SecretRequest>>;
  /** Subscribe before reading a snapshot or creating a request. Never carries a value or path. */
  readonly subscribeChanges: Effect.Effect<Stream.Stream<SecretRequest>, never, Scope.Scope>;
}

export class SecretRequestService extends ServiceMap.Service<
  SecretRequestService,
  SecretRequestServiceShape
>()("synara/secrets/SecretRequestService") {}

export const SecretRequestServiceLive = Layer.effect(
  SecretRequestService,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const registry = Option.getOrUndefined(yield* Effect.serviceOption(SecretValueRegistry));
    const files = yield* Effect.acquireRelease(
      Effect.promise(() =>
        createTemporarySecretFiles(
          config.stateDir,
          registry
            ? (value, remainingMs) => {
                registry.maskFile(value, remainingMs);
              }
            : undefined,
        ),
      ),
      (files) => Effect.promise(() => files.close()),
    );

    const scope = yield* Effect.scope;
    const pubsub = yield* PubSub.unbounded<SecretRequest>();
    const requests = new Map<SecretRequestId, SecretRequest>();
    const turns = new WeakMap<SecretRequest, string>();
    const paths = new Map<SecretRequestId, string>();
    const authorizations = new Map<SecretRequestId, (value: string) => void>();

    const clock = yield* Clock.Clock;
    const expired = (request: SecretRequest) =>
      clock.currentTimeMillisUnsafe() >= Date.parse(request.expiresAt);

    const writes = new Map<
      SecretRequestId,
      { controller: AbortController; done: Deferred.Deferred<void> }
    >();
    const finish = (id: SecretRequestId, status: "cancelled" | "expired", pendingOnly = false) =>
      Effect.gen(function* () {
        const request = requests.get(id);
        if (!request || (pendingOnly && request.status !== "pending")) return;
        requests.delete(id);
        authorizations.delete(id);
        const writing = writes.get(id);
        if (writing) {
          writing.controller.abort();
          yield* Deferred.await(writing.done);
        }
        const filePath = paths.get(id);
        if (filePath) {
          paths.delete(id);
          yield* Effect.tryPromise(() => files.remove(filePath)).pipe(
            Effect.catch(() => Effect.logWarning("Temporary secret cleanup failed.")),
          );
        }
        const finished: SecretRequest = { ...request, status };
        yield* PubSub.publish(pubsub, finished);
        return finished;
      }).pipe(Effect.uninterruptible);

    const cancelPending = (threadId?: ThreadId, matches?: (id: string) => boolean) =>
      Effect.suspend(() =>
        Effect.forEach(
          [...requests.values()].filter(
            (request) =>
              request.status === "pending" &&
              (threadId === undefined || request.threadId === threadId) &&
              (!matches || matches(turns.get(request) ?? "")),
          ),
          (request) => finish(request.id, "cancelled", true),
          { discard: true },
        ),
      );

    yield* Effect.addFinalizer(() => cancelPending());

    const create: SecretRequestServiceShape["create"] = (input) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const request: SecretRequest = {
          id: SecretRequestId.makeUnsafe(crypto.randomUUID()),
          threadId: input.threadId,
          label: input.label,
          reason: input.reason,
          ...(input.target ? { target: input.target } : {}),
          expiresAt: new Date(now + SECRET_REQUEST_TTL_MS).toISOString(),
          status: "pending",
        };
        requests.set(request.id, request);
        if (input.turnId) turns.set(request, input.turnId);
        if (input.target && input.onAuthorize) authorizations.set(request.id, input.onAuthorize);
        yield* PubSub.publish(pubsub, request);
        yield* Effect.sleep(SECRET_REQUEST_TTL_MS).pipe(
          Effect.andThen(finish(request.id, "expired", true)),
          Effect.forkIn(scope),
        );
        return request;
      });

    const fulfill: SecretRequestServiceShape["fulfill"] = (input) =>
      Effect.gen(function* () {
        const { id, threadId, value } = input;
        const request = requests.get(id);
        if (!request) return yield* new SecretRequestError({ reason: "not-found", id });
        if (request.threadId !== threadId) {
          return yield* new SecretRequestError({ reason: "wrong-thread", id });
        }
        if (request.status !== "pending" || writes.has(id)) {
          return yield* new SecretRequestError({ reason: "not-pending", id });
        }
        if (expired(request)) {
          yield* finish(id, "expired");
          return yield* new SecretRequestError({ reason: "not-pending", id });
        }

        if (request.target) {
          const authorize = authorizations.get(id);
          if (!authorize) return yield* new SecretRequestError({ reason: "write-failed", id });
          try {
            authorize(value);
          } catch {
            return yield* new SecretRequestError({ reason: "write-failed", id });
          }
          authorizations.delete(id);
          requests.delete(id);
          const fulfilled: SecretRequest = { ...request, status: "fulfilled" };
          yield* PubSub.publish(pubsub, fulfilled);
          return { request: fulfilled, path: undefined };
        }

        const expiresAt = clock.currentTimeMillisUnsafe() + SECRET_FILE_TTL_MS;
        const controller = new AbortController();
        const done = Deferred.makeUnsafe<void>();
        writes.set(id, { controller, done });
        const result = yield* Effect.result(
          Effect.tryPromise({
            try: () => files.write({ value, signal: controller.signal }),
            catch: () => new SecretRequestError({ reason: "write-failed", id }),
          }),
        );
        if (result._tag === "Success") paths.set(id, result.success);
        writes.delete(id);
        Deferred.doneUnsafe(done, Effect.void);
        // The expiry timer may still be queued when the write completes.
        if (requests.get(id) !== request || expired(request)) {
          yield* finish(id, "expired");
          return yield* new SecretRequestError({ reason: "not-pending", id });
        }
        if (result._tag === "Failure") return yield* result.failure;
        const fulfilled: SecretRequest = {
          ...request,
          status: "fulfilled",
          expiresAt: new Date(expiresAt).toISOString(),
        };
        requests.set(id, fulfilled);
        yield* PubSub.publish(pubsub, fulfilled);
        yield* Effect.sleep(Math.max(0, expiresAt - clock.currentTimeMillisUnsafe())).pipe(
          Effect.andThen(finish(id, "expired")),
          Effect.interruptible,
          Effect.forkIn(scope),
        );
        return { request: fulfilled, path: result.success };
      }).pipe(Effect.uninterruptible);

    const cancel: SecretRequestServiceShape["cancel"] = (id, options) =>
      finish(id, "cancelled", options?.pendingOnly).pipe(
        Effect.flatMap((request) =>
          request
            ? Effect.succeed(request)
            : Effect.fail(
                new SecretRequestError({
                  reason: requests.has(id) ? "not-pending" : "not-found",
                  id,
                }),
              ),
        ),
      );

    return {
      create,
      fulfill,
      cancel,
      filePathOf: (id) => {
        const request = requests.get(id);
        return request?.status === "fulfilled" && !expired(request) ? paths.get(id) : undefined;
      },
      endTurn: cancelPending,
      get: (id) => Effect.sync(() => requests.get(id)),
      list: Effect.sync(() => [...requests.values()]),
      subscribeChanges: PubSub.subscribe(pubsub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
    };
  }),
);
