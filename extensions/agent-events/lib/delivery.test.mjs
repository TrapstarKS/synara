import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDelivery, validateDestination } from "./delivery.mjs";

const destination = {
  url: "https://hooks.example/api/hooks/hook_token-123",
  secret: "delivery-test-secret",
};

test("rejects shared files, symlinks and malformed state without leaking payloads", async (t) => {
  if (process.platform === "win32") return;
  const directory = await createStateDirectory(t);
  const delivery = await createDelivery({ stateDirectory: directory });
  await delivery.enqueue("source", [{ id: "one" }], destination);
  const file = join(directory, "outbox.json");
  await chmod(file, 0o644);
  await assert.rejects(createDelivery({ stateDirectory: directory }), /invalid or unavailable/);
  await chmod(file, 0o600);
  await writeFile(file, '{"private":"DO_NOT_EXPOSE" BROKEN');
  await assert.rejects(
    createDelivery({ stateDirectory: directory }),
    (error) => !String(error).includes("DO_NOT_EXPOSE"),
  );
  await rm(file);
  const target = join(directory, "target.json");
  await writeFile(target, "{}", { mode: 0o600 });
  await symlink(target, file);
  await assert.rejects(createDelivery({ stateDirectory: directory }), /invalid or unavailable/);
});

async function createStateDirectory(t) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "agent-events-"));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  return stateDirectory;
}

test("validates HTTPS hook destinations and requires a nonempty secret", () => {
  assert.deepEqual(validateDestination(destination), destination);
  for (const invalid of [
    { ...destination, url: "http://hooks.example/api/hooks/token" },
    { ...destination, url: "https://hooks.example/wrong/token" },
    { ...destination, url: "https://hooks.example/api/hooks/token/extra" },
    { ...destination, url: "https://user:pass@hooks.example/api/hooks/token" },
    { ...destination, url: "https://hooks.example/api/hooks/token?x=1" },
    { ...destination, url: "https://hooks.example/api/hooks/token#fragment" },
    { ...destination, url: "https://hooks.example/api/hooks/token%2fother" },
    { ...destination, secret: "   " },
  ]) {
    assert.throws(() => validateDestination(invalid), /HTTPS hook URL/);
  }
});

test("signs the exact JSON body and sends a stable idempotency key", async (t) => {
  const stateDirectory = await createStateDirectory(t);
  const requests = [];
  const delivery = await createDelivery({
    stateDirectory,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { status: 202 };
    },
  });
  const event = { id: "event-1", kind: "updated", text: "hello" };

  assert.deepEqual(await delivery.enqueue("source-1", [event], destination), {
    enqueued: 1,
    duplicates: 0,
    pending: 1,
  });
  assert.deepEqual(await delivery.flush(), {
    delivered: 1,
    pending: 0,
    blocked: null,
    limited: false,
  });

  const [{ url, options }] = requests;
  const expectedBody = JSON.stringify({ source: "source-1", event });
  const expectedSignature = createHmac("sha256", destination.secret)
    .update(expectedBody)
    .digest("hex");
  assert.equal(url, destination.url);
  assert.equal(options.body, expectedBody);
  assert.equal(options.headers["X-Agentes-Signature"], `sha256=${expectedSignature}`);
  assert.match(options.headers["Idempotency-Key"], /^sha256-[a-f0-9]{64}$/);
  assert.equal(options.redirect, "manual");
});

test("retries persisted events with the same key and remembers acknowledged IDs", async (t) => {
  const stateDirectory = await createStateDirectory(t);
  const event = { id: "retry-event", value: 7 };
  const firstRequest = [];
  const first = await createDelivery({
    stateDirectory,
    fetchImpl: async (url, options) => {
      firstRequest.push({ url, options });
      return { status: 503 };
    },
  });

  await first.enqueue("source-1", [event], destination);
  assert.deepEqual(await first.flush(), {
    delivered: 0,
    pending: 1,
    blocked: { reason: "http-5xx", status: 503 },
  });

  const saved = JSON.parse(await readFile(join(stateDirectory, "outbox.json"), "utf8"));
  assert.equal(saved.pending.length, 1);
  assert.equal((await stat(stateDirectory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(stateDirectory, "outbox.json"))).mode & 0o777, 0o600);

  const retryRequest = [];
  const restarted = await createDelivery({
    stateDirectory,
    fetchImpl: async (url, options) => {
      retryRequest.push({ url, options });
      return { status: 202 };
    },
  });
  assert.deepEqual(await restarted.flush(), {
    delivered: 1,
    pending: 0,
    blocked: null,
    limited: false,
  });
  assert.equal(
    retryRequest[0].options.headers["Idempotency-Key"],
    firstRequest[0].options.headers["Idempotency-Key"],
  );
  assert.equal(retryRequest[0].options.body, firstRequest[0].options.body);
  assert.deepEqual(await restarted.enqueue("source-1", [event], destination), {
    enqueued: 0,
    duplicates: 1,
    pending: 0,
  });
});

