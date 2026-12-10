import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import migration from "../persistence/Migrations/118_GatewayWaits.ts";
import {
  collapseWaitTargetsForResume,
  dropSupersededWaitTargets,
  makeAwaitRepository,
} from "./awaitRepository.ts";

const now = "2026-09-30T22:00:00.000Z";
const wait = (caller: string, targets: string[], turn = `${caller}-turn`) => ({
  waitId: `${caller}:${turn}`,
  callerThreadId: caller,
  callerTurnId: turn,
  requestJson: JSON.stringify({ threadIds: targets, runIds: targets.map(() => null) }),
  targetsJson: JSON.stringify(
    targets.map((threadId) => ({
      pin: { threadId, runId: `${threadId}-run`, messageId: null },
      result: null,
    })),
  ),
  registeredSequence: 1,
  createdAt: now,
});

it.layer(SqlitePersistenceMemory)("durable thread waits", (it) => {
  it.effect("replays concurrent registration and preserves the original pins after restart", () =>
    Effect.gen(function* () {
      const repository = yield* makeAwaitRepository;
      const request = wait("owner-replay", ["child-replay"]);
      const rows = yield* Effect.all(
        [
          repository.reserve(request),
          repository.reserve({ ...request, targetsJson: "[]", registeredSequence: 50 }),
        ],
        { concurrency: "unbounded" },
      );
      expect(rows[0]).toEqual(rows[1]);
      const restarted = yield* makeAwaitRepository;
      expect(yield* restarted.getByScope(request.callerThreadId, request.callerTurnId)).toEqual(
        rows[0],
      );
      const conflict = yield* restarted
        .reserve({ ...request, requestJson: "different" })
        .pipe(Effect.flip);
      expect(conflict.message).toContain("different wait");
      yield* migration;
      expect(yield* restarted.getById(request.waitId)).toEqual(rows[0]);
    }),
  );

  it.effect("tracks each thread once however many follow-ups pinned it", () =>
    Effect.gen(function* () {
      const repository = yield* makeAwaitRepository;
      const scope = {
        callerThreadId: "follow-caller",
        callerTurnId: "follow-turn",
        registeredSequence: 1,
        createdAt: now,
      };
      const threads = Array.from({ length: 20 }, (_, index) => `follow-child-${index}`);
      for (const round of [1, 2, 3]) {
        yield* repository.registerPinned({
          ...scope,
          pins: threads.map((threadId) => ({
            threadId,
            runId: null,
            messageId: `${threadId}:message-${round}`,
          })),
        });
      }
      const row = (yield* repository.getByScope(scope.callerThreadId, scope.callerTurnId))!;
      const stored = JSON.parse(row.targetsJson) as Array<{
        pin: { threadId: string; messageId: string };
        result: null;
      }>;
      expect(stored).toHaveLength(60);
      const live = dropSupersededWaitTargets(stored);
      expect(live).toHaveLength(20);
      expect(new Set(live.map((target) => target.pin.threadId)).size).toBe(20);
      expect(live.every((target) => target.pin.messageId.endsWith("message-3"))).toBe(true);
      // A 21st distinct thread is still refused.
      const refused = yield* repository
        .registerPinned({
          ...scope,
          pins: [{ threadId: "follow-child-extra", runId: null, messageId: "extra" }],
        })
        .pipe(Effect.flip);
      expect(refused.message).toContain("at most 20");
    }),
  );

  it("keeps outcomes owed to the caller and reports a thread once on resume", () => {
    const result = (state: string) => ({ state }) as never;
    const targets = [
      { pin: { threadId: "a", runId: "r1", messageId: null }, result: result("completed") },
      { pin: { threadId: "a", runId: "r2", messageId: null }, result: null },
      { pin: { threadId: "b", runId: "r3", messageId: null }, result: null },
      { pin: { threadId: "b", runId: "r4", messageId: null }, result: null },
    ];
    expect(dropSupersededWaitTargets(targets).map((target) => target.pin.runId)).toEqual([
      "r1",
      "r2",
      "r4",
    ]);
    expect(
      collapseWaitTargetsForResume(dropSupersededWaitTargets(targets)).map(
        (target) => target.pin.runId,
      ),
    ).toEqual(["r1", "r4"]);
  });

  it.effect("rejects direct and transitive cycles atomically", () =>
    Effect.gen(function* () {
      const repository = yield* makeAwaitRepository;
      yield* repository.reserve(wait("cycle-a", ["cycle-b"]));
      yield* repository.reserve(wait("cycle-b", ["cycle-c"]));
      for (const request of [wait("cycle-c", ["cycle-a"]), wait("self", ["self"])]) {
        const failure = yield* repository.reserve(request).pipe(Effect.flip);
        expect(failure.message).toContain("dependency cycle");
        expect(yield* repository.getById(request.waitId)).toBeNull();
      }
      yield* repository.settle("cycle-a:cycle-a-turn", "cancelled", now);
      expect((yield* repository.reserve(wait("cycle-c", ["cycle-a"]))).state).toBe("waiting");
    }),
  );

  it.effect("two concurrent deliveries dispatch once", () =>
    Effect.gen(function* () {
      const repository = yield* makeAwaitRepository;
      const request = wait("race", ["race-child"]);
      yield* repository.reserve(request);
      const restarted = yield* makeAwaitRepository;
      const results = yield* Effect.all(
        [
          repository.prepareDispatch(request.waitId, request.targetsJson, "first"),
          restarted.prepareDispatch(request.waitId, request.targetsJson, "second"),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.filter((result) => result.won)).toHaveLength(1);
      const winner = results.find((result) => result.won)!;
      for (const result of results) {
        expect(result.row?.state).toBe("dispatching");
        expect(result.row?.dispatchJson).toBe(winner.row?.dispatchJson);
      }
    }),
  );

  it.effect(
    "freezes results and the dispatch across competing scans and lost acknowledgements",
    () =>
      Effect.gen(function* () {
        const repository = yield* makeAwaitRepository;
        const request = wait("freeze", ["freeze-child"]);
        yield* repository.reserve(request);
        const first = JSON.stringify([
          { pin: { threadId: "freeze-child" }, result: { summary: "first" } },
        ]);
        const late = JSON.stringify([
          { pin: { threadId: "freeze-child" }, result: { summary: "late" } },
        ]);
        yield* repository.saveTargets(request.waitId, request.targetsJson, first);
        yield* repository.saveTargets(request.waitId, request.targetsJson, late);
        expect((yield* repository.getById(request.waitId))?.targetsJson).toBe(first);
        expect(
          (yield* repository.prepareDispatch(request.waitId, request.targetsJson, "stale")).row
            ?.state,
        ).toBe("waiting");
        const command = JSON.stringify({
          commandId: "fixed",
          createdAt: now,
          message: { text: "first" },
        });
        const prepared = yield* repository.prepareDispatch(request.waitId, first, command);
        const restarted = yield* makeAwaitRepository;
        expect(
          (yield* restarted.prepareDispatch(request.waitId, first, "changed")).row?.dispatchJson,
        ).toBe(command);
        yield* restarted.saveTargets(request.waitId, first, late);
        expect((yield* restarted.getById(request.waitId))?.targetsJson).toBe(first);
        expect(prepared.row?.state).toBe("dispatching");
        yield* restarted.settle(request.waitId, "dispatched", now);
        yield* restarted.settle(request.waitId, "cancelled", now);
        expect((yield* restarted.getById(request.waitId))?.state).toBe("dispatched");
        expect((yield* restarted.pending()).some((row) => row.waitId === request.waitId)).toBe(
          false,
        );
      }),
  );
});
