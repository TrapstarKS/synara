import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { SecretRequestId, ThreadId } from "@synara/contracts";
import { Effect, Fiber, Layer, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterAll, describe, expect } from "vitest";

import { ServerConfig } from "../config";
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

const configLayer = ServerConfig.layerTest(process.cwd(), baseDir).pipe(
  Layer.provide(NodeServices.layer),
);
const secretsDir = path.join(baseDir, "userdata", SECRET_REQUESTS_DIRECTORY);

const run = <A, E>(effect: Effect.Effect<A, E, SecretRequestService>) =>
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
        const request = yield* open();
        const result = yield* service.fulfill({
          id: request.id,
          threadId: threadA,
          value: FAKE_VALUE,
        });

        expect(result.path).toBe(path.join(secretsDir, request.id));
        expect(fs.readFileSync(result.path, "utf8")).toBe(FAKE_VALUE);
        if (process.platform !== "win32") {
          expect(fs.statSync(result.path).mode & 0o777).toBe(0o600);
        }
        expect(result.request.status).toBe("fulfilled");
        expect(JSON.stringify(yield* service.list)).not.toContain(FAKE_VALUE);
      }),
    ),
  );

  it.effect("deletes the file when the TTL elapses", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const pending = yield* open();
        const fulfilled = yield* open();
        const { path: filePath } = yield* service.fulfill({
          id: fulfilled.id,
          threadId: threadA,
          value: FAKE_VALUE,
        });

        const expired = yield* service.changes.pipe(
          Stream.filter((request) => request.status === "expired"),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        yield* TestClock.adjust("9 minutes");
        expect(fs.existsSync(filePath)).toBe(true);
        yield* TestClock.adjust("1 minute");

        expect(new Set((yield* Fiber.join(expired)).map((request) => request.id))).toEqual(
          new Set([pending.id, fulfilled.id]),
        );
        expect(fs.existsSync(filePath)).toBe(false);
        expect(yield* service.list).toEqual([]);
      }),
    ),
  );

  it.effect("deletes the file on cancel and at the end of the turn", () =>
    run(
      Effect.gen(function* () {
        const service = yield* SecretRequestService;
        const first = yield* open();
        const second = yield* open();
        const other = yield* open(threadB);
        const a = yield* service.fulfill({ id: first.id, threadId: threadA, value: FAKE_VALUE });
        const b = yield* service.fulfill({ id: second.id, threadId: threadA, value: FAKE_VALUE });

        yield* service.cancel(first.id);
        expect(fs.existsSync(a.path)).toBe(false);

        yield* service.endTurn(threadA);
        expect(fs.existsSync(b.path)).toBe(false);
        expect((yield* service.list).map((request) => request.id)).toEqual([other.id]);

        expect((yield* service.cancel(other.id)).status).toBe("cancelled");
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
        expect(fs.existsSync(path.join(secretsDir, request.id))).toBe(false);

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

  it.effect("deletes orphaned files at boot", () =>
    Effect.gen(function* () {
      fs.mkdirSync(secretsDir, { recursive: true });
      const orphan = path.join(secretsDir, "orphan");
      fs.writeFileSync(orphan, FAKE_VALUE);
      yield* run(SecretRequestService.asEffect());
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.existsSync(secretsDir)).toBe(true);
    }),
  );
});