test("keeps duplicate event IDs idempotent within a batch and after delivery", async (t) => {
  const stateDirectory = await createStateDirectory(t);
  const delivery = await createDelivery({
    stateDirectory,
    fetchImpl: async () => ({ status: 202 }),
  });

  assert.deepEqual(
    await delivery.enqueue(
      "source-1",
      [
        { id: "same", value: "first" },
        { id: "same", value: "second" },
      ],
      destination,
    ),
    { enqueued: 1, duplicates: 1, pending: 1 },
  );
  await delivery.flush();
  assert.deepEqual(await delivery.enqueue("source-1", [{ id: "same" }], destination), {
    enqueued: 0,
    duplicates: 1,
    pending: 0,
  });
});

test("uses manual redirects and preserves redirect and permanent failure state", async (t) => {
  const stateDirectory = await createStateDirectory(t);
  const requests = [];
  const delivery = await createDelivery({
    stateDirectory,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { status: 302 };
    },
  });
  await delivery.enqueue("source-1", [{ id: "redirect" }], destination);

  assert.deepEqual(await delivery.flush(), {
    delivered: 0,
    pending: 1,
    blocked: { reason: "redirect", status: 302 },
    limited: false,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.redirect, "manual");

  const secondDestination = { ...destination, url: "https://other.example/api/hooks/token" };
  const mixedDirectory = await createStateDirectory(t);
  const calls = [];
  const mixed = await createDelivery({
    stateDirectory: mixedDirectory,
    fetchImpl: async (url) => {
      calls.push(url);
      return { status: url === destination.url ? 401 : 202 };
    },
  });
  await mixed.enqueue("source-1", [{ id: "bad" }], destination);
  await mixed.enqueue("source-2", [{ id: "good" }], secondDestination);
  const result = await mixed.flush();
  assert.equal(result.delivered, 1);
  assert.equal(result.pending, 1);
  assert.deepEqual(result.blocked, { reason: "http-4xx", status: 401 });
  assert.deepEqual(calls, [destination.url, secondDestination.url]);
});

test("stops after 40 requests and respects abort between requests", async (t) => {
  const stateDirectory = await createStateDirectory(t);
  let requests = 0;
  const delivery = await createDelivery({
    stateDirectory,
    fetchImpl: async () => {
      requests += 1;
      return { status: 202 };
    },
  });
  await delivery.enqueue(
    "source-1",
    Array.from({ length: 45 }, (_, index) => ({ id: `event-${index}` })),
    destination,
  );
  assert.deepEqual(await delivery.flush(), {
    delivered: 40,
    pending: 5,
    blocked: null,
    limited: true,
  });
  assert.equal(requests, 40);

  const controller = new AbortController();
  const aborting = await createDelivery({
    stateDirectory,
    signal: controller.signal,
    fetchImpl: async () => {
      controller.abort();
      return { status: 202 };
    },
  });
  const result = await aborting.flush();
  assert.deepEqual(result, {
    delivered: 1,
    pending: 4,
    blocked: { reason: "aborted" },
  });
});

test("rejects oversized events and applies backpressure without dropping events", async (t) => {
  const stateDirectory = await createStateDirectory(t);
  const delivery = await createDelivery({
    stateDirectory,
    fetchImpl: async () => ({ status: 202 }),
  });
  await assert.rejects(
    delivery.enqueue("source-1", [{ id: "large", value: "x".repeat(12_001) }], destination),
    /12000 characters/,
  );

  const events = Array.from({ length: 1_000 }, (_, index) => ({ id: `event-${index}` }));
  assert.deepEqual(await delivery.enqueue("source-1", events, destination), {
    enqueued: 1_000,
    duplicates: 0,
    pending: 1_000,
  });
  await assert.rejects(
    delivery.enqueue("source-1", [{ id: "one-too-many" }], destination),
    /outbox is full/,
  );
  const saved = JSON.parse(await readFile(join(stateDirectory, "outbox.json"), "utf8"));
  assert.equal(saved.pending.length, 1_000);
});
