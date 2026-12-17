import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { SecretRequestId, ThreadId } from "@synara/contracts";
import { Clock, Effect, Fiber, Layer, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterAll, afterEach, describe, expect, vi } from "vitest";

import { ServerConfig } from "../config";
import { makeSecretValueRegistry, SecretValueRegistry } from "./secretValueRegistry";
import {
  SECRET_REQUESTS_DIRECTORY,
  SecretRequestService,
  SecretRequestServiceLive,
} from "./SecretRequestService";

// Fake value only; never a real secret.
const FAKE_VALUE = "fake-secret-value";
const threadA = ThreadId.makeUnsafe("thread-a");
const threadB = ThreadId.makeUnsafe("thread-b");

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "synara-secret-requests-test-"));
afterAll(() => fs.rmSync(baseDir, { recursive: true, force: true }));

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(secretsDir, { recursive: true, force: true });
});

function interceptWrite(beforeWrite: (handle: fs.promises.FileHandle) => Promise<void>) {
  const openFile = fs.promises.open.bind(fs.promises);
  vi.spyOn(fs.promises, "open").mockImplementationOnce(async (file, flags, mode) => {
    const handle = await openFile(file, flags, mode);
    const write = handle.writeFile.bind(handle);
    vi.spyOn(handle, "writeFile").mockImplementationOnce(async (data, options) => {
      await beforeWrite(handle);
      return write(data, options);
    });
    return handle;
  });
}

const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
  Layer.provide(NodeServices.layer),
);
const secretsDir = path.join(baseDir, "userdata", SECRET_REQUESTS_DIRECTORY);

const run = <A, E>(effect: Effect.Effect<A, E, SecretRequestService | Scope.Scope>) =>
  effect.pipe(Effect.provide(SecretRequestServiceLive), Effect.provide(configLayer), Effect.scoped);

const open = (threadId = threadA) =>
  Effect.gen(function* () {
    const service = yield* SecretRequestService;
    return yield* service.create({ threadId, label: "API key", reason: "deploy" });
  });

