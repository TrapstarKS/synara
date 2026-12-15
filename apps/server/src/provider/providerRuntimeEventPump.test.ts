import { Cause, Deferred, Effect, Fiber, Layer, Option, Queue, Schema, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  EventId,
  ProviderKind,
  ProviderRuntimeEvent,
  type RuntimeEventRawSource,
  RuntimeItemId,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import { it as effectIt } from "@effect/vitest";
import { TestClock } from "effect/testing";
import { freshMappedRuntimeEvents } from "./providerRuntimeTextBatch.ts";
import { makeAcpContentDeltaEvent } from "./acp/AcpCoreRuntimeEvents.ts";

import {
  coalesceQueuedContentDeltas,
  makeProviderRuntimeEventPumpHealthRegistry,
  runProviderRuntimeEventPump,
  scrubRuntimeEventStreamSecrets,
} from "./providerRuntimeEventPump.ts";
import { ProviderRuntimeEventRepositoryLive } from "../persistence/Layers/ProviderRuntimeEvents.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProviderRuntimeEventRepository } from "../persistence/Services/ProviderRuntimeEvents.ts";
import { makeSecretValueRegistry } from "../secrets/secretValueRegistry.ts";

const THREAD_ID = ThreadId.makeUnsafe("thread-runtime-pump");
const TURN_ID = TurnId.makeUnsafe("turn-runtime-pump");
type ContentDeltaEvent = Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>;
type TextEvent = Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>;

function completedEvent(eventId: string): ProviderRuntimeEvent {
  return {
    type: "turn.completed",
    eventId: EventId.makeUnsafe(eventId),
    provider: "codex",
    createdAt: "2026-07-23T20:00:00.000Z",
    threadId: THREAD_ID,
    turnId: TURN_ID,
    payload: { state: "completed" },
  };
}

function deltaEvent(
  eventId: string,
  delta: string,
  overrides: { threadId?: string; itemId?: string } = {},
): ContentDeltaEvent {
  return {
    type: "content.delta",
    eventId: EventId.makeUnsafe(eventId),
    provider: "codex",
    createdAt: "2026-07-23T20:00:00.000Z",
    threadId: ThreadId.makeUnsafe(overrides.threadId ?? THREAD_ID),
    turnId: TURN_ID,
    itemId: RuntimeItemId.makeUnsafe(overrides.itemId ?? "item-1"),
    raw: {
      source: "codex.app-server.notification",
      method: "item/agentMessage/delta",
      payload: {},
    },
    payload: { streamKind: "assistant_text", delta },
  };
}

function childDeltaEvent(eventId: string, delta: string, childId: string): ContentDeltaEvent {
  return {
    ...deltaEvent(eventId, delta),
    turnId: TurnId.makeUnsafe(`turn-${childId}`),
    parentTurnId: TURN_ID,
    providerRefs: { providerThreadId: childId, providerParentThreadId: "native-parent" },
  };
}

describe("coalesceQueuedContentDeltas", () => {
  it("coalesces interleaved native children routed through the same parent", () => {
    const events = Array.from({ length: 40 }, (_, tick) =>
      Array.from({ length: 20 }, (_, index) =>
        childDeltaEvent(`child-${index}-${tick}`, `${tick},`, `child-${index}`),
      ),
    ).flat();
    const merged = coalesceQueuedContentDeltas(events);

    expect(merged).toHaveLength(20);
    const expected = Array.from({ length: 40 }, (_, tick) => `${tick},`).join("");
    for (const event of merged) {
      expect(event.type === "content.delta" && event.payload.delta).toBe(expected);
    }
  });

  it("keeps child identities distinct even when turn and item ids overlap", () => {
    const first = childDeltaEvent("child-a-1", "a", "child-a");
    const second = { ...childDeltaEvent("child-b-1", "b", "child-b"), turnId: first.turnId };
    const merged = coalesceQueuedContentDeltas([first, second]);

    expect(merged).toEqual([first, second]);
  });

  it("keeps child lifecycle boundaries and parent session fences", () => {
    const childA = childDeltaEvent("child-a-1", "a", "child-a");
    const childB = childDeltaEvent("child-b-1", "b", "child-b");
    const childCompleted = {
      ...completedEvent("child-a-completed"),
      turnId: childA.turnId,
      providerRefs: childA.providerRefs,
    };
    const parentExited: ProviderRuntimeEvent = {
      ...completedEvent("parent-exited"),
      type: "session.exited",
      payload: {},
    };
    const events = [
      childA,
      childB,
      childCompleted,
      childDeltaEvent("child-a-2", "after-completion", "child-a"),
      parentExited,
      childDeltaEvent("child-b-2", "after-exit", "child-b"),
    ];

    expect(coalesceQueuedContentDeltas(events)).toEqual(events);
  });

  it("fences only the child whose lifecycle changed", () => {
    const childA = childDeltaEvent("child-a-1", "a", "child-a");
    const childB = childDeltaEvent("child-b-1", "b", "child-b");
    const merged = coalesceQueuedContentDeltas([
      childA,
      childB,
      { ...completedEvent("child-a-completed"), providerRefs: childA.providerRefs },
      childDeltaEvent("child-a-2", "c", "child-a"),
      childDeltaEvent("child-b-2", "d", "child-b"),
    ]);

    expect(merged.map((event) => event.eventId)).toEqual([
      "child-a-1",
      "child-b-1",
      "child-a-completed",
      "child-a-2",
    ]);
    expect(merged[1]?.type === "content.delta" && merged[1].payload.delta).toBe("bd");
  });

  it.each(["command-output", "nested-collaboration"])("keeps the %s family fence", (kind) => {
    const first = childDeltaEvent("child-a-1", "a", "child-a");
    const fence: ProviderRuntimeEvent =
      kind === "command-output"
        ? {
            ...deltaEvent("parent-output", "output"),
            payload: { streamKind: "command_output", delta: "output" },
          }
        : {
            ...childDeltaEvent("nested-collaboration", "", "child-b"),
            type: "item.started",
            payload: { itemType: "collab_agent_tool_call", status: "inProgress" },
          };
    const events = [first, fence, childDeltaEvent("child-a-2", "b", "child-a")];

    expect(coalesceQueuedContentDeltas(events)).toEqual(events);
  });

  it("keeps parent turn and provider parent changes separate", () => {
    const first = childDeltaEvent("child-a-1", "a", "child-a");
    const nextTurn = {
      ...childDeltaEvent("child-a-2", "b", "child-a"),
      parentTurnId: TurnId.makeUnsafe("new-parent-turn"),
    };
    const nextParent = {
      ...childDeltaEvent("child-a-3", "c", "child-a"),
      parentTurnId: nextTurn.parentTurnId,
      providerRefs: { providerThreadId: "child-a", providerParentThreadId: "new-native-parent" },
    };

    expect(coalesceQueuedContentDeltas([first, nextTurn, nextParent])).toEqual([
      first,
      nextTurn,
      nextParent,
    ]);
  });

  it("merges queued deltas per thread without reordering any thread's events", () => {
    const merged = coalesceQueuedContentDeltas([
      deltaEvent("a1", "Hel"),
      deltaEvent("b1", "x", { threadId: "thread-b" }),
      deltaEvent("a2", "lo"),
      deltaEvent("a3", "!", { itemId: "item-2" }),
      deltaEvent("a4", "?", { itemId: "item-2" }),
      completedEvent("a5"),
      deltaEvent("a6", "late", { itemId: "item-2" }),
      deltaEvent("b2", "y", { threadId: "thread-b" }),
    ]);

    expect(
      merged.map((event) => [
        event.eventId,
        event.type === "content.delta" ? event.payload.delta : event.type,
      ]),
    ).toEqual([
      ["a1", "Hello"],
      ["b1", "xy"],
      ["a3", "!?"],
      ["a5", "turn.completed"],
      ["a6", "late"],
    ]);
    expect(merged[0]?.raw).toBeUndefined();
    expect(merged[4]?.raw).toBeDefined();
  });
});

function requestOpenedEvent(
  eventId: string,
  detail: string,
): Extract<ProviderRuntimeEvent, { readonly type: "request.opened" }> {
  return {
    type: "request.opened",
    eventId: EventId.makeUnsafe(eventId),
    provider: "codex",
    createdAt: "2026-07-23T20:00:00.000Z",
    threadId: THREAD_ID,
    turnId: TURN_ID,
    payload: { requestType: "command_execution_approval", detail },
  };
}

function unmappedEvent(
  eventId: string,
  detail: string,
): Extract<ProviderRuntimeEvent, { readonly type: "event.unmapped" }> {
  return {
    type: "event.unmapped",
    eventId: EventId.makeUnsafe(eventId),
    provider: "codex",
    createdAt: "2026-07-23T20:00:00.000Z",
    threadId: THREAD_ID,
    turnId: TURN_ID,
    payload: { nativeType: "item/future/outputDelta", detail },
  };
}

function textEvent(eventId: string, delta: string): TextEvent {
  return {
    ...completedEvent(eventId),
    type: "content.delta",
    itemId: RuntimeItemId.makeUnsafe("item-runtime-pump"),
    payload: { streamKind: "assistant_text", delta },
    raw: { source: "claude.sdk.message", method: "text_delta", payload: {} },
  };
}

async function processTextBurst(
  events: ReadonlyArray<ProviderRuntimeEvent>,
  provider: ProviderKind = "codex",
  diagnosticSource?: RuntimeEventRawSource,
) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const processed: ProviderRuntimeEvent[] = [];
        const completed = yield* Deferred.make<void>();
        const terminal = { ...completedEvent("burst-terminal"), provider };
        const stream = Stream.fromIterable([...events, terminal]);
        yield* runProviderRuntimeEventPump({
          provider,
          stream: diagnosticSource
            ? freshMappedRuntimeEvents(stream, diagnosticSource).streamEvents
            : stream,
          batchAssistantText: true,
          processEvent: (event) =>
            Effect.sync(() => processed.push(event)).pipe(
              Effect.andThen(
                event.eventId === terminal.eventId
                  ? Deferred.succeed(completed, undefined)
                  : Effect.void,
              ),
              Effect.asVoid,
            ),
          updateHealth: () => {},
        }).pipe(Effect.forkScoped);
        yield* Deferred.await(completed);
        return processed.slice(0, -1);
      }),
    ),
  );
}

