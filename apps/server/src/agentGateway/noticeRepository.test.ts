import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer, ManagedRuntime } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import { makeNoticeRepository } from "./noticeRepository.ts";

let root = "";
const openRuntime = () =>
  ManagedRuntime.make(
    makeSqlitePersistenceLive(path.join(root, "state.sqlite")).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  );
const notice = (threadId: string, dedupeKey: string) => ({
  scope: "wait",
  scopeId: dedupeKey,
  threadId,
  kind: "wait.cancelled",
  dedupeKey,
  payload: { reason: "the user cancelled the wait from the coordination panel" },
});

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "synara-notices-"));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("gateway notice repository", () => {
  it("a notice is inserted once per dedupe key", async () => {
    const runtime = openRuntime();
    try {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const notices = yield* makeNoticeRepository;
          const first = yield* notices.insert(notice("dedupe-thread", "wait:dedupe:cancelled"));
          const second = yield* notices.insert({
            ...notice("dedupe-thread", "wait:dedupe:cancelled"),
            payload: { reason: "second" },
          });
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ payloadJson: string }>`
            SELECT payload_json AS "payloadJson" FROM agent_gateway_notices
            WHERE dedupe_key = 'wait:dedupe:cancelled'`;
          return { first, second, rows };
        }),
      );
      expect(result.first).toBe(true);
      expect(result.second).toBe(false);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]?.payloadJson).toContain("coordination panel");
    } finally {
      await runtime.dispose();
    }
  });

  it("consumed notices are not returned again", async () => {
    const runtime = openRuntime();
    try {
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const notices = yield* makeNoticeRepository;
          yield* notices.insert(notice("consume-thread", "wait:a:cancelled"));
          yield* notices.insert(notice("consume-thread", "wait:b:cancelled"));
          yield* notices.insert(notice("other-thread", "wait:c:cancelled"));
          const pending = yield* notices.listPending("consume-thread");
          const ids = pending.map((row) => row.noticeId);
          const sql = yield* SqlClient.SqlClient;
          // A rolled-back dispatch leaves the notices pending.
          yield* sql
            .withTransaction(
              notices
                .markConsumed(ids, "turn-rolled-back")
                .pipe(Effect.andThen(Effect.fail("dispatch failed"))),
            )
            .pipe(Effect.ignore);
          const afterRollback = yield* notices.listPending("consume-thread");
          const claimed = yield* sql.withTransaction(notices.markConsumed(ids, "turn-1"));
          const reclaimed = yield* notices.markConsumed(ids, "turn-2");
          return {
            keys: pending.map((row) => row.dedupeKey),
            afterRollback: afterRollback.length,
            claimed,
            reclaimed,
            after: yield* notices.listPending("consume-thread"),
            other: yield* notices.listPending("other-thread"),
          };
        }),
      );
      expect(result.keys).toEqual(["wait:a:cancelled", "wait:b:cancelled"]);
      expect(result.afterRollback).toBe(2);
      expect(result.claimed).toHaveLength(2);
      expect(result.reclaimed).toEqual([]);
      expect(result.after).toEqual([]);
      expect(result.other).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }
  });

  it("a restart between insert and consume keeps the notice pending", async () => {
    const first = openRuntime();
    try {
      await first.runPromise(
        Effect.flatMap(makeNoticeRepository, (notices) =>
          notices.insert(notice("restart-thread", "wait:restart:cancelled")),
        ),
      );
    } finally {
      await first.dispose();
    }
    const restarted = openRuntime();
    try {
      const result = await restarted.runPromise(
        Effect.gen(function* () {
          const notices = yield* makeNoticeRepository;
          const pending = yield* notices.listPending("restart-thread");
          const claimed = yield* notices.markConsumed(
            pending.map((row) => row.noticeId),
            "turn-after-restart",
          );
          return { pending, claimed, after: yield* notices.listPending("restart-thread") };
        }),
      );
      expect(result.pending.map((row) => row.dedupeKey)).toEqual(["wait:restart:cancelled"]);
      expect(result.claimed).toHaveLength(1);
      expect(result.after).toEqual([]);
    } finally {
      await restarted.dispose();
    }
  });
});
