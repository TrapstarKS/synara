// The secret-request RPC owner boundary (D4) and the value's absence from
// logs and errors. Every handler is iterated, so a new one is covered.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { SecretRequestId, ThreadId, WS_METHODS } from "@synara/contracts";
import { sealSecretRequestValue } from "@synara/shared/secretRequest";
import { Effect, Exit, Layer, Logger, Stream, Option } from "effect";
import { afterAll, describe, expect, it } from "vitest";

import { ServerConfig } from "./config";
import { SecretRequestService, SecretRequestServiceLive } from "./secrets/SecretRequestService";
import { makeSecretValueRegistry } from "./secrets/secretValueRegistry";
import { provideWsConnectionSession } from "./wsConnectionSessions";
import { makeSecretRequestRpcHandlers } from "./wsSecretRequestRpc";

// Fake value only; never a real secret.
const FAKE_VALUE = "fake-secret-value-for-tests";

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "synara-ws-secret-rpc-test-"));
afterAll(() => fs.rmSync(baseDir, { recursive: true, force: true }));

const serviceLayer = SecretRequestServiceLive.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  Layer.provide(NodeServices.layer),
);

const CLIENT_SESSION = {
  role: "client" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "paired-client" },
};
const PEER = { ...CLIENT_SESSION, role: "peer", peerActor: "human" } as const;
const OWNER_SESSION = {
  role: "owner" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "owner" },
};

/** Runs `body` with live handlers and every log line captured as text. */
const withHandlers = <A>(
  body: (
    handlers: ReturnType<typeof makeSecretRequestRpcHandlers>,
    service: typeof SecretRequestService.Service,
    scrub: (text: string) => string,
  ) => Effect.Effect<A, unknown>,
) => {
  const logs: string[] = [];
  const captureLogger = Logger.make((options) => {
    logs.push(Logger.formatSimple.log(options));
  });
  const program = Effect.gen(function* () {
    const service = yield* SecretRequestService;
    const { registry, clear } = makeSecretValueRegistry();
    yield* Effect.addFinalizer(() => Effect.sync(clear));
    const handlers = makeSecretRequestRpcHandlers({
      secretRequests: service,
      secretValues: registry,
    });
    return yield* body(handlers, service, registry.scrubKnownSecrets);
  }).pipe(
    Effect.provide(serviceLayer),
    Effect.scoped,
    Effect.provide(Logger.layer([captureLogger])),
  );
  return Effect.runPromise(program).then((result) => ({ result, logs }));
};