describe("providerRuntimeEventPump assistant text batching", () => {
  it.each(ProviderKind.literals)(
    "batches mapped %s text without crossing subagent boundaries",
    async (provider) => {
      const source = (
        {
          codex: "codex.app-server.notification",
          chatgpt: "chatgpt.browser.event",
          claudeAgent: "claude.sdk.message",
          cursor: "acp.jsonrpc",
          antigravity: "acp.jsonrpc",
          grok: "acp.jsonrpc",
          droid: "acp.jsonrpc",
          devin: "acp.jsonrpc",
          omp: "acp.jsonrpc",
          pi: "pi.sdk.event",
          opencode: "opencode.sdk.event",
        } as const satisfies Record<ProviderKind, RuntimeEventRawSource>
      )[provider];
      const minimal = source === "codex.app-server.notification" || source === "claude.sdk.message";
      const delta = (text: string, parent: string): ProviderRuntimeEvent => {
        const base = textEvent(text, text);
        const providerRefs = { providerParentThreadId: parent };
        if (source === "acp.jsonrpc") {
          return makeAcpContentDeltaEvent({
            stamp: { eventId: base.eventId, createdAt: base.createdAt },
            provider,
            threadId: THREAD_ID,
            turnId: TURN_ID,
            itemId: "item-runtime-pump",
            text,
            providerRefs,
            rawPayload: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          });
        }
        return {
          ...base,
          provider,
          providerRefs,
          raw: { source, payload: minimal ? {} : { delta: text } },
        };
      };
      const events = [delta("A", "one"), delta("B", "one"), delta("C", "two")];
      const result = await processTextBurst(events, provider, minimal ? undefined : source);
      expect(result).toMatchObject([
        {
          eventId: "A",
          provider,
          payload: { delta: "AB" },
          providerRefs: { providerParentThreadId: "one" },
          raw: { source, payload: {} },
        },
        {
          eventId: "C",
          provider,
          payload: { delta: "C" },
          providerRefs: { providerParentThreadId: "two" },
        },
      ]);
    },
  );

  it("keeps diagnostic payloads on unmapped sources, turnless text, reasoning and unknown fields", async () => {
    const raw = { source: "pi.sdk.event" as const, payload: { delta: "native" } };
    const base = { ...textEvent("mapped", "A"), provider: "pi" as const, raw };
    const { turnId: _turnId, ...turnless } = base;
    const events = [
      turnless,
      { ...base, raw: { ...raw, source: "acp.jsonrpc" as const } },
      { ...base, payload: { ...base.payload, streamKind: "reasoning_text" as const } },
      { ...base, providerOnly: true },
    ];
    expect(await processTextBurst(events, "pi", raw.source)).toEqual(events);
  });

  it("accepts contiguous text as one immutable event before a terminal boundary", async () => {
    const first = textEvent("text-first", "Hello ");
    const second = { ...textEvent("text-second", "world"), createdAt: "2026-07-23T20:00:00.005Z" };
    expect(await processTextBurst([first, second])).toEqual([
      { ...first, payload: { streamKind: "assistant_text", delta: "Hello world" } },
    ]);
  });

  effectIt.effect(
    "persists the first chunk immediately and keeps the next 40 ms deadline fixed",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const events: ProviderRuntimeEvent[] = [];
          yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream: Stream.fromQueue(queue),
            batchAssistantText: true,
            processEvent: (event) =>
              Effect.sync(() => {
                events.push(event);
              }),
            updateHealth: () => {},
          }).pipe(Effect.forkScoped);
          const first = textEvent("leading", "Ready");
          yield* Queue.offer(queue, first);
          yield* TestClock.adjust("0 millis");
          expect(events).toEqual([first]);
          yield* Queue.offer(queue, textEvent("deadline-first", "A"));
          yield* TestClock.adjust("39 millis");
          expect(events).toEqual([first]);
          yield* Queue.offer(queue, textEvent("deadline-second", "B"));
          yield* TestClock.adjust("1 millis");
          expect(events).toEqual([first, textEvent("deadline-first", "AB")]);
          const next = {
            ...textEvent("new-message", "Next"),
            itemId: RuntimeItemId.makeUnsafe("next"),
          };
          yield* Queue.offer(queue, next);
          yield* TestClock.adjust("0 millis");
          expect(events.at(-1)).toEqual(next);
        }),
      ),
  );

  it.each([
    [
      "thread",
      (event: TextEvent) => ({
        ...event,
        threadId: ThreadId.makeUnsafe("other-thread"),
      }),
    ],
    ["turn", (event: TextEvent) => ({ ...event, turnId: TurnId.makeUnsafe("other-turn") })],
    [
      "item",
      (event: TextEvent) => ({
        ...event,
        itemId: RuntimeItemId.makeUnsafe("other-item"),
      }),
    ],
    ["generation", (event: TextEvent) => ({ ...event, lifecycleGeneration: "other-generation" })],
    [
      "refs",
      (event: TextEvent) => ({
        ...event,
        providerRefs: { providerParentThreadId: "child-parent" },
      }),
    ],
    [
      "reasoning",
      (event: TextEvent) => ({
        ...event,
        payload: { streamKind: "reasoning_text" as const, delta: "B" },
      }),
    ],
    [
      "content index",
      (event: TextEvent) => ({
        ...event,
        payload: { streamKind: "assistant_text" as const, delta: "B", contentIndex: 1 },
      }),
    ],
    [
      "unknown raw metadata",
      (event: TextEvent) => ({
        ...event,
        raw: { source: "claude.sdk.message" as const, payload: { signature: "opaque" } },
      }),
    ],
    [
      "unknown payload metadata",
      (event: TextEvent) => ({
        ...event,
        payload: { streamKind: "assistant_text" as const, delta: "B", providerOnly: true },
      }),
    ],
    ["unknown envelope metadata", (event: TextEvent) => ({ ...event, providerOnly: true })],
    [
      "unknown refs metadata",
      (event: TextEvent) =>
        ({ ...event, providerRefs: { providerOnly: true } }) as unknown as ProviderRuntimeEvent,
    ],
  ] as const)("preserves %s boundaries without coalescing", async (_name, change) => {
    const first = textEvent("boundary-first", "A");
    const second = change(textEvent("boundary-second", "B"));
    expect(await processTextBurst([first, second])).toEqual([first, second]);
  });

  it("passes turnless deltas and unknown metadata through unchanged", async () => {
    const { turnId: _turnId, ...turnless } = textEvent("turnless-first", "A");
    const first = {
      ...turnless,
      raw: { source: "claude.sdk.message" as const, payload: { signature: "same" } },
    };
    const second = {
      ...first,
      eventId: EventId.makeUnsafe("turnless-second"),
      payload: { streamKind: "assistant_text" as const, delta: "B" },
    };
    expect(await processTextBurst([first, second])).toEqual([first, second]);
  });

  it.each(["raw", "payload", "envelope", "refs"] as const)(
    "does not coalesce even identical unknown %s metadata",
    async (where) => {
      const known = textEvent("opaque-first", "A");
      const first = {
        ...known,
        ...(where === "raw"
          ? { raw: { source: "claude.sdk.message", payload: { signature: "opaque" } } }
          : {}),
        ...(where === "payload"
          ? { payload: { streamKind: "assistant_text", delta: "A", opaque: "same" } }
          : {}),
        ...(where === "envelope" ? { opaque: "same" } : {}),
        ...(where === "refs" ? { providerRefs: { opaque: "same" } } : {}),
      } as ProviderRuntimeEvent;
      const second = { ...first, eventId: EventId.makeUnsafe("opaque-second") };
      expect(await processTextBurst([first, second])).toEqual([first, second]);
    },
  );

  it("preserves opaque raw payload objects without enumerable keys", async () => {
    const first = {
      ...textEvent("opaque-object-first", "A"),
      raw: { source: "claude.sdk.message" as const, payload: new Date(0) },
    };
    const second = { ...first, eventId: EventId.makeUnsafe("opaque-object-second") };
    expect(await processTextBurst([first, second])).toEqual([first, second]);
  });

  it("bounds UTF-8 text at 32 KiB and source events at 256", async () => {
    const bytes = await processTextBurst([
      textEvent("bytes-first", "é".repeat(8192)),
      textEvent("bytes-second", "é".repeat(8192)),
      textEvent("bytes-last", "x"),
    ]);
    expect(
      bytes.map((event) =>
        event.type === "content.delta" ? Buffer.byteLength(event.payload.delta) : 0,
      ),
    ).toEqual([32768, 1]);
    const events = await processTextBurst(
      Array.from({ length: 257 }, (_, index) => textEvent(`count-${index}`, "x")),
    );
    expect(
      events.map((event) => (event.type === "content.delta" ? event.payload.delta.length : 0)),
    ).toEqual([256, 1]);
  });

  it("retries the same combined envelope after an uncertain commit before terminal acceptance", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          const attempts: ProviderRuntimeEvent[] = [];
          const first = textEvent("retry-first", "A");
          yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream: Stream.fromIterable([
              first,
              textEvent("retry-second", "B"),
              completedEvent("retry-terminal"),
            ]),
            batchAssistantText: true,
            processEvent: (event) =>
              Effect.gen(function* () {
                attempts.push(event);
                if (attempts.length === 1)
                  return yield* Effect.fail(new Error("commit result uncertain"));
                if (event.type === "turn.completed") yield* Deferred.succeed(done, undefined);
              }),
            updateHealth: () => {},
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 1,
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(done);
          expect(attempts).toHaveLength(3);
          expect(attempts[0]).toBe(attempts[1]);
          expect(attempts[0]?.payload).toEqual({ streamKind: "assistant_text", delta: "AB" });
          expect(attempts[2]?.type).toBe("turn.completed");
        }),
      ),
    );
  });

  effectIt.effect("flushes buffered text on scope interruption", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
        const accepted = yield* Deferred.make<void>();
        const events: ProviderRuntimeEvent[] = [];
        const fiber = yield* runProviderRuntimeEventPump({
          provider: "codex",
          stream: Stream.fromQueue(queue),
          batchAssistantText: true,
          processEvent: (event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(Effect.andThen(Deferred.succeed(accepted, undefined)), Effect.asVoid),
          updateHealth: () => {},
        }).pipe(Effect.forkScoped);
        const first = textEvent("leading", "First");
        yield* Queue.offer(queue, first);
        yield* Deferred.await(accepted);
        const event = textEvent("cancel-buffer", "Keep me");
        yield* Queue.offer(queue, event);
        yield* TestClock.adjust("0 millis");
        expect(events).toEqual([first]);
        yield* Fiber.interrupt(fiber);
        expect(events).toEqual([first, event]);
      }),
    ),
  );

  it.each(["end", "defect"] as const)(
    "flushes pending text before a stream %s and its restart",
    async (mode) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let subscriptions = 0;
            const events: ProviderRuntimeEvent[] = [];
            const done = yield* Deferred.make<void>();
            yield* runProviderRuntimeEventPump({
              provider: "codex",
              stream: Stream.unwrap(
                Effect.sync(() => {
                  subscriptions += 1;
                  if (subscriptions > 1) return Stream.succeed(completedEvent("restart-terminal"));
                  const source = Stream.make(
                    textEvent("restart-first", "A"),
                    textEvent("restart-second", "B"),
                  );
                  return mode === "end"
                    ? source
                    : Stream.concat(source, Stream.die(new Error("source died")));
                }),
              ),
              batchAssistantText: true,
              processEvent: (event) =>
                Effect.sync(() => {
                  events.push(event);
                }).pipe(
                  Effect.andThen(
                    event.type === "turn.completed"
                      ? Deferred.succeed(done, undefined)
                      : Effect.void,
                  ),
                  Effect.asVoid,
                ),
              updateHealth: () => {},
              retryBaseDelayMs: 1,
              retryMaxDelayMs: 1,
            }).pipe(Effect.forkScoped);
            yield* Deferred.await(done);
            expect(events).toHaveLength(2);
            expect(events[0]?.payload).toEqual({ streamKind: "assistant_text", delta: "AB" });
            expect(events[1]?.type).toBe("turn.completed");
          }),
        ),
      );
    },
  );
});

