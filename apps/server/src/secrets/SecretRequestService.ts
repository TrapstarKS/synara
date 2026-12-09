import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";

import { type SecretRequest, SecretRequestId, type ThreadId } from "@synara/contracts";
import { Clock, Data, Effect, Layer, PubSub, ServiceMap, Stream } from "effect";

import { ServerConfig } from "../config";
import {
  ensurePrivateDirectorySync,
  PRIVATE_FILE_MODE,
  supportsPosixPermissions,
} from "../privatePathPermissions";

// Holds agent secret requests (#144) in memory only and hands a fulfilled value
// to the agent as a temporary file. Neither the value nor the file contents ever
// reach SQLite, orchestration events, logs, or the change stream.
//
// Windows: there are no POSIX modes. The file lives inside the server state
// directory, which is the privacy boundary on that platform (as for the rest of
// the private state tree); no per-file ACL is applied.

/** D3: a request (and any file it produced) lives at most this long. */
export const SECRET_REQUEST_TTL_MS = 10 * 60 * 1000;
export const SECRET_REQUESTS_DIRECTORY = "secret-requests";

export class SecretRequestError extends Data.TaggedError("SecretRequestError")<{
  readonly reason: "not-found" | "wrong-thread" | "not-pending";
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
  }) => Effect.Effect<SecretRequest>;
  /** Writes the value to a 0600 file and returns its path. */
  readonly fulfill: (input: {
    readonly id: SecretRequestId;
    readonly threadId: ThreadId;
    readonly value: string;
  }) => Effect.Effect<
    { readonly request: SecretRequest; readonly path: string },
    SecretRequestError
  >;
  readonly cancel: (id: SecretRequestId) => Effect.Effect<SecretRequest, SecretRequestError>;
  /** End of turn: cancels the thread's requests and deletes their files. */
  readonly endTurn: (threadId: ThreadId) => Effect.Effect<void>;
  readonly get: (id: SecretRequestId) => Effect.Effect<SecretRequest | undefined>;
  readonly list: Effect.Effect<ReadonlyArray<SecretRequest>>;
  /** Every status change. Never carries a value or file path. */
  readonly changes: Stream.Stream<SecretRequest>;
}

export class SecretRequestService extends ServiceMap.Service<
  SecretRequestService,
  SecretRequestServiceShape
>()("synara/secrets/SecretRequestService") {}

const removeFile = (filePath: string) => Effect.promise(() => fs.rm(filePath, { force: true }));

const writePrivateValue = (filePath: string, value: string) =>
  Effect.promise(async () => {
    const buffer = Buffer.from(value, "utf8");
    try {
      // O_EXCL + O_NOFOLLOW: never reuse or follow a pre-existing entry.
      const handle = await fs.open(
        filePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
        PRIVATE_FILE_MODE,
      );
      try {
        // The open mode is umask-filtered; pin it exactly.
        if (supportsPosixPermissions()) await handle.chmod(PRIVATE_FILE_MODE);
        await handle.write(buffer);
      } finally {
        await handle.close();
      }
    } finally {
      buffer.fill(0);
    }
  });

export const SecretRequestServiceLive = Layer.effect(
  SecretRequestService,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const directory = path.join(config.stateDir, SECRET_REQUESTS_DIRECTORY);
    // Boot: any file left here belongs to a previous process; delete it.
    yield* Effect.promise(() => fs.rm(directory, { recursive: true, force: true }));
    yield* Effect.sync(() => ensurePrivateDirectorySync(directory));

    const scope = yield* Effect.scope;
    const pubsub = yield* PubSub.unbounded<SecretRequest>();
    const requests = new Map<SecretRequestId, SecretRequest>();
    const filePathOf = (id: SecretRequestId) => path.join(directory, id);

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        const ids = [...requests.keys()];
        requests.clear();
        return Effect.forEach(ids, (id) => removeFile(filePathOf(id)), { discard: true });
      }),
    );

    /** Removes the request and its file, then publishes the final status. */
    const finish = (request: SecretRequest, status: "cancelled" | "expired") =>
      Effect.gen(function* () {
        requests.delete(request.id);
        yield* removeFile(filePathOf(request.id));
        const finished: SecretRequest = { ...request, status };
        yield* PubSub.publish(pubsub, finished);
        return finished;
      });

    const lookup = (id: SecretRequestId): Effect.Effect<SecretRequest, SecretRequestError> => {
      const request = requests.get(id);
      return request
        ? Effect.succeed(request)
        : Effect.fail(new SecretRequestError({ reason: "not-found", id }));
    };

    const create: SecretRequestServiceShape["create"] = (input) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const request: SecretRequest = {
          id: SecretRequestId.makeUnsafe(crypto.randomUUID()),
          threadId: input.threadId,
          label: input.label,
          reason: input.reason,
          expiresAt: new Date(now + SECRET_REQUEST_TTL_MS).toISOString(),
          status: "pending",
        };
        requests.set(request.id, request);
        yield* PubSub.publish(pubsub, request);
        yield* Effect.sleep(SECRET_REQUEST_TTL_MS).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const current = requests.get(request.id);
              return current ? finish(current, "expired") : Effect.void;
            }),
          ),
          Effect.forkIn(scope),
        );
        return request;
      });

    const fulfill: SecretRequestServiceShape["fulfill"] = (input) =>
      Effect.gen(function* () {
        const request = yield* lookup(input.id);
        if (request.threadId !== input.threadId) {
          return yield* new SecretRequestError({ reason: "wrong-thread", id: input.id });
        }
        if (request.status !== "pending") {
          return yield* new SecretRequestError({ reason: "not-pending", id: input.id });
        }
        const filePath = filePathOf(request.id);
        yield* writePrivateValue(filePath, input.value);
        // Cancelled or expired while the file was being written.
        if (requests.get(request.id) !== request) {
          yield* removeFile(filePath);
          return yield* new SecretRequestError({ reason: "not-pending", id: input.id });
        }
        const fulfilled: SecretRequest = { ...request, status: "fulfilled" };
        requests.set(request.id, fulfilled);
        yield* PubSub.publish(pubsub, fulfilled);
        return { request: fulfilled, path: filePath };
      });

    const cancel: SecretRequestServiceShape["cancel"] = (id) =>
      lookup(id).pipe(Effect.flatMap((request) => finish(request, "cancelled")));

    const endTurn: SecretRequestServiceShape["endTurn"] = (threadId) =>
      Effect.forEach(
        [...requests.values()].filter((request) => request.threadId === threadId),
        (request) => finish(request, "cancelled"),
        { discard: true },
      );

    return {
      create,
      fulfill,
      cancel,
      endTurn,
      get: (id) => Effect.sync(() => requests.get(id)),
      list: Effect.sync(() => [...requests.values()]),
      changes: Stream.fromPubSub(pubsub),
    };
  }),
);
