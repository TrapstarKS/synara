import { assert, it } from "@effect/vitest";
import {
  IsoDateTime,
  ProjectAgentProposalId,
  ProjectAgentRequestId,
  ProjectId,
  ThreadId,
  type HubProposal,
} from "@synara/contracts";
import { Effect, Layer, Option } from "effect";

import { SqlitePersistenceMemory } from "./Sqlite.ts";
import { ProjectAgentProposalRepositoryLive } from "./ProjectAgentProposalRepository.ts";
import { ProjectAgentProposalRepository } from "../Services/ProjectAgentProposalRepository.ts";

const layer = it.layer(
  ProjectAgentProposalRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);

const at = (value: string) => IsoDateTime.makeUnsafe(value);

const proposal = (id: string, callerThreadId = "coordinator"): HubProposal => ({
  proposalId: ProjectAgentProposalId.makeUnsafe(id),
  kind: "update",
  state: "pending",
  callerThreadId: ThreadId.makeUnsafe(callerThreadId),
  targetProjectId: ProjectId.makeUnsafe("hub"),
  baseRevision: 3,
  payload: { name: "Renamed hub", expectedRevision: 3 },
  createdAt: at(`2026-12-09T00:00:0${id.at(-1)}.000Z`),
});

const requestId = (value: string) => ProjectAgentRequestId.makeUnsafe(value);

layer("ProjectAgentProposalRepository", (it) => {
  it.effect("replays the same proposal for the same requestId", () =>
    Effect.gen(function* () {
      const repo = yield* ProjectAgentProposalRepository;
      const expiresAt = at("2026-12-10T00:00:00.000Z");
      const first = yield* repo.insertOrGet({
        proposal: proposal("replay-1"),
        requestId: requestId("r1"),
        expiresAt,
      });
      const replay = yield* repo.insertOrGet({
        proposal: proposal("replay-2"),
        requestId: requestId("r1"),
        expiresAt,
      });

      assert.isTrue(first.created);
      assert.isFalse(replay.created);
      assert.deepEqual(replay.proposal, first.proposal);
      assert.deepEqual(first.proposal, proposal("replay-1"));
      assert.isTrue(Option.isNone(yield* repo.get(ProjectAgentProposalId.makeUnsafe("replay-2"))));
      // The same requestId from another thread is a different request.
      const other = yield* repo.insertOrGet({
        proposal: proposal("replay-3", "other-thread"),
        requestId: requestId("r1"),
        expiresAt,
      });
      assert.isTrue(other.created);
      assert.deepEqual(
        (yield* repo.listPending({ callerThreadId: ThreadId.makeUnsafe("coordinator") })).map(
          (p) => p.proposalId,
        ),
        ["replay-1"],
      );
    }),
  );

  it.effect("only one resolver wins", () =>
    Effect.gen(function* () {
      const repo = yield* ProjectAgentProposalRepository;
      const { proposal: stored } = yield* repo.insertOrGet({
        proposal: proposal("race-1"),
        requestId: requestId("race"),
        expiresAt: at("2026-12-10T00:00:00.000Z"),
      });
      const resolve = (to: "applied" | "dismissed") =>
        repo.markResolved({
          proposalId: stored.proposalId,
          from: "pending",
          to,
          resolvedAt: at("2026-12-09T01:00:00.000Z"),
        });

      const wins = yield* Effect.all([resolve("applied"), resolve("dismissed")], {
        concurrency: "unbounded",
      });

      assert.deepEqual(
        wins.filter((won) => won),
        [true],
      );
      const resolved = Option.getOrThrow(yield* repo.get(stored.proposalId));
      assert.strictEqual(resolved.state, wins[0] ? "applied" : "dismissed");
      assert.strictEqual(resolved.resolvedAt, "2026-12-09T01:00:00.000Z");
      assert.isFalse(yield* resolve("applied"));
    }),
  );

  it.effect("expires stale pending proposals", () =>
    Effect.gen(function* () {
      const repo = yield* ProjectAgentProposalRepository;
      yield* repo.insertOrGet({
        proposal: proposal("stale-1", "expiry-thread"),
        requestId: requestId("old"),
        expiresAt: at("2026-12-09T02:00:00.000Z"),
      });
      yield* repo.insertOrGet({
        proposal: proposal("stale-2", "expiry-thread"),
        requestId: requestId("fresh"),
        expiresAt: at("2026-12-09T04:00:00.000Z"),
      });

      const expired = yield* repo.expireStale(at("2026-12-09T03:00:00.000Z"));

      assert.deepEqual(
        expired.map((p) => [p.proposalId, p.state, p.resolvedAt]),
        [["stale-1", "expired", "2026-12-09T03:00:00.000Z"]],
      );
      assert.deepEqual(
        (yield* repo.listPending({ callerThreadId: ThreadId.makeUnsafe("expiry-thread") })).map(
          (p) => p.proposalId,
        ),
        ["stale-2"],
      );
      assert.deepEqual(yield* repo.expireStale(at("2026-12-09T03:00:00.000Z")), []);
    }),
  );
});
