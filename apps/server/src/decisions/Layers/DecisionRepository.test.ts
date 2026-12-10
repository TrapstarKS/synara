import type { DecisionResolver, DecisionResolverId } from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  DecisionRepository,
  type InsertDecisionRequestInput,
} from "../Services/DecisionRepository.ts";
import { DecisionRepositoryLive } from "./DecisionRepository.ts";

const layer = it.layer(DecisionRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)));

const resolver = (id: string): DecisionResolver =>
  ({
    resolverId: id,
    name: `Resolver ${id}`,
    kind: "rule",
    config: { kind: "rule", seedMode: "fixed", seed: "s" },
    grant: { roles: ["worker"], bots: "none" },
    enabled: true,
    monthlyCapUsd: 2.5,
    secretHint: "abcd",
    state: "unchecked",
  }) as unknown as DecisionResolver;

const request = (
  id: string,
  overrides: Partial<InsertDecisionRequestInput> = {},
): InsertDecisionRequestInput => ({
  decisionId: id,
  projectId: "project-req",
  callerKind: "agent",
  callerThreadId: "thread-1",
  callerAgentId: null,
  resolverId: "resolver-req",
  type: "boolean",
  question: "Ship it?",
  spec: { type: "boolean", trueCriteria: "ready", falseCriteria: "not ready" },
  contextDigest: "0".repeat(64),
  status: "pending",
  idempotencyKey: null,
  deadlineAt: "2026-12-09T00:01:00.000Z",
  createdAt: "2026-12-09T00:00:00.000Z",
  ...overrides,
});

