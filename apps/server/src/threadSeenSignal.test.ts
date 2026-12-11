import { assert, it } from "@effect/vitest";
import { ThreadId } from "@synara/contracts";
import { Effect, Fiber, Stream } from "effect";

import { makeThreadSeenHub } from "./threadSeenSignal";

const seen = (threadId: string, seenAt: string) => ({
  threadId: ThreadId.makeUnsafe(threadId),
  seenAt,
});

it.effect("fans a thread-seen signal out to the other clients but not back to the sender", () =>
  Effect.gen(function* () {
    const hub = makeThreadSeenHub();
    const firstOf = (clientId: number) =>
      hub.subscribe(clientId).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
    const clientOne = yield* firstOf(1);
    const clientTwo = yield* firstOf(2);
    const sender = yield* firstOf(3);
    // Let the forked subscribers attach before anything is published.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    yield* hub.publish(3, seen("thread-a", "2026-12-09T10:00:00.000Z"));
    // The sender only sees what another client publishes after its own signal.
    yield* hub.publish(1, seen("thread-b", "2026-12-09T10:01:00.000Z"));

    const expectedA = { kind: "thread-seen", ...seen("thread-a", "2026-12-09T10:00:00.000Z") };
    const expectedB = { kind: "thread-seen", ...seen("thread-b", "2026-12-09T10:01:00.000Z") };
    assert.deepStrictEqual(yield* Fiber.join(clientOne), [expectedA]);
    assert.deepStrictEqual(yield* Fiber.join(clientTwo), [expectedA]);
    assert.deepStrictEqual(yield* Fiber.join(sender), [expectedB]);
  }),
);

it.effect("replays the newest read per thread to a client that was away", () =>
  Effect.gen(function* () {
    const hub = makeThreadSeenHub();
    yield* hub.publish(1, seen("thread-a", "2026-12-09T10:00:00.000Z"));
    yield* hub.publish(1, seen("thread-a", "2026-12-09T10:05:00.000Z"));
    // An older read never replaces a newer one.
    yield* hub.publish(2, seen("thread-a", "2026-12-09T09:00:00.000Z"));
    yield* hub.publish(2, seen("thread-b", "2026-12-09T10:01:00.000Z"));
    yield* hub.publish(2, seen("thread-c", "not a date"));
    assert.deepStrictEqual(hub.replay(), [
      { kind: "thread-seen", ...seen("thread-a", "2026-12-09T10:05:00.000Z") },
      { kind: "thread-seen", ...seen("thread-b", "2026-12-09T10:01:00.000Z") },
    ]);
  }),
);

it.effect("carries a cleared notification to the other clients and replays the newest one", () =>
  Effect.gen(function* () {
    const hub = makeThreadSeenHub();
    const other = yield* hub.subscribe(2).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    yield* hub.publish(1, seen("thread-a", "2026-12-09T10:05:00.000Z"));
    // A paired computer clears the error badge with a read that is not newer.
    yield* hub.publish(3, {
      ...seen("thread-a", "2026-12-09T10:00:00.000Z"),
      dismissedStatusKey: "Error:turn-1:boom",
    });

    assert.deepStrictEqual(yield* Fiber.join(other), [
      { kind: "thread-seen", ...seen("thread-a", "2026-12-09T10:05:00.000Z") },
    ]);
    // The newest read stays, and the cleared notification is kept for clients that were away.
    assert.deepStrictEqual(hub.replay(), [
      {
        kind: "thread-seen",
        ...seen("thread-a", "2026-12-09T10:05:00.000Z"),
        dismissedStatusKey: "Error:turn-1:boom",
      },
    ]);

    // A later plain read keeps the last cleared notification.
    yield* hub.publish(1, seen("thread-a", "2026-12-09T10:10:00.000Z"));
    assert.deepStrictEqual(hub.replay(), [
      {
        kind: "thread-seen",
        ...seen("thread-a", "2026-12-09T10:10:00.000Z"),
        dismissedStatusKey: "Error:turn-1:boom",
      },
    ]);
  }),
);

it.effect("delivers the cleared notification key live to the other clients", () =>
  Effect.gen(function* () {
    const hub = makeThreadSeenHub();
    const other = yield* hub.subscribe(2).pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    yield* hub.publish(1, {
      ...seen("thread-a", "2026-12-09T10:00:00.000Z"),
      dismissedStatusKey: "Error:turn-1:boom",
    });

    assert.deepStrictEqual(yield* Fiber.join(other), [
      {
        kind: "thread-seen",
        ...seen("thread-a", "2026-12-09T10:00:00.000Z"),
        dismissedStatusKey: "Error:turn-1:boom",
      },
    ]);
  }),
);
