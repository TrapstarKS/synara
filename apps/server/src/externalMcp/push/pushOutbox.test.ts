import { assert, describe, it } from "@effect/vitest";
import { EXTERNAL_MCP_PUSH_EVENT_TYPE, ProjectId, ThreadId, TurnId } from "@synara/contracts";
import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../../persistence/Migrations.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import {
  makePushOutbox,
  PUSH_OUTBOX_PURGE_AFTER_MS,
  PUSH_OUTBOX_TTL_MS,
  type PushOutboxOptions,
} from "./pushOutbox.ts";

const NOW = new Date("2026-12-09T00:00:00.000Z");

const envelope = (threadId: string, projectId = "p1") => ({
  type: EXTERNAL_MCP_PUSH_EVENT_TYPE,
  kind: "turn-completed" as const,
  threadId: ThreadId.makeUnsafe(threadId),
  projectId: ProjectId.makeUnsafe(projectId),
  turnId: TurnId.makeUnsafe("turn1"),
  occurredAt: "2026-12-09T00:00:00.000Z",
});

/** `effectClock` drops the fixed `now` so the outbox reads Effect's `Clock` (`TestClock`). */
const setup = ({
  effectClock = false,
  ...options
}: PushOutboxOptions & { readonly effectClock?: boolean } = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
        project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
      VALUES
        ('d1', 'i1', '["p1"]', 'own-threads', 'active', 'c', 'u', 'external-mcp-push:d1'),
        ('d2', 'i1', '["p1"]', 'own-threads', 'active', 'c', 'u', 'external-mcp-push:d2')`;
    let ids = 0;
    const outbox = yield* makePushOutbox({
      ...(effectClock ? {} : { now: () => NOW }),
      makeId: () => `del-${++ids}`,
      ...options,
    });
    const rows = sql<{
      readonly deliveryId: string;
      readonly destinationId: string;
      readonly state: string;
      readonly envelopeJson: string;
      readonly expiresAt: string;
    }>`SELECT delivery_id AS "deliveryId", destination_id AS "destinationId", state,
        envelope_json AS "envelopeJson", expires_at AS "expiresAt"
      FROM external_mcp_push_outbox ORDER BY rowid`;
    return { outbox, rows };
  });

describe("push outbox", () => {
  it.effect("dedupes per destination and stores a content-free envelope", () =>
    Effect.gen(function* () {
      const { outbox, rows } = yield* setup();
      const first = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "t1:turn1:turn-completed",
        envelope: envelope("t1"),
      });
      assert.deepEqual(first, { outcome: "enqueued", deliveryId: "del-1", expiredByCap: 0 });
      const replay = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "t1:turn1:turn-completed",
        envelope: envelope("t1"),
      });
      assert.deepEqual(replay, { outcome: "duplicate" });
      const otherDestination = yield* outbox.enqueue({
        destinationId: "d2",
        dedupeKey: "t1:turn1:turn-completed",
        envelope: envelope("t1"),
      });
      assert.strictEqual(otherDestination.outcome, "enqueued");

      const stored = yield* rows;
      assert.deepEqual(
        stored.map((row) => [row.deliveryId, row.destinationId, row.state]),
        [
          ["del-1", "d1", "pending"],
          ["del-3", "d2", "pending"],
        ],
      );
      assert.deepEqual(JSON.parse(stored[0]!.envelopeJson), {
        ...envelope("t1"),
        deliveryId: "del-1",
      });
      assert.strictEqual(stored[0]!.expiresAt, "2026-12-10T00:00:00.000Z");
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("expires the oldest pending rows above the cap and counts them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { outbox, rows } = yield* setup({ maxPending: 2 });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      // In-flight rows are BOT-40's; the cap never touches them.
      yield* sql`UPDATE external_mcp_push_outbox SET state = 'sending' WHERE delivery_id = 'del-1'`;
      yield* outbox.enqueue({ destinationId: "d2", dedupeKey: "k1", envelope: envelope("t1") });
      const third = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k3",
        envelope: envelope("t3"),
      });
      assert.deepEqual(third, { outcome: "enqueued", deliveryId: "del-4", expiredByCap: 0 });
      const fourth = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k4",
        envelope: envelope("t4"),
      });
      assert.deepEqual(fourth, { outcome: "enqueued", deliveryId: "del-5", expiredByCap: 1 });

      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.destinationId, row.state]),
        [
          ["del-1", "d1", "sending"],
          ["del-2", "d1", "expired"],
          ["del-3", "d2", "pending"],
          ["del-4", "d1", "pending"],
          ["del-5", "d1", "pending"],
        ],
      );
      assert.strictEqual(yield* outbox.expiredByCapCount, 1);
      // An expired fact keeps its dedupe key: replay does not resurrect it.
      assert.deepEqual(
        yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") }),
        { outcome: "duplicate" },
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("cancels events outside the destination scope and skips removed destinations", () =>
    Effect.gen(function* () {
      const { outbox, rows } = yield* setup({ maxPending: 1 });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      const outside = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k2",
        envelope: envelope("t2", "p9"),
      });
      assert.deepEqual(outside, { outcome: "canceled", deliveryId: "del-2" });
      assert.deepEqual(
        yield* outbox.enqueue({
          destinationId: "d1",
          dedupeKey: "k2",
          envelope: envelope("t2", "p9"),
        }),
        { outcome: "duplicate" },
      );
      assert.deepEqual(
        yield* outbox.enqueue({ destinationId: "gone", dedupeKey: "k1", envelope: envelope("t1") }),
        { outcome: "destination-missing" },
      );
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "pending"],
          ["del-2", "canceled"],
        ],
      );
      assert.strictEqual(yield* outbox.expiredByCapCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("claims pending rows oldest-first with a lease and never twice", () =>
    Effect.gen(function* () {
      const { outbox, rows } = yield* setup();
      for (const key of ["k1", "k2", "k3"]) {
        yield* outbox.enqueue({ destinationId: "d1", dedupeKey: key, envelope: envelope(key) });
      }
      yield* outbox.enqueue({ destinationId: "d2", dedupeKey: "k1", envelope: envelope("t1") });

      const [first, second] = yield* Effect.all(
        [outbox.claimBatch("d1", 2, 5_000), outbox.claimBatch("d1", 2, 5_000)],
        { concurrency: "unbounded" },
      );
      const claimedIds = [...first, ...second].map((item) => item.deliveryId);
      assert.deepEqual(claimedIds.toSorted(), ["del-1", "del-2", "del-3"]);
      assert.strictEqual(new Set(claimedIds).size, claimedIds.length);
      const batch = first.length === 2 ? first : second;
      assert.deepEqual(
        batch.map((item) => item.deliveryId),
        ["del-1", "del-2"],
      );
      assert.strictEqual(batch[0]!.leaseUntil, "2026-12-09T00:00:05.000Z");
      assert.strictEqual(batch[0]!.envelope.deliveryId, "del-1");
      assert.strictEqual(batch[0]!.attempts, 0);
      assert.notStrictEqual(first[0]?.claimToken, second[0]?.claimToken);

      assert.deepEqual(yield* outbox.claimBatch("d1", 5), []);
      assert.deepEqual(yield* outbox.claimBatch("d2", 0), []);
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "sending"],
          ["del-2", "sending"],
          ["del-3", "sending"],
          ["del-4", "pending"],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("expired lease reclaimed", () =>
    Effect.gen(function* () {
      let clock = NOW.getTime();
      const { outbox, rows } = yield* setup({ now: () => new Date(clock) });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      const [stale] = yield* outbox.claimBatch("d1", 1, 1_000);
      clock += 500;
      yield* outbox.claimBatch("d1", 1, 10_000);

      // Lease still valid: nothing to reclaim.
      assert.strictEqual(yield* outbox.reclaimExpiredLeases, 0);
      clock += 1_000;
      assert.strictEqual(yield* outbox.reclaimExpiredLeases, 1);
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "pending"],
          ["del-2", "sending"],
        ],
      );

      // The crashed sender's token no longer holds the row; a new claim does.
      const [fresh] = yield* outbox.claimBatch("d1", 1);
      assert.strictEqual(fresh?.deliveryId, "del-1");
      assert.isFalse(yield* outbox.markReceived("del-1", stale!.claimToken));
      assert.isTrue(yield* outbox.markReceived("del-1", fresh!.claimToken));
      // A received row has no lease and is never reclaimed.
      clock += 60 * 60 * 1000;
      assert.strictEqual(yield* outbox.reclaimExpiredLeases, 1);
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "received"],
          ["del-2", "pending"],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("acks move rows to done only within their destination", () =>
    Effect.gen(function* () {
      const { outbox, rows } = yield* setup();
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k3",
        envelope: envelope("t3", "p9"),
      });
      const [claimed] = yield* outbox.claimBatch("d1", 1);
      assert.isTrue(yield* outbox.markReceived("del-1", claimed!.claimToken));

      assert.isFalse(yield* outbox.markDone("d2", "del-1"));
      assert.isTrue(yield* outbox.markDone("d1", "del-1"));
      assert.isFalse(yield* outbox.markDone("d1", "del-1"));
      // An ack that races the sender (row still pending) also completes it.
      assert.isTrue(yield* outbox.markDone("d1", "del-2"));
      assert.isFalse(yield* outbox.markDone("d1", "del-3"));
      assert.isFalse(yield* outbox.markDone("d1", "missing"));
      assert.isFalse(yield* outbox.markReceived("del-1", claimed!.claimToken));
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "done"],
          ["del-2", "done"],
          ["del-3", "canceled"],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("ackDeliveries is idempotent and scoped to the calling integration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { outbox, rows } = yield* setup();
      yield* sql`INSERT INTO external_mcp_push_destinations (destination_id, integration_id,
          project_ids_json, origin_filter, status, created_at, updated_at, secret_ref)
        VALUES ('d3', 'i2', '["p1"]', 'own-threads', 'active', 'c', 'u', 'external-mcp-push:d3')`;
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      yield* outbox.enqueue({ destinationId: "d3", dedupeKey: "k3", envelope: envelope("t3") });
      yield* outbox.enqueue({
        destinationId: "d2",
        dedupeKey: "k4",
        envelope: envelope("t4", "p9"),
      });
      const [own] = yield* outbox.claimBatch("d1", 1);
      assert.isTrue(yield* outbox.markReceived(own!.deliveryId, own!.claimToken));
      const [foreign] = yield* outbox.claimBatch("d3", 1);
      assert.isTrue(yield* outbox.markReceived(foreign!.deliveryId, foreign!.claimToken));

      const ids = ["del-1", "del-2", "del-3", "del-4", "missing", "del-1"];
      assert.deepEqual(yield* outbox.ackDeliveries({ integrationId: "i1", deliveryIds: ids }), {
        acked: 2,
        alreadyDone: 0,
        unknown: 3,
      });
      assert.deepEqual(yield* outbox.ackDeliveries({ integrationId: "i1", deliveryIds: ids }), {
        acked: 0,
        alreadyDone: 2,
        unknown: 3,
      });
      // Another integration learns nothing about i1's rows and cannot change them.
      assert.deepEqual(
        yield* outbox.ackDeliveries({ integrationId: "i2", deliveryIds: ["del-1", "del-2"] }),
        { acked: 0, alreadyDone: 0, unknown: 2 },
      );
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "done"],
          ["del-2", "done"],
          ["del-3", "received"],
          ["del-4", "canceled"],
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("skips rows that are not yet due or already past their TTL", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { outbox } = yield* setup();
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      yield* sql`UPDATE external_mcp_push_outbox SET next_attempt_at = '2026-12-09T01:00:00.000Z'
        WHERE delivery_id = 'del-1'`;
      yield* sql`UPDATE external_mcp_push_outbox SET expires_at = '2026-12-08T00:00:00.000Z'
        WHERE delivery_id = 'del-2'`;
      assert.deepEqual(yield* outbox.claimBatch("d1", 10), []);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("the lease reclaimer runs at start and then periodically", () =>
    Effect.gen(function* () {
      let clock = NOW.getTime();
      const { outbox, rows } = yield* setup({
        now: () => new Date(clock),
        reclaimIntervalMs: 1_000,
      });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      yield* outbox.claimBatch("d1", 1, 100);
      clock += 200;
      // A lease left behind by a crashed process is reclaimed at boot.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* outbox.startLeaseReclaimer;
          yield* TestClock.adjust("1 millis");
          assert.deepEqual(
            (yield* rows).map((row) => row.state),
            ["pending", "pending"],
          );
          yield* outbox.claimBatch("d1", 2, 100);
          clock += 200;
          yield* TestClock.adjust("1 second");
          assert.deepEqual(
            (yield* rows).map((row) => row.state),
            ["pending", "pending"],
          );
        }),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("attempt cap", () =>
    Effect.gen(function* () {
      let clock = NOW.getTime();
      const { outbox, rows } = yield* setup({ now: () => new Date(clock), maxAttempts: 3 });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });

      const [first] = yield* outbox.claimBatch("d1", 1);
      assert.deepEqual(yield* outbox.markAttemptFailed("del-1", first!.claimToken, 5_000), {
        outcome: "retry",
        attempts: 1,
        nextAttemptAt: "2026-12-09T00:00:05.000Z",
      });
      // The failure released the claim: a second report with the same token is stale.
      assert.deepEqual(yield* outbox.markAttemptFailed("del-1", first!.claimToken), {
        outcome: "stale",
      });
      // Not due until the retry delay passes.
      assert.deepEqual(yield* outbox.claimBatch("d1", 1), []);
      clock += 5_000;
      const [second] = yield* outbox.claimBatch("d1", 1);
      assert.strictEqual(second?.attempts, 1);
      assert.strictEqual(
        (yield* outbox.markAttemptFailed("del-1", second!.claimToken)).outcome,
        "retry",
      );
      const [third] = yield* outbox.claimBatch("d1", 1);
      assert.deepEqual(yield* outbox.markAttemptFailed("del-1", third!.claimToken), {
        outcome: "failed",
        attempts: 3,
      });
      assert.deepEqual(yield* outbox.claimBatch("d1", 1), []);
      assert.deepEqual(
        (yield* rows).map((row) => row.state),
        ["failed"],
      );
      assert.deepEqual(yield* outbox.markAttemptFailed("missing", "token"), { outcome: "stale" });
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("the default attempt cap is 8 and a failure past the TTL expires", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let clock = NOW.getTime();
      const { outbox, rows } = yield* setup({ now: () => new Date(clock) });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k2", envelope: envelope("t2") });
      yield* sql`UPDATE external_mcp_push_outbox SET attempts = 7 WHERE delivery_id = 'del-1'`;
      const [capped, late] = yield* outbox.claimBatch("d1", 2);
      assert.deepEqual(yield* outbox.markAttemptFailed("del-1", capped!.claimToken), {
        outcome: "failed",
        attempts: 8,
      });
      clock += PUSH_OUTBOX_TTL_MS;
      assert.deepEqual(yield* outbox.markAttemptFailed("del-2", late!.claimToken), {
        outcome: "expired",
        attempts: 1,
      });
      assert.deepEqual(
        (yield* rows).map((row) => row.state),
        ["failed", "expired"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("ttl", () =>
    Effect.gen(function* () {
      let clock = NOW.getTime();
      const { outbox, rows } = yield* setup({ now: () => new Date(clock) });
      for (const key of ["k1", "k2", "k3", "k4"]) {
        yield* outbox.enqueue({ destinationId: "d1", dedupeKey: key, envelope: envelope(key) });
      }
      clock += 1_000;
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k5", envelope: envelope("t5") });
      const [received, sending] = yield* outbox.claimBatch("d1", 2, PUSH_OUTBOX_TTL_MS * 2);
      assert.isTrue(yield* outbox.markReceived("del-1", received!.claimToken));
      assert.strictEqual(sending?.deliveryId, "del-2");
      assert.isTrue(yield* outbox.markDone("d1", "del-3"));

      // Just before the TTL nothing expires.
      clock = NOW.getTime() + PUSH_OUTBOX_TTL_MS - 1;
      assert.strictEqual(yield* outbox.expireStale(), 0);
      clock += 1;
      // Pending and received rows past the TTL expire; the leased row, the terminal row and the
      // younger row stay.
      assert.strictEqual(yield* outbox.expireStale(), 2);
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-1", "expired"],
          ["del-2", "sending"],
          ["del-3", "done"],
          ["del-4", "expired"],
          ["del-5", "pending"],
        ],
      );
      // An explicit instant overrides the clock.
      assert.strictEqual(yield* outbox.expireStale(new Date(clock + 1_000)), 1);
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("purge", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let clock = NOW.getTime();
      const { outbox, rows } = yield* setup({ now: () => new Date(clock) });
      for (const key of ["k1", "k2", "k3", "k4", "k5"]) {
        yield* outbox.enqueue({ destinationId: "d1", dedupeKey: key, envelope: envelope(key) });
      }
      yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k6",
        envelope: envelope("t6", "p9"),
      });
      yield* sql`UPDATE external_mcp_push_outbox SET state = 'failed' WHERE delivery_id = 'del-2'`;
      yield* sql`UPDATE external_mcp_push_outbox SET state = 'expired' WHERE delivery_id = 'del-3'`;
      yield* sql`UPDATE external_mcp_push_outbox SET state = 'received' WHERE delivery_id = 'del-4'`;
      assert.isTrue(yield* outbox.markDone("d1", "del-1"));

      clock += PUSH_OUTBOX_PURGE_AFTER_MS;
      // Exactly 7 days old is kept; the cutoff is strict.
      assert.strictEqual(yield* outbox.purgeTerminal(), 0);
      clock += 1;
      assert.strictEqual(yield* outbox.purgeTerminal(), 4);
      assert.deepEqual(
        (yield* rows).map((row) => [row.deliveryId, row.state]),
        [
          ["del-4", "received"],
          ["del-5", "pending"],
        ],
      );
      // A purged fact frees its dedupe key.
      const again = yield* outbox.enqueue({
        destinationId: "d1",
        dedupeKey: "k1",
        envelope: envelope("k1"),
      });
      assert.strictEqual(again.outcome, "enqueued");
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("maintenance follows the Effect clock by default", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW.getTime());
      const { outbox, rows } = yield* setup({ effectClock: true, maintenanceIntervalMs: 60_000 });
      yield* outbox.enqueue({ destinationId: "d1", dedupeKey: "k1", envelope: envelope("t1") });
      assert.strictEqual((yield* rows)[0]?.expiresAt, "2026-12-10T00:00:00.000Z");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* outbox.startMaintenance;
          yield* TestClock.adjust("1 millis");
          assert.deepEqual(
            (yield* rows).map((row) => row.state),
            ["pending"],
          );
          yield* TestClock.adjust(Duration.millis(PUSH_OUTBOX_TTL_MS));
          assert.deepEqual(
            (yield* rows).map((row) => row.state),
            ["expired"],
          );
          yield* TestClock.adjust(Duration.millis(PUSH_OUTBOX_PURGE_AFTER_MS));
          // The next periodic run after the 7-day window purges the expired row.
          yield* TestClock.adjust("1 minute");
          assert.deepEqual(yield* rows, []);
        }),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );
});
