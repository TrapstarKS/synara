// The secret-request RPC owner boundary (D4) and the value's absence from
// logs and errors. Every handler is iterated, so a new one is covered.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { SecretRequestId, ThreadId, WS_METHODS } from "@synara/contracts";
import { Effect, Exit, Layer, Logger, Stream } from "effect";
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
    const { registry } = makeSecretValueRegistry();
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
  it("client role cannot fulfill secret request", async () => {
    const { result } = await withHandlers((handlers, service) =>
      Effect.gen(function* () {
        const request = yield* service.create({
          threadId: ThreadId.makeUnsafe("thread-a"),
          label: "API key",
          reason: "deploy",
        });
        const fulfill = yield* Effect.exit(
          provideWsConnectionSession(
            handlers[WS_METHODS.secretRequestFulfill]({ id: request.id, value: FAKE_VALUE }),
            CLIENT_SESSION,
          ),
        );
        const cancel = yield* Effect.exit(
          provideWsConnectionSession(
            handlers[WS_METHODS.secretRequestCancel]({ id: request.id }),
            CLIENT_SESSION,
          ),
        );
        const subscribe = yield* Effect.exit(
          provideWsConnectionSession(
            Stream.runHead(handlers[WS_METHODS.subscribeSecretRequestEvents]()),
            CLIENT_SESSION,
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
          handlers[WS_METHODS.secretRequestFulfill]({ id: request.id, value: FAKE_VALUE }),
          OWNER_SESSION,
        ).pipe(Effect.exit);
        // A failing fulfill (unknown id) must not quote the value either.
        const missing = yield* provideWsConnectionSession(
          handlers[WS_METHODS.secretRequestFulfill]({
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