describe("SecretRequestService", () => {
  it.effect("writes the fulfilled value to a 0600 file and keeps it out of the stream", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const changes = yield* service.subscribeChanges;
        const request = yield* open();
        const result = yield* service.fulfill({
          id: request.id,
          threadId: threadA,
          value: FAKE_VALUE,
        });

        if (!result.path) throw new Error("Expected a private file");
        expect(path.dirname(result.path)).toBe(secretsDir);
        expect(service.filePathOf(request.id)).toBe(result.path);
        expect(fs.readFileSync(result.path, "utf8")).toBe(FAKE_VALUE);
        if (process.platform !== "win32") {
          expect(fs.statSync(result.path).mode & 0o777).toBe(0o600);
        }
        expect(result.request.status).toBe("fulfilled");
        const events = yield* changes.pipe(Stream.take(2), Stream.runCollect);
        expect(events).toEqual([request, result.request]);
        expect(JSON.stringify(events)).not.toContain(FAKE_VALUE);
        expect(JSON.stringify(events)).not.toContain(result.path);
        expect(JSON.stringify(yield* service.list)).not.toContain(FAKE_VALUE);
      }),
    ),
  );

  it.effect("admits a single writer and rejects a stale pending-only cancel", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const { id, threadId } = yield* open();
        const staleCancel = service.cancel(id, { pendingOnly: true });
        const [first, second] = yield* Effect.all(
          [FAKE_VALUE, "second-value"].map((value) =>
            service.fulfill({ id, threadId, value }).pipe(Effect.result),
          ),
          { concurrency: "unbounded" },
        );
        const winner = first?._tag === "Success" ? first : second;
        const loser = first?._tag === "Success" ? second : first;
        expect(loser).toMatchObject({ _tag: "Failure", failure: { reason: "not-pending" } });
        expect((yield* Effect.flip(staleCancel)).reason).toBe("not-pending");
        expect(winner?._tag).toBe("Success");
        const filePath = service.filePathOf(id);
        if (!filePath) throw new Error("Expected a private file");
        expect(fs.readFileSync(filePath, "utf8")).toBe(
          first?._tag === "Success" ? FAKE_VALUE : "second-value",
        );
        yield* service.cancel(id);
        expect(fs.existsSync(filePath)).toBe(false);
        expect(service.filePathOf(id)).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "waits for a cancelled write to close and removes it without publishing fulfillment",
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* SecretRequestService;
          const { id, threadId } = yield* open();
          const started = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          interceptWrite(async () => {
            started.resolve();
            await resume.promise;
          });
          const changes = yield* service.subscribeChanges;
          const writer = yield* service
            .fulfill({ id, threadId, value: FAKE_VALUE })
            .pipe(Effect.result, Effect.forkChild);
          yield* Effect.promise(() => started.promise);
          const cancel = yield* service.cancel(id).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          resume.resolve();
          expect((yield* Fiber.join(cancel)).status).toBe("cancelled");
          expect(fs.existsSync(secretsDir) ? fs.readdirSync(secretsDir) : []).toEqual([]);
          expect(yield* Fiber.join(writer)).toMatchObject({
            _tag: "Failure",
            failure: { reason: "not-pending" },
          });
          expect(
            (yield* changes.pipe(Stream.take(1), Stream.runCollect)).map((event) => event.status),
          ).toEqual(["cancelled"]);
          expect(yield* service.get(id)).toBeUndefined();
        }),
      ),
  );

  it.effect.each(["before", "during"] as const)(
    "rejects expiry %s the write even if the timer has not run",
    (when) =>
      run(
        Effect.gen(function* () {
          const service = yield* SecretRequestService;
          const { id, threadId, expiresAt } = yield* open();
          const clock = yield* Clock.Clock;
          const expire = () =>
            vi.spyOn(clock, "currentTimeMillisUnsafe").mockReturnValue(Date.parse(expiresAt));
          if (when === "before") expire();
          else
            interceptWrite(async () => {
              expire();
            });
          const changes = yield* service.subscribeChanges;
          const error = yield* service
            .fulfill({ id, threadId, value: FAKE_VALUE })
            .pipe(Effect.flip);
          expect(error.reason).toBe("not-pending");
          expect(
            (yield* changes.pipe(Stream.take(1), Stream.runCollect)).map((event) => event.status),
          ).toEqual(["expired"]);
          expect(fs.existsSync(secretsDir) ? fs.readdirSync(secretsDir) : []).toEqual([]);
          expect(yield* service.get(id)).toBeUndefined();
        }),
      ),
  );

  it.effect("removes partial writes, sanitizes I/O errors and allows a retry", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const { id, threadId } = yield* open();
        interceptWrite(async (handle) => {
          await handle.write("partial");
          throw new Error(FAKE_VALUE);
        });
        const answer = service.fulfill({ id, threadId, value: FAKE_VALUE });
        const error = yield* Effect.flip(answer);
        expect(error.reason).toBe("write-failed");
        expect(String(error)).not.toContain(FAKE_VALUE);
        expect(JSON.stringify(error)).not.toContain(FAKE_VALUE);
        expect(fs.existsSync(secretsDir) ? fs.readdirSync(secretsDir) : []).toEqual([]);
        expect((yield* service.get(id))?.status).toBe("pending");
        expect(fs.readFileSync((yield* answer).path!, "utf8")).toBe(FAKE_VALUE);
      }),
    ),
  );

  it.effect("grants one private check without writing or publishing the value or callback", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const changes = yield* service.subscribeChanges;
        const onAuthorize = vi.fn();
        const request = yield* service.create({
          threadId: threadA,
          label: "API key",
          reason: "Verify access",
          target: "github",
          onAuthorize,
        });
        expect(request).not.toHaveProperty("onAuthorize");
        const answer = service.fulfill({ id: request.id, threadId: threadA, value: FAKE_VALUE });
        const result = yield* answer;
        expect(result.path).toBeUndefined();
        expect(result.request).toEqual({ ...request, status: "fulfilled" });
        expect(service.filePathOf(request.id)).toBeUndefined();
        expect((yield* Effect.flip(answer)).reason).toBe("not-found");
        expect(onAuthorize).toHaveBeenCalledExactlyOnceWith(FAKE_VALUE);
        const events = yield* changes.pipe(Stream.take(2), Stream.runCollect);
        expect(events).toEqual([request, result.request]);
        expect(JSON.stringify(events)).not.toContain(FAKE_VALUE);
        expect(fs.existsSync(secretsDir)).toBe(false);
      }),
    ),
  );

  it.effect("keeps a failed private check pending without falling back to a file", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const input = {
          threadId: threadA,
          label: "API key",
          reason: "Verify access",
          target: "github" as const,
        };
        const missing = yield* service.create(input);
        const onAuthorize = vi.fn().mockImplementationOnce(() => {
          throw new Error(FAKE_VALUE);
        });
        const retry = yield* service.create({ ...input, onAuthorize });
        const changes = yield* service.subscribeChanges;
        const answer = (id: SecretRequestId) =>
          service.fulfill({ id, threadId: threadA, value: FAKE_VALUE });
        for (const request of [missing, retry]) {
          const error = yield* Effect.flip(answer(request.id));
          expect(error.reason).toBe("write-failed");
          expect(String(error)).not.toContain(FAKE_VALUE);
          expect(yield* service.get(request.id)).toBe(request);
        }
        const result = yield* answer(retry.id);
        expect(result.path).toBeUndefined();
        expect(yield* changes.pipe(Stream.take(1), Stream.runCollect)).toEqual([result.request]);
        expect(fs.existsSync(secretsDir)).toBe(false);
      }),
    ),
  );

  it.effect(
    "expires a pending request at ten minutes and its sibling file 24 hours after approval",
    () =>
      run(
        Effect.gen(function* () {
          const service = yield* SecretRequestService;
          const pending = yield* open();
          const fulfilled = yield* open();
          yield* TestClock.adjust("9 minutes");
          const { path: filePath, request } = yield* service.fulfill({
            id: fulfilled.id,
            threadId: threadA,
            value: FAKE_VALUE,
          });
          if (!filePath) throw new Error("Expected a private file");
          expect(Date.parse(request.expiresAt)).toBe(
            (yield* Clock.currentTimeMillis) + 24 * 60 * 60_000,
          );
          const expired = (yield* service.subscribeChanges).pipe(
            Stream.filter((request) => request.status === "expired"),
            Stream.take(2),
            Stream.runCollect,
          );
          yield* TestClock.adjust("1 minute");
          expect(yield* service.get(pending.id)).toBeUndefined();
          expect(service.filePathOf(fulfilled.id)).toBe(filePath);
          expect(fs.existsSync(filePath)).toBe(true);
          yield* TestClock.adjust("1438 minutes");
          expect(fs.existsSync(filePath)).toBe(true);
          yield* TestClock.adjust("1 minute");
          expect((yield* expired).map((request) => request.id)).toEqual([pending.id, fulfilled.id]);
          expect(fs.existsSync(filePath)).toBe(false);
          expect(service.filePathOf(fulfilled.id)).toBeUndefined();
          expect(yield* service.list).toEqual([]);
        }),
      ),
  );

  it.effect("cancels only pending requests at turn end and restores masking across shutdown", () =>
    Effect.gen(function* () {
      const filePath = yield* run(
        Effect.gen(function* () {
          const service = yield* SecretRequestService;
          const first = yield* open();
          const pending = yield* open();
          const other = yield* open(threadB);
          const result = yield* service.fulfill({
            id: first.id,
            threadId: threadA,
            value: FAKE_VALUE,
          });
          if (!result.path) throw new Error("Expected a private file");
          yield* service.endTurn(threadA);
          expect(yield* service.get(pending.id)).toBeUndefined();
          expect((yield* service.get(other.id))?.status).toBe("pending");
          expect(service.filePathOf(first.id)).toBe(result.path);
          return result.path;
        }),
      );
      expect(fs.readFileSync(filePath, "utf8")).toBe(FAKE_VALUE);
      const { registry, clear } = makeSecretValueRegistry();
      try {
        yield* run(SecretRequestService.asEffect()).pipe(
          Effect.provideService(SecretValueRegistry, registry),
        );
        expect(registry.scrubKnownSecrets(FAKE_VALUE)).toBe("[redacted]");
        expect(fs.readFileSync(filePath, "utf8")).toBe(FAKE_VALUE);
      } finally {
        clear();
      }
    }),
  );

  it.effect("leaves a newer turn's pending request alone on a late stop", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const request = { threadId: threadA, label: "Token", reason: "Test" };
        const previous = yield* service.create({ ...request, turnId: "previous" });
        const current = yield* service.create({ ...request, turnId: "current" });
        yield* service.endTurn(threadA, (id) => id === "previous");
        expect(yield* service.get(previous.id)).toBeUndefined();
        expect(yield* service.get(current.id)).toEqual(current);
      }),
    ),
  );

  it.effect("rejects a fulfill from another thread or for an unknown request", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const request = yield* open();
        const wrongThread = yield* service
          .fulfill({ id: request.id, threadId: threadB, value: FAKE_VALUE })
          .pipe(Effect.flip);
        expect(wrongThread.reason).toBe("wrong-thread");
        expect(fs.existsSync(secretsDir)).toBe(false);

        const unknown = yield* service
          .fulfill({
            id: SecretRequestId.makeUnsafe("missing"),
            threadId: threadA,
            value: FAKE_VALUE,
          })
          .pipe(Effect.flip);
        expect(unknown.reason).toBe("not-found");
      }),
    ),
  );

  it.effect("sweeps legacy UUID files at boot without disturbing unrelated files", () =>
    Effect.gen(function* () {
      fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(secretsDir, "keep"), "unrelated");
      const orphan = path.join(secretsDir, crypto.randomUUID());
      fs.writeFileSync(orphan, FAKE_VALUE);
      yield* run(SecretRequestService.asEffect());
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.readdirSync(secretsDir)).toEqual(["keep"]);
    }),
  );
});
