import * as Crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, assert, beforeAll, beforeEach, describe, it } from "@effect/vitest";
import { Effect, Fiber, Logger } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { pushSigningSecretName, pushUrlSecretName } from "./destinations.ts";
import {
  classifyPushResponse,
  computeNextAttemptAt,
  makePushSender,
  parseRetryAfterMs,
  PUSH_BACKOFF_BASE_MS,
  PUSH_BREAKER_COOLDOWN_MS,
  PUSH_RETRY_AFTER_MAX_MS,
  type PushSenderDeps,
  signPushBody,
} from "./pushSender.ts";

const SECRET = "test-signing-secret-0000";
const NOW = new Date("2026-12-09T00:00:00.000Z");
const EXPIRES_AT = "2026-12-10T00:00:00.000Z";
const BODY = '{"type":"synara.event.v1","deliveryId":"del-1","kind":"turn-completed"}';

interface Captured {
  readonly method: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

let server: http.Server;
let baseUrl = "";
let captured: Captured[] = [];
let respond: (res: http.ServerResponse) => void = (res) => res.writeHead(202).end();

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      captured.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
      respond(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  captured = [];
  respond = (res) => res.writeHead(202).end();
});

const encode = (value: string) => new TextEncoder().encode(value);

const setup = (
  secrets: Record<string, string> = {},
  options: Partial<
    Pick<PushSenderDeps, "random" | "maxAttempts" | "breakerFailureThreshold" | "now">
  > = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
        project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
      VALUES ('d1', 'i1', '["p1"]', 'own-threads', 'active', 'c', 'u', 'external-mcp-push:d1')`;
    yield* sql`INSERT INTO external_mcp_push_outbox (delivery_id, destination_id, dedupe_key,
        envelope_json, state, next_attempt_at, expires_at, created_at, updated_at)
      VALUES ('del-1', 'd1', 'k1', ${BODY}, 'sending', 'n', ${EXPIRES_AT}, 'c', 'u')`;
    const store = new Map<string, Uint8Array>(
      Object.entries({
        [pushUrlSecretName("d1")]: `${baseUrl}/api/hooks/h1`,
        [pushSigningSecretName("d1")]: SECRET,
        ...secrets,
      }).map(([name, value]) => [name, encode(value)]),
    );
    const sender = yield* makePushSender({
      secretStore: { get: (name) => Effect.succeed(store.get(name) ?? null) },
      allowLoopbackHttp: true,
      timeoutMs: 2_000,
      now: () => NOW,
      random: () => 0.5,
      ...options,
    });
    const item = { deliveryId: "del-1", destinationId: "d1", envelopeJson: BODY };
    const addItem = (deliveryId: string) =>
      sql`INSERT INTO external_mcp_push_outbox (delivery_id, destination_id, dedupe_key,
          envelope_json, state, next_attempt_at, expires_at, created_at, updated_at)
        VALUES (${deliveryId}, 'd1', ${deliveryId}, ${BODY}, 'sending', 'n', ${EXPIRES_AT},
          'c', 'u')`;
    const state = Effect.gen(function* () {
      const [row] = yield* sql<{ readonly state: string; readonly attempts: number }>`
        SELECT state, attempts FROM external_mcp_push_outbox WHERE delivery_id = 'del-1'`;
      const [destination] = yield* sql<{ readonly status: string }>`
        SELECT status FROM external_mcp_push_destinations WHERE destination_id = 'd1'`;
      return { item: row?.state, attempts: row?.attempts, destination: destination?.status };
    });
    const nextAttemptAt = Effect.gen(function* () {
      const [row] = yield* sql<{ readonly nextAttemptAt: string }>`
        SELECT next_attempt_at AS "nextAttemptAt" FROM external_mcp_push_outbox
        WHERE delivery_id = 'del-1'`;
      return row?.nextAttemptAt;
    });
    const setAttempts = (attempts: number) =>
      sql`UPDATE external_mcp_push_outbox SET attempts = ${attempts} WHERE delivery_id = 'del-1'`;
    return { sender, item, state, nextAttemptAt, setAttempts, addItem };
  });

describe("push sender", () => {
  it("matches the RFC 4231 HMAC-SHA256 vector", () => {
    assert.strictEqual(
      signPushBody("Jefe", encode("what do ya want for nothing?")),
      "sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
  });

  it("classifies the response table", () => {
    assert.deepEqual(
      [200, 202, 204, 301, 302, 307, 401, 404, 405, 413, 400, 429, 500, 503, null].map(
        classifyPushResponse,
      ),
      [
        "received",
        "received",
        "received",
        "needs-reconfigure",
        "needs-reconfigure",
        "needs-reconfigure",
        "needs-reconfigure",
        "needs-reconfigure",
        "needs-reconfigure",
        "failed",
        "retry",
        "retry",
        "retry",
        "retry",
        "retry",
      ],
    );
  });

  it.effect("signs the exact body bytes and marks a 202 received", () =>
    Effect.gen(function* () {
      const { sender, item, state } = yield* setup();
      assert.deepEqual(yield* sender.send(item), { outcome: "received", status: 202 });
      assert.lengthOf(captured, 1);
      const request = captured[0]!;
      assert.strictEqual(request.method, "POST");
      assert.strictEqual(request.body.toString("utf8"), BODY);
      assert.strictEqual(request.headers["content-type"], "application/json");
      assert.strictEqual(request.headers["idempotency-key"], "del-1");
      const expected = Crypto.createHmac("sha256", SECRET).update(request.body).digest("hex");
      assert.strictEqual(request.headers["x-agentes-signature"], `sha256=${expected}`);
      assert.deepEqual(yield* state, { item: "received", attempts: 1, destination: "active" });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  for (const status of [401, 404, 405]) {
    it.effect(`marks the destination needs-reconfigure on ${status}`, () =>
      Effect.gen(function* () {
        respond = (res) => res.writeHead(status).end();
        const { sender, item, state } = yield* setup();
        assert.deepEqual(yield* sender.send(item), { outcome: "needs-reconfigure", status });
        assert.deepEqual(yield* state, {
          item: "pending",
          attempts: 0,
          destination: "needs-reconfigure",
        });
      }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
    );
  }

  it.effect("does not follow a redirect and marks the destination needs-reconfigure", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(302, { Location: `${baseUrl}/elsewhere` }).end();
      const { sender, item, state } = yield* setup();
      assert.deepEqual(yield* sender.send(item), { outcome: "needs-reconfigure", status: 302 });
      assert.lengthOf(captured, 1);
      assert.deepEqual(yield* state, {
        item: "pending",
        attempts: 0,
        destination: "needs-reconfigure",
      });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("fails the item terminally on 413", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(413).end();
      const { sender, item, state } = yield* setup();
      assert.deepEqual(yield* sender.send(item), { outcome: "failed", status: 413 });
      assert.deepEqual(yield* state, { item: "failed", attempts: 1, destination: "active" });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("returns other statuses and network errors to pending for retry", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(400).end();
      const { sender, item, state } = yield* setup();
      // Attempt 1: window = base, random 0.5.
      const first = new Date(NOW.getTime() + PUSH_BACKOFF_BASE_MS / 2).toISOString();
      assert.deepEqual(yield* sender.send(item), {
        outcome: "retry",
        status: 400,
        nextAttemptAt: first,
      });
      assert.deepEqual(yield* state, { item: "pending", attempts: 1, destination: "active" });

      // Network error, attempt 2: window = 2 * base.
      respond = (res) => res.destroy();
      const second = new Date(NOW.getTime() + PUSH_BACKOFF_BASE_MS).toISOString();
      assert.deepEqual(yield* sender.send(item), {
        outcome: "retry",
        status: null,
        nextAttemptAt: second,
      });
      assert.deepEqual(yield* state, { item: "pending", attempts: 2, destination: "active" });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("429 respeita Retry-After", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(429, { "Retry-After": "30" }).end();
      const { sender, item, state, nextAttemptAt } = yield* setup({}, { random: () => 0 });
      const result = yield* sender.send(item);
      assert.strictEqual(result.outcome, "retry");
      assert.strictEqual(result.nextAttemptAt, new Date(NOW.getTime() + 30_000).toISOString());
      assert.strictEqual(yield* nextAttemptAt, result.nextAttemptAt);
      assert.deepEqual(yield* state, { item: "pending", attempts: 1, destination: "active" });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("Retry-After HTTP-date", () =>
    Effect.gen(function* () {
      const due = new Date(NOW.getTime() + 120_000);
      respond = (res) => res.writeHead(503, { "Retry-After": due.toUTCString() }).end();
      const { sender, item, nextAttemptAt } = yield* setup();
      const result = yield* sender.send(item);
      assert.strictEqual(result.nextAttemptAt, due.toISOString());
      assert.strictEqual(yield* nextAttemptAt, due.toISOString());
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("clamps a hostile Retry-After to the cap and the item's TTL", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(429, { "Retry-After": "999999999" }).end();
      const { sender, item, nextAttemptAt } = yield* setup();
      const capped = new Date(NOW.getTime() + PUSH_RETRY_AFTER_MAX_MS).toISOString();
      assert.strictEqual((yield* sender.send(item)).nextAttemptAt, capped);
      assert.strictEqual(yield* nextAttemptAt, capped);

      const sql = yield* SqlClient.SqlClient;
      const expiresAt = new Date(NOW.getTime() + 60_000).toISOString();
      yield* sql`UPDATE external_mcp_push_outbox SET expires_at = ${expiresAt}`;
      assert.strictEqual((yield* sender.send(item)).nextAttemptAt, expiresAt);
      assert.strictEqual(yield* nextAttemptAt, expiresAt);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("5xx usa backoff com jitter", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(503, { "Retry-After": "soon" }).end();
      const { sender, item, setAttempts } = yield* setup({}, { random: () => 0.25 });
      yield* setAttempts(3);
      // Attempt 4: window = 8 * base; the invalid header falls back to the backoff.
      const result = yield* sender.send(item);
      assert.strictEqual(
        result.nextAttemptAt,
        new Date(NOW.getTime() + 2 * PUSH_BACKOFF_BASE_MS).toISOString(),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("teto de tentativas", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(500).end();
      const { sender, item, state, setAttempts } = yield* setup();
      yield* setAttempts(6);
      assert.strictEqual((yield* sender.send(item)).outcome, "retry");
      assert.deepEqual(yield* state, { item: "pending", attempts: 7, destination: "active" });
      // The 8th failure is terminal instead of being rescheduled.
      assert.deepEqual(yield* sender.send(item), { outcome: "failed", status: 500 });
      assert.deepEqual(yield* state, { item: "failed", attempts: 8, destination: "active" });
      assert.lengthOf(captured, 2);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("refuses missing or non-https credentials without sending", () =>
    Effect.gen(function* () {
      const { sender, item, state } = yield* setup({
        [pushUrlSecretName("d1")]: "http://example.invalid/api/hooks/h1",
      });
      assert.deepEqual(yield* sender.send(item), { outcome: "needs-reconfigure", status: null });
      assert.lengthOf(captured, 0);
      assert.deepEqual(yield* state, {
        item: "pending",
        attempts: 0,
        destination: "needs-reconfigure",
      });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
});

describe("push breaker and single-flight", () => {
  it.effect("breaker abre e fecha", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(503).end();
      let clock = NOW.getTime();
      const { sender, item, state, nextAttemptAt } = yield* setup(
        {},
        { breakerFailureThreshold: 2, now: () => new Date(clock) },
      );
      assert.strictEqual((yield* sender.send(item)).outcome, "retry");
      assert.strictEqual(sender.breakerState("d1"), "closed");
      assert.strictEqual((yield* sender.send(item)).outcome, "retry");
      assert.strictEqual(sender.breakerState("d1"), "open");
      assert.lengthOf(captured, 2);

      // Open: nothing is sent, the item waits for the cooldown and no attempt is counted.
      const cooldownEnd = new Date(clock + PUSH_BREAKER_COOLDOWN_MS).toISOString();
      assert.deepEqual(yield* sender.send(item), {
        outcome: "deferred",
        status: null,
        nextAttemptAt: cooldownEnd,
      });
      assert.lengthOf(captured, 2);
      assert.strictEqual(yield* nextAttemptAt, cooldownEnd);
      assert.deepEqual(yield* state, { item: "pending", attempts: 2, destination: "active" });

      // Half-open trial fails: reopens.
      clock += PUSH_BREAKER_COOLDOWN_MS;
      assert.strictEqual((yield* sender.send(item)).outcome, "retry");
      assert.lengthOf(captured, 3);
      assert.strictEqual(sender.breakerState("d1"), "open");
      assert.strictEqual((yield* sender.send(item)).outcome, "deferred");
      assert.lengthOf(captured, 3);

      // Half-open trial succeeds: closes.
      clock += PUSH_BREAKER_COOLDOWN_MS;
      respond = (res) => res.writeHead(202).end();
      assert.deepEqual(yield* sender.send(item), { outcome: "received", status: 202 });
      assert.strictEqual(sender.breakerState("d1"), "closed");
      assert.deepEqual(yield* state, { item: "received", attempts: 4, destination: "active" });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("caps the open-breaker deferral at the item's TTL", () =>
    Effect.gen(function* () {
      respond = (res) => res.writeHead(500).end();
      const { sender, item, nextAttemptAt } = yield* setup({}, { breakerFailureThreshold: 1 });
      yield* sender.send(item);
      const sql = yield* SqlClient.SqlClient;
      const expiresAt = new Date(NOW.getTime() + 1_000).toISOString();
      yield* sql`UPDATE external_mcp_push_outbox SET expires_at = ${expiresAt}`;
      assert.strictEqual((yield* sender.send(item)).nextAttemptAt, expiresAt);
      assert.strictEqual(yield* nextAttemptAt, expiresAt);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("single-flight por destino", () =>
    Effect.gen(function* () {
      let inFlight = 0;
      let maxInFlight = 0;
      const gate = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      respond = (res) => {
        reached.resolve();
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        void gate.promise.then(() => {
          inFlight -= 1;
          res.writeHead(202).end();
        });
      };
      const { sender, item, addItem } = yield* setup();
      yield* addItem("del-2");
      const sql = yield* SqlClient.SqlClient;
      const first = yield* Effect.forkChild(sender.send(item));
      // The second send starts only once the first request reached the server.
      yield* Effect.promise(() => reached.promise);
      const second = yield* sender.send({ ...item, deliveryId: "del-2" });
      assert.deepEqual(second, { outcome: "deferred", status: null });
      const [row] = yield* sql<{ readonly state: string; readonly attempts: number }>`
        SELECT state, attempts FROM external_mcp_push_outbox WHERE delivery_id = 'del-2'`;
      assert.deepEqual({ ...row }, { state: "pending", attempts: 0 });
      gate.resolve();
      assert.strictEqual((yield* Fiber.join(first)).outcome, "received");
      assert.lengthOf(captured, 1);
      assert.strictEqual(maxInFlight, 1);
      // Once the first send settles the destination is free again.
      assert.strictEqual(
        (yield* sender.send({ ...item, deliveryId: "del-2" })).outcome,
        "received",
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("log sem URL nem corpo", () => {
    const logs: string[] = [];
    const logger = Logger.make(({ message }) => {
      logs.push(JSON.stringify(message));
    });
    return Effect.gen(function* () {
      respond = (res) => res.writeHead(503).end();
      const { sender, item } = yield* setup({}, { breakerFailureThreshold: 2 });
      yield* sender.send(item);
      respond = (res) => res.destroy();
      yield* sender.send(item);
      yield* sender.send(item);
      assert.isAtLeast(logs.length, 4);
      const text = logs.join("\n");
      assert.include(text, "d1");
      assert.include(text, "del-1");
      assert.include(text, "breaker opened");
      for (const leak of [baseUrl, "127.0.0.1", "/api/hooks/h1", SECRET, "turn-completed"]) {
        assert.notInclude(text, leak);
      }
    }).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
  });
});

describe("push backoff", () => {
  it("parses Retry-After seconds and HTTP-dates, ignoring invalid values", () => {
    assert.strictEqual(parseRetryAfterMs("30", NOW), 30_000);
    assert.strictEqual(parseRetryAfterMs(" 0 ", NOW), 0);
    assert.strictEqual(
      parseRetryAfterMs(new Date(NOW.getTime() + 5_000).toUTCString(), NOW),
      5_000,
    );
    for (const invalid of [null, undefined, "", "-5", "1.5", "+3", "soon", "Mon, 99 Foo"]) {
      assert.strictEqual(parseRetryAfterMs(invalid, NOW), null, String(invalid));
    }
    // A date already in the past is ignored.
    assert.strictEqual(parseRetryAfterMs(new Date(NOW.getTime() - 5_000).toUTCString(), NOW), null);
  });

  it("keeps the jittered backoff within the exponential window and the cap", () => {
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const window = Math.min(60 * 60 * 1000, PUSH_BACKOFF_BASE_MS * 2 ** (attempt - 1));
      for (const random of [0, 0.3, 0.999_999]) {
        const delay =
          computeNextAttemptAt({ attempt, now: NOW, random: () => random }).getTime() -
          NOW.getTime();
        assert.isAtLeast(delay, 0);
        assert.isBelow(delay, window);
      }
    }
  });

  it("prefers a valid Retry-After and clamps it", () => {
    const at = (retryAfterHeader: string) =>
      computeNextAttemptAt({ attempt: 1, retryAfterHeader, now: NOW, random: () => 0 }).getTime() -
      NOW.getTime();
    assert.strictEqual(at("30"), 30_000);
    assert.strictEqual(at("999999999"), PUSH_RETRY_AFTER_MAX_MS);
    assert.strictEqual(at("bogus"), 0);
  });
});