describe("providerRuntimeEventPump", () => {
  it.each([false, true])(
    "admits request timers between busy events (single-event chunks=%s)",
    async (singleEventChunks) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
            const completed = yield* Deferred.make<void>();
            let processed = 0;
            let processedAtRequestArrival: number | undefined;
            let timer: ReturnType<typeof setTimeout> | undefined;
            yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timer)));
            yield* Queue.offerAll(
              queue,
              Array.from({ length: 100 }, (_, index) =>
                deltaEvent(`busy-${index}`, "x", { itemId: `item-${index}` }),
              ),
            );
            yield* runProviderRuntimeEventPump({
              provider: "codex",
              stream: singleEventChunks
                ? Stream.fromQueue(queue).pipe(Stream.rechunk(1))
                : Stream.fromQueue(queue),
              processEvent: () =>
                Effect.sync(() => {
                  processed += 1;
                  if (processed === 1) {
                    timer = setTimeout(() => {
                      processedAtRequestArrival = processed;
                    }, 0);
                  }
                  // Small synchronous event work must not accumulate into one long batch stall.
                  const end = performance.now() + 1;
                  while (performance.now() < end) {
                    // Keep this simulated synchronous callback busy for one millisecond.
                  }
                }).pipe(
                  Effect.andThen(
                    Effect.suspend(() =>
                      processed === 100 ? Deferred.succeed(completed, undefined) : Effect.void,
                    ),
                  ),
                ),
              updateHealth: makeProviderRuntimeEventPumpHealthRegistry(["codex"]).update,
            }).pipe(Effect.forkScoped);
            yield* Deferred.await(completed);
            yield* Effect.sleep(10);

            expect(processed).toBe(100);
            expect(processedAtRequestArrival).toBeDefined();
            expect(processedAtRequestArrival).toBeLessThanOrEqual(20);
          }),
        ),
      );
    },
  );

  it("paces native child streams independently of their shared parent", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const children = Array.from({ length: 20 }, (_, index) => `child-load-${index}`);
          const textByChild = new Map<string, string>();
          let processed = 0;

          yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream: Stream.fromQueue(queue),
            processEvent: (event) =>
              Effect.sync(() => {
                processed += 1;
                if (event.type === "content.delta") {
                  const childId = event.providerRefs?.providerThreadId ?? "";
                  textByChild.set(childId, (textByChild.get(childId) ?? "") + event.payload.delta);
                }
              }),
            updateHealth: makeProviderRuntimeEventPumpHealthRegistry(["codex"]).update,
            deltaCoalesceWindowMs: 50,
          }).pipe(Effect.forkScoped);

          for (let tick = 0; tick < 40; tick += 1) {
            for (const childId of children) {
              yield* Queue.offer(queue, childDeltaEvent(`${childId}-${tick}`, `${tick},`, childId));
            }
            yield* Effect.sleep(10);
          }
          yield* Effect.sleep(400);

          const expected = Array.from({ length: 40 }, (_, tick) => `${tick},`).join("");
          for (const childId of children) expect(textByChild.get(childId)).toBe(expected);
          expect(processed).toBeLessThan(200);
        }),
      ),
    );
  });

  it("bounds per-item processing under many concurrent delta streams", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const threads = Array.from({ length: 15 }, (_, index) => `thread-load-${index}`);
          const textByThread = new Map<string, string>();
          let processed = 0;

          yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream: Stream.fromQueue(queue),
            processEvent: (event) =>
              Effect.sync(() => {
                processed += 1;
                if (event.type === "content.delta") {
                  const previous = textByThread.get(event.threadId) ?? "";
                  textByThread.set(event.threadId, previous + event.payload.delta);
                }
              }),
            updateHealth: makeProviderRuntimeEventPumpHealthRegistry(["codex"]).update,
            deltaCoalesceWindowMs: 50,
          }).pipe(Effect.forkScoped);

          // 15 threads x 40 deltas, one token per thread every 10 ms (~100 tokens/s each).
          for (let tick = 0; tick < 40; tick += 1) {
            for (const threadId of threads) {
              yield* Queue.offer(
                queue,
                deltaEvent(`${threadId}-${tick}`, `${tick},`, { threadId }),
              );
            }
            yield* Effect.sleep(10);
          }
          yield* Effect.sleep(400);

          const expected = Array.from({ length: 40 }, (_, tick) => `${tick},`).join("");
          for (const threadId of threads) expect(textByThread.get(threadId)).toBe(expected);
          // 600 raw deltas over ~400 ms become roughly one event per thread per window.
          expect(processed).toBeLessThan(200);
        }),
      ),
    );
  });

  it("retries the current event before consuming the next queue item", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const completed = yield* Deferred.make<void>();
          const health = makeProviderRuntimeEventPumpHealthRegistry(["codex"]);
          const processed: string[] = [];
          let attempts = 0;

          const fiber = yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream: Stream.fromQueue(queue),
            processEvent: (event) =>
              Effect.gen(function* () {
                attempts += 1;
                if (attempts === 1) {
                  return yield* Effect.fail(new Error("sqlite busy"));
                }
                processed.push(event.eventId);
                yield* Deferred.succeed(completed, undefined);
              }),
            updateHealth: health.update,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 2,
          }).pipe(Effect.forkScoped);

          yield* Queue.offer(queue, completedEvent("event-retried"));
          yield* Deferred.await(completed);
          yield* Effect.sleep(5);
          yield* Fiber.interrupt(fiber);

          expect(attempts).toBe(2);
          expect(processed).toEqual(["event-retried"]);
          expect(health.snapshot()[0]).toMatchObject({
            provider: "codex",
            status: "healthy",
            consecutiveFailures: 0,
          });
        }),
      ),
    );
  });

  it("restarts an Adapter stream that dies unexpectedly", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const completed = yield* Deferred.make<void>();
          const health = makeProviderRuntimeEventPumpHealthRegistry(["codex"]);
          let subscriptions = 0;

          const stream = Stream.unwrap(
            Effect.sync(() => {
              subscriptions += 1;
              return subscriptions === 1
                ? Stream.die(new Error("adapter stream defect"))
                : Stream.fromQueue(queue);
            }),
          );
          const fiber = yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream,
            processEvent: () => Deferred.succeed(completed, undefined).pipe(Effect.asVoid),
            updateHealth: health.update,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 2,
          }).pipe(Effect.forkScoped);

          yield* Queue.offer(queue, completedEvent("event-after-restart"));
          yield* Deferred.await(completed);
          yield* Effect.sleep(5);
          yield* Fiber.interrupt(fiber);

          expect(subscriptions).toBeGreaterThanOrEqual(2);
          expect(health.snapshot()[0]?.status).toBe("healthy");
        }),
      ),
    );
  });

  it("quarantines a permanent event failure and continues with later events", async () => {
    class PermanentEventError extends Error {}

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const completed = yield* Deferred.make<void>();
          const health = makeProviderRuntimeEventPumpHealthRegistry(["codex"]);
          const processed: string[] = [];
          const quarantined: string[] = [];

          const fiber = yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream: Stream.fromQueue(queue),
            processEvent: (event) =>
              event.eventId === "event-poison"
                ? Effect.fail(new PermanentEventError("invalid canonical event"))
                : Effect.sync(() => processed.push(event.eventId)).pipe(
                    Effect.andThen(Deferred.succeed(completed, undefined)),
                    Effect.asVoid,
                  ),
            updateHealth: health.update,
            isPermanentFailure: (cause) =>
              Option.match(Cause.findErrorOption(cause), {
                onNone: () => false,
                onSome: (error) => error instanceof PermanentEventError,
              }),
            quarantineEvent: (event) =>
              Effect.sync(() => {
                quarantined.push(event.eventId);
              }),
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 2,
          }).pipe(Effect.forkScoped);

          yield* Queue.offerAll(queue, [
            completedEvent("event-poison"),
            completedEvent("event-after-poison"),
          ]);
          yield* Deferred.await(completed);
          yield* Effect.sleep(5);
          yield* Fiber.interrupt(fiber);

          expect(processed).toEqual(["event-after-poison"]);
          expect(quarantined).toEqual(["event-poison"]);
          expect(health.snapshot()[0]).toMatchObject({
            status: "degraded",
            quarantinedEvents: 1,
            lastQuarantinedEventId: "event-poison",
          });
        }),
      ),
    );
  });

  it.each([false, true])(
    "normalizes diagnostic details without changing approval args (batching: %s)",
    async (batchAssistantText) => {
      const requestedCommand = "  printf 'ready'  \n";
      const request = {
        ...requestOpenedEvent("request-trim", requestedCommand),
        payload: {
          requestType: "command_execution_approval" as const,
          detail: requestedCommand,
          args: { command: requestedCommand },
        },
      };
      const unmapped = unmappedEvent("unmapped-trim", "  raw tool output\n");
      const emptyRequest = requestOpenedEvent("request-empty", "   \n");
      const emptyUnmapped = unmappedEvent("unmapped-empty", "   \n");
      const unchanged = requestOpenedEvent("request-unchanged", "already normalized");
      const events = [request, unmapped, emptyRequest, emptyUnmapped, unchanged];

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
            const completed = yield* Deferred.make<void>();
            const processed: ProviderRuntimeEvent[] = [];
            let firstRequestAttempts = 0;
            yield* runProviderRuntimeEventPump({
              provider: "codex",
              stream: Stream.fromQueue(queue),
              batchAssistantText,
              processEvent: (event) =>
                Effect.gen(function* () {
                  processed.push(event);
                  if (event.eventId === request.eventId && firstRequestAttempts++ === 0) {
                    return yield* Effect.fail(new Error("transient persistence failure"));
                  }
                  if (event.eventId === unchanged.eventId) {
                    yield* Deferred.succeed(completed, undefined);
                  }
                }),
              updateHealth: () => {},
              retryBaseDelayMs: 1,
              retryMaxDelayMs: 1,
            }).pipe(Effect.forkScoped);

            yield* Queue.offerAll(queue, events);
            yield* Deferred.await(completed);

            expect(processed).toEqual([
              { ...request, payload: { ...request.payload, detail: requestedCommand.trim() } },
              { ...request, payload: { ...request.payload, detail: requestedCommand.trim() } },
              { ...unmapped, payload: { ...unmapped.payload, detail: "raw tool output" } },
              { ...emptyRequest, payload: { ...emptyRequest.payload, detail: undefined } },
              { ...emptyUnmapped, payload: { ...emptyUnmapped.payload, detail: undefined } },
              unchanged,
            ]);
            const encodeEvent = Schema.encodeSync(Schema.fromJsonString(ProviderRuntimeEvent));
            const serialized = processed.map((event) => encodeEvent(event));
            expect(JSON.parse(serialized[3]!).payload).not.toHaveProperty("detail");
            expect(JSON.parse(serialized[4]!).payload).not.toHaveProperty("detail");
            expect(processed[0]).toBe(processed[1]);
            expect(processed.at(-1)).toBe(unchanged);
            expect(request.payload.detail).toBe(requestedCommand);
            expect(unmapped.payload.detail).toBe("  raw tool output\n");
          }),
        ),
      );
    },
  );

  it("heals a degraded pump after sustained successful processing", async () => {
    class PermanentEventError extends Error {}

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
          const completed = yield* Deferred.make<void>();
          const health = makeProviderRuntimeEventPumpHealthRegistry(["codex"]);
          const processed: string[] = [];

          const fiber = yield* runProviderRuntimeEventPump({
            provider: "codex",
            stream: Stream.fromQueue(queue),
            processEvent: (event) =>
              event.eventId === "event-poison"
                ? Effect.fail(new PermanentEventError("invalid canonical event"))
                : Effect.sync(() => {
                    processed.push(event.eventId);
                  }).pipe(
                    Effect.andThen(
                      event.eventId === "event-heal-3"
                        ? Deferred.succeed(completed, undefined).pipe(Effect.asVoid)
                        : Effect.void,
                    ),
                  ),
            updateHealth: health.update,
            isPermanentFailure: (cause) =>
              Option.match(Cause.findErrorOption(cause), {
                onNone: () => false,
                onSome: (error) => error instanceof PermanentEventError,
              }),
            quarantineEvent: () => Effect.void,
            retryBaseDelayMs: 1,
            retryMaxDelayMs: 2,
            degradedHealAfterSuccesses: 3,
          }).pipe(Effect.forkScoped);

          yield* Queue.offerAll(queue, [
            completedEvent("event-poison"),
            completedEvent("event-heal-1"),
            completedEvent("event-heal-2"),
            completedEvent("event-heal-3"),
          ]);
          yield* Deferred.await(completed);
          yield* Effect.sleep(5);
          yield* Fiber.interrupt(fiber);

          expect(processed).toEqual(["event-heal-1", "event-heal-2", "event-heal-3"]);
          // Healed: no longer degraded, but the quarantine forensics survive.
          expect(health.snapshot()[0]).toMatchObject({
            status: "healthy",
            quarantinedEvents: 0,
            lastQuarantinedEventId: "event-poison",
          });
        }),
      ),
    );
  });
});