describe("secret request RPC handlers", () => {
  it.each([
    CLIENT_SESSION,
    { ...PEER, peerActor: "agent" as const },
    { ...PEER, peerActor: undefined },
  ])("denies the $role role with actor $peerActor", async (session) => {
    const { result } = await withHandlers((handlers, service) =>
      Effect.gen(function* () {
        const request = yield* service.create({
          threadId: ThreadId.makeUnsafe("thread-a"),
          label: "API key",
          reason: "deploy",
        });
        const fulfill = yield* Effect.exit(
          provideWsConnectionSession(
            handlers[WS_METHODS.secretRequestFulfill]({
              delivery: "file",
              id: request.id,
              value: FAKE_VALUE,
            }),
            session,
          ),
        );
        const cancel = yield* Effect.exit(
          provideWsConnectionSession(
            handlers[WS_METHODS.secretRequestCancel]({ id: request.id }),
            session,
          ),
        );
        const subscribe = yield* Effect.exit(
          provideWsConnectionSession(
            Stream.runHead(handlers[WS_METHODS.subscribeSecretRequestEvents]()),
            session,
          ),
        );
        return { fulfill, cancel, subscribe, after: yield* service.get(request.id) };
      }),
    );
    for (const exit of [result.fulfill, result.cancel, result.subscribe] as const) {
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("Owner authorization is required");
    }
    // Refused before any work: the request is untouched.
    expect(result.after?.status).toBe("pending");
  });

  it("accepts only sealed answers for the exact live peer request", async () => {
    const { result, logs } = await withHandlers((handlers, service, scrub) =>
      Effect.gen(function* () {
        const request = yield* service.create({
          threadId: ThreadId.makeUnsafe("thread-a"),
          label: "Token",
          reason: "deploy",
        });
        const snapshot = yield* provideWsConnectionSession(
          Stream.runHead(handlers[WS_METHODS.subscribeSecretRequestEvents]()),
          PEER,
        );
        const head = Option.getOrThrow(snapshot);
        if (head.type !== "snapshot") throw new Error("Missing snapshot");
        const peerRequest = head.requests[0]!;
        const sealed = yield* Effect.promise(() => sealSecretRequestValue(peerRequest, FAKE_VALUE));
        const send = (value: typeof sealed | string) =>
          provideWsConnectionSession(
            handlers[WS_METHODS.secretRequestFulfill]({ delivery: "file", id: request.id, value }),
            PEER,
          ).pipe(Effect.exit);
        const wrongThread = ThreadId.makeUnsafe("thread-b");
        const forged = yield* Effect.promise(() =>
          sealSecretRequestValue({ ...peerRequest, label: "Another prompt" }, FAKE_VALUE),
        );
        for (const value of [FAKE_VALUE, { ...sealed, threadId: wrongThread }, forged]) {
          const rejected = yield* send(value);
          expect(Exit.isFailure(rejected)).toBe(true);
          expect(JSON.stringify(rejected)).not.toContain(FAKE_VALUE);
        }
        for (const threadId of [undefined, wrongThread]) {
          const cancelled = yield* provideWsConnectionSession(
            handlers[WS_METHODS.secretRequestCancel]({ id: request.id, threadId }),
            PEER,
          ).pipe(Effect.exit);
          expect(Exit.isFailure(cancelled)).toBe(true);
        }
        expect((yield* service.get(request.id))?.status).toBe("pending");
        expect(Exit.isSuccess(yield* send(sealed))).toBe(true);
        expect(Exit.isFailure(yield* send(sealed))).toBe(true);
        expect(scrub(FAKE_VALUE)).toBe("[redacted]");
        expect((yield* service.get(request.id))?.status).toBe("fulfilled");
        return { head, sealed };
      }),
    );
    expect(JSON.stringify([result, logs])).not.toContain(FAKE_VALUE);
  });

  it("binds a paired approval to the exact check and never registers it as a file", async () => {
    await withHandlers((handlers, service, scrub) =>
      Effect.gen(function* () {
        let authorized = false;
        const request = yield* service.create({
          threadId: ThreadId.makeUnsafe("thread-check"),
          label: "API access",
          reason: "Check",
          target: "openai",
          onAuthorize: (value) => {
            authorized = value === FAKE_VALUE;
          },
        });
        const snapshot = yield* provideWsConnectionSession(
          Stream.runHead(handlers[WS_METHODS.subscribeSecretRequestEvents]()),
          PEER,
        );
        if (snapshot._tag !== "Some" || snapshot.value.type !== "snapshot")
          return yield* Effect.die("Expected snapshot");
        const peer = snapshot.value.requests.find((row) => row.id === request.id)!;
        const sealed = yield* Effect.promise(() => sealSecretRequestValue(peer, FAKE_VALUE));
        const changed = yield* Effect.promise(() =>
          sealSecretRequestValue({ ...peer, target: "github" }, FAKE_VALUE),
        );
        const send = (delivery: "file" | "secretRef", value: typeof sealed) =>
          provideWsConnectionSession(
            handlers[WS_METHODS.secretRequestFulfill]({ delivery, id: request.id, value }),
            PEER,
          ).pipe(Effect.exit);
        expect(Exit.isFailure(yield* send("file", sealed))).toBe(true);
        expect(Exit.isFailure(yield* send("secretRef", changed))).toBe(true);
        expect(authorized).toBe(false);
        expect(Exit.isSuccess(yield* send("secretRef", sealed))).toBe(true);
        expect(authorized).toBe(true);
        expect(scrub(FAKE_VALUE)).toBe(FAKE_VALUE);
        expect(service.filePathOf(request.id)).toBeUndefined();
        expect(Exit.isFailure(yield* send("secretRef", sealed))).toBe(true);
      }),
    );
  });

  it("does not lose a cancellation before a peer can pull its first update", async () => {
    await withHandlers((handlers, service) =>
      Effect.scoped(
        Effect.gen(function* () {
          const request = yield* service.create({
            threadId: ThreadId.makeUnsafe("thread-a"),
            label: "Token",
            reason: "deploy",
          });
          yield* provideWsConnectionSession(
            Effect.gen(function* () {
              const pull = yield* Stream.toPull(
                handlers[WS_METHODS.subscribeSecretRequestEvents](),
              );
              expect((yield* pull)[0].type).toBe("snapshot");
              yield* handlers[WS_METHODS.secretRequestCancel]({
                id: request.id,
                threadId: request.threadId,
              });
              expect((yield* pull)[0]).toMatchObject({
                type: "secretRequest.updated",
                request: { id: request.id, status: "cancelled" },
              });
            }),
            PEER,
          );
        }),
      ),
    );
  });

  it("fulfill payload absent from rpc log", async () => {
    const { result, logs } = await withHandlers((handlers, service, scrub) =>
      Effect.gen(function* () {
        const request = yield* service.create({
          threadId: ThreadId.makeUnsafe("thread-a"),
          label: "API key",
          reason: "deploy",
        });
        yield* Effect.logInfo("fulfilling", { id: request.id });
        const fulfilled = yield* provideWsConnectionSession(
          handlers[WS_METHODS.secretRequestFulfill]({
            delivery: "file",
            id: request.id,
            value: FAKE_VALUE,
          }),
          OWNER_SESSION,
        ).pipe(Effect.exit);
        // A failing fulfill (unknown id) must not quote the value either.
        const missing = yield* provideWsConnectionSession(
          handlers[WS_METHODS.secretRequestFulfill]({
            delivery: "file",
            id: SecretRequestId.makeUnsafe("missing"),
            value: FAKE_VALUE,
          }),
          OWNER_SESSION,
        ).pipe(Effect.exit);
        const events = yield* provideWsConnectionSession(
          Stream.runHead(handlers[WS_METHODS.subscribeSecretRequestEvents]()),
          OWNER_SESSION,
        );
        return {
          fulfilled,
          missing,
          events,
          status: (yield* service.get(request.id))?.status,
          scrubbed: scrub(`echo ${FAKE_VALUE}`),
        };
      }),
    );
    expect(Exit.isSuccess(result.fulfilled)).toBe(true);
    expect(result.status).toBe("fulfilled");
    expect(Exit.isFailure(result.missing)).toBe(true);
    // Registered for masking.
    expect(result.scrubbed).toBe("echo [redacted]");
    expect(logs.length).toBeGreaterThan(0);
    for (const text of [...logs, JSON.stringify(result.missing), JSON.stringify(result.events)]) {
      expect(text).not.toContain(FAKE_VALUE);
    }
  });
});
