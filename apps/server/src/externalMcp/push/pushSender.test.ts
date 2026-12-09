import * as Crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, assert, beforeAll, beforeEach, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { pushSigningSecretName, pushUrlSecretName } from "./destinations.ts";
import { classifyPushResponse, makePushSender, signPushBody } from "./pushSender.ts";

const SECRET = "test-signing-secret-0000";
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

const setup = (secrets: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
        project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
      VALUES ('d1', 'i1', '["p1"]', 'own-threads', 'active', 'c', 'u', 'external-mcp-push:d1')`;
    yield* sql`INSERT INTO external_mcp_push_outbox (delivery_id, destination_id, dedupe_key,
        envelope_json, state, next_attempt_at, expires_at, created_at, updated_at)
      VALUES ('del-1', 'd1', 'k1', ${BODY}, 'sending', 'n', 'e', 'c', 'u')`;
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
      now: () => new Date("2026-12-09T00:00:00.000Z"),
    });
    const item = { deliveryId: "del-1", destinationId: "d1", envelopeJson: BODY };
    const state = Effect.gen(function* () {
      const [row] = yield* sql<{ readonly state: string; readonly attempts: number }>`
        SELECT state, attempts FROM external_mcp_push_outbox WHERE delivery_id = 'del-1'`;
      const [destination] = yield* sql<{ readonly status: string }>`
        SELECT status FROM external_mcp_push_destinations WHERE destination_id = 'd1'`;
      return { item: row?.state, attempts: row?.attempts, destination: destination?.status };
    });
    return { sender, item, state };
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
      respond = (res) => res.writeHead(503).end();
      const { sender, item, state } = yield* setup();
      assert.deepEqual(yield* sender.send(item), { outcome: "retry", status: 503 });
      assert.deepEqual(yield* state, { item: "pending", attempts: 1, destination: "active" });

      respond = (res) => res.destroy();
      assert.deepEqual(yield* sender.send(item), { outcome: "retry", status: null });
      assert.deepEqual(yield* state, { item: "pending", attempts: 2, destination: "active" });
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