describe("scrubRuntimeEventStreamSecrets", () => {
  // Fake values only; never a real credential.
  const SECRET = "sk-fake-0123456789abcdef";
  const secrets = (() => {
    const { registry } = makeSecretValueRegistry();
    Effect.runSync(registry.register(SECRET));
    return registry;
  })();
  const scrubAll = (events: ReadonlyArray<ProviderRuntimeEvent>) =>
    Effect.runPromise(
      Stream.fromIterable(events).pipe(
        (stream) => scrubRuntimeEventStreamSecrets(stream, secrets),
        Stream.runCollect,
      ),
    ).then((chunk) => [...chunk]);

  it("redacts secret split across deltas and keeps text without a secret prefix unheld", async () => {
    const out = await scrubAll([
      deltaEvent("d1", "plain text "),
      deltaEvent("d2", "token sk-fake-0123"),
      deltaEvent("d3", "456789"),
      deltaEvent("d4", "abcdef done"),
      completedEvent("done"),
    ]);
    expect(out.map((event) => event.eventId)).toEqual(["d1", "d2", "done"]);
    expect((out[1] as TextEvent).payload.delta).toBe("token [redacted] done");
    expect(out[1]?.raw).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("0123456789");
  });

  it("redacts registered values in tool output and raw payloads", async () => {
    const event: ProviderRuntimeEvent = {
      ...completedEvent("item"),
      type: "item.completed",
      raw: { source: "codex.app-server.notification", payload: { env: `KEY=${SECRET}` } },
      payload: { itemType: "command_execution", detail: `echo ${SECRET}` },
    } as ProviderRuntimeEvent;
    const [scrubbed] = await scrubAll([event]);
    expect(JSON.stringify(scrubbed)).not.toContain(SECRET);
    expect(JSON.stringify(scrubbed)).toContain("echo [redacted]");
  });

  it("releases a held prefix at stream end and before another event of the thread", async () => {
    const out = await scrubAll([deltaEvent("d1", "ends with sk-"), completedEvent("done")]);
    expect(out.map((event) => event.eventId)).toEqual(["d1", "done"]);
    const tail = await scrubAll([deltaEvent("d1", "ends with sk-")]);
    expect((tail[0] as TextEvent).payload.delta).toBe("ends with sk-");
  });

  effectIt.effect("persists assistant delta with registered secret redacted in SQLite", () =>
    Effect.gen(function* () {
      const journal = yield* ProviderRuntimeEventRepository;
      yield* Stream.fromIterable([
        deltaEvent("sql-1", `key ${SECRET.slice(0, 7)}`),
        deltaEvent("sql-2", `${SECRET.slice(7)} end`),
        completedEvent("sql-done"),
      ]).pipe(
        (stream) => scrubRuntimeEventStreamSecrets(stream, secrets),
        Stream.runForEach((event) => journal.append(event)),
      );
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
      `;
      let dump = "";
      for (const { name } of tables) {
        dump += JSON.stringify(yield* sql.unsafe(`SELECT * FROM "${name}"`));
      }
      expect(dump).toContain("key [redacted] end");
      expect(dump).not.toContain(SECRET.slice(7));
    }).pipe(
      Effect.provide(
        ProviderRuntimeEventRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
      ),
    ),
  );
});