layer("DecisionRepository", (it) => {
  it.effect("upserts, lists, revives and soft-deletes resolvers", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* repo.upsert(resolver("r-a"), "2026-12-09T00:00:00.000Z");
      yield* repo.upsert(resolver("r-b"), "2026-12-09T00:00:01.000Z");

      const a = yield* repo.get("r-a");
      assert.strictEqual(a?.monthlyCapUsd, 2.5);
      assert.strictEqual(a?.secretHint, "abcd");
      assert.deepStrictEqual(
        (yield* repo.list()).map((r) => r.resolverId),
        ["r-a", "r-b"],
      );

      assert.isTrue(yield* repo.softDelete("r-a", "2026-12-09T00:00:03.000Z"));
      assert.isFalse(yield* repo.softDelete("r-a", "2026-12-09T00:00:04.000Z"));
      assert.isNull(yield* repo.get("r-a"));
      assert.deepStrictEqual(
        (yield* repo.list()).map((r) => r.resolverId),
        ["r-b"],
      );

      yield* repo.upsert(resolver("r-a"), "2026-12-09T00:00:05.000Z");
      const revived = yield* repo.get("r-a");
      assert.strictEqual(revived?.createdAt, "2026-12-09T00:00:00.000Z");
      assert.strictEqual(revived?.updatedAt, "2026-12-09T00:00:05.000Z");
    }),
  );

  it.effect("rejects a corrupt stored resolver with a typed error", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      const sql = yield* SqlClient.SqlClient;
      yield* repo.upsert(resolver("r-bad"), "2026-12-09T00:00:00.000Z");
      yield* sql`UPDATE decision_resolvers SET config_json = '{"kind":"rule"' WHERE resolver_id = 'r-bad'`;
      const broken = yield* Effect.flip(repo.get("r-bad"));
      assert.strictEqual(broken._tag, "DecisionRepositoryError");

      yield* sql`UPDATE decision_resolvers SET config_json = '{"kind":"jev"}' WHERE resolver_id = 'r-bad'`;
      const mismatch = yield* Effect.flip(repo.list());
      assert.strictEqual(mismatch._tag, "DecisionRepositoryError");
      yield* repo.softDelete("r-bad", "2026-12-09T00:00:01.000Z");
    }),
  );

  it.effect("still reads a resolver saved with a project list and clears it on save", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      const sql = yield* SqlClient.SqlClient;
      yield* repo.upsert(resolver("r-legacy"), "2026-12-09T00:00:00.000Z");
      yield* sql`UPDATE decision_resolvers SET grant_json = '{"projectIds":["project-a"],"roles":["worker"],"bots":"none"}' WHERE resolver_id = 'r-legacy'`;
      yield* sql`INSERT INTO decision_resolver_projects (resolver_id, project_id) VALUES ('r-legacy', 'project-a')`;

      const legacy = yield* repo.get("r-legacy");
      assert.deepStrictEqual(legacy?.grant.roles, ["worker"]);
      assert.isTrue((yield* repo.list()).some((r) => r.resolverId === "r-legacy"));

      yield* repo.upsert(resolver("r-legacy"), "2026-12-09T00:00:01.000Z");
      const rows = yield* sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM decision_resolver_projects WHERE resolver_id = 'r-legacy'
      `;
      assert.strictEqual(rows[0]?.n, 0);
      yield* repo.softDelete("r-legacy", "2026-12-09T00:00:02.000Z");
    }),
  );

  it.effect("first answer wins between concurrent resolutions", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      assert.deepStrictEqual(yield* repo.insertRequest(request("d-race")), { kind: "inserted" });

      const resolve = (value: boolean) =>
        repo.resolveRequest({
          decisionId: "d-race",
          status: "resolved",
          value: { type: "boolean", value },
          resolvedBy: { kind: "rule", resolverId: "resolver-req" as DecisionResolverId },
          costNanoUsd: 10,
          inputTokens: 1,
          outputTokens: 1,
          resolvedAt: "2026-12-09T00:00:30.000Z",
        });
      const outcomes = yield* Effect.all([resolve(true), resolve(false)], {
        concurrency: "unbounded",
      });
      assert.deepStrictEqual(outcomes.map((o) => o.kind).toSorted(), [
        "already_resolved",
        "resolved",
      ]);

      const stored = yield* repo.getRequest("d-race");
      assert.strictEqual(stored?.status, "resolved");
      assert.strictEqual(stored?.costNanoUsd, 10);
      assert.strictEqual(stored?.value?.type, "boolean");
    }),
  );

  it.effect("a provisional answer can still be finalized once", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* repo.insertRequest(request("d-prov"));
      const base = {
        decisionId: "d-prov",
        value: { type: "boolean", value: true } as const,
        costNanoUsd: 5,
        inputTokens: 2,
        outputTokens: 3,
        resolvedAt: "2026-12-09T00:00:30.000Z",
      };
      assert.strictEqual(
        (yield* repo.resolveRequest({ ...base, status: "provisional" })).kind,
        "resolved",
      );
      assert.strictEqual(
        (yield* repo.resolveRequest({ ...base, status: "resolved" })).kind,
        "resolved",
      );
      assert.strictEqual(
        (yield* repo.resolveRequest({ ...base, status: "expired" })).kind,
        "already_resolved",
      );
      const stored = yield* repo.getRequest("d-prov");
      assert.strictEqual(stored?.status, "resolved");
      assert.strictEqual(stored?.costNanoUsd, 10);
      assert.strictEqual(stored?.outputTokens, 6);
    }),
  );

  it.effect("finds the earlier request by idempotency key", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* repo.insertRequest(request("d-idem-1", { idempotencyKey: "key-1" }));
      const second = yield* repo.insertRequest(request("d-idem-2", { idempotencyKey: "key-1" }));
      assert.strictEqual(second.kind, "duplicate");
      if (second.kind === "duplicate") assert.strictEqual(second.existing.decisionId, "d-idem-1");
      assert.strictEqual(
        (yield* repo.findByIdempotency("project-req", "key-1"))?.decisionId,
        "d-idem-1",
      );
      assert.isNull(yield* repo.findByIdempotency("project-other", "key-1"));
      assert.isNull(yield* repo.getRequest("d-idem-2"));
    }),
  );

  it.effect("sums a resolver's cost from the month start", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      const add = (id: string, createdAt: string, cost: number) =>
        Effect.gen(function* () {
          yield* repo.insertRequest(request(id, { resolverId: "r-cost", createdAt }));
          yield* repo.resolveRequest({
            decisionId: id,
            status: "resolved",
            value: { type: "boolean", value: true },
            costNanoUsd: cost,
            inputTokens: 0,
            outputTokens: 0,
            resolvedAt: createdAt,
          });
        });
      yield* add("d-cost-old", "2026-11-30T23:59:59.000Z", 1_000);
      yield* add("d-cost-1", "2026-12-01T00:00:00.000Z", 200);
      yield* add("d-cost-2", "2026-12-05T00:00:00.000Z", 300);
      assert.strictEqual(yield* repo.monthCost("r-cost", "2026-12-01T00:00:00.000Z"), 500);
      assert.strictEqual(yield* repo.monthCost("r-none", "2026-12-01T00:00:00.000Z"), 0);
    }),
  );

  it.effect("pages requests newest first with a stable cursor", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      const at = "2026-12-09T01:00:00.000Z";
      for (const [id, createdAt] of [
        ["d-page-a", "2026-12-09T00:59:00.000Z"],
        ["d-page-b", at],
        ["d-page-c", at],
      ] as const) {
        yield* repo.insertRequest(request(id, { projectId: "project-page", createdAt }));
      }
      const first = yield* repo.listRequests("project-page", null, 2);
      assert.deepStrictEqual(
        first.items.map((r) => r.decisionId),
        ["d-page-c", "d-page-b"],
      );
      assert.deepStrictEqual(first.nextCursor, { createdAt: at, decisionId: "d-page-b" });
      const second = yield* repo.listRequests("project-page", first.nextCursor, 2);
      assert.deepStrictEqual(
        second.items.map((r) => r.decisionId),
        ["d-page-a"],
      );
      assert.isNull(second.nextCursor);
    }),
  );
});
