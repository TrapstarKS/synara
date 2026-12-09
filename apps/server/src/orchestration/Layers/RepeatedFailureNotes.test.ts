import { ThreadId } from "@synara/contracts";
import { Effect, Layer, ServiceMap } from "effect";
import { describe, expect, it } from "vitest";

import { RepeatedFailureNotes } from "../Services/RepeatedFailureNotes.ts";
import { makeRepeatedFailureNotes, RepeatedFailureNotesLive } from "./RepeatedFailureNotes.ts";

const threadId = ThreadId.makeUnsafe("thread-notes");

describe("RepeatedFailureNotes", () => {
  it("note delivered once: consume spends the latched note", () => {
    const notes = makeRepeatedFailureNotes();
    Effect.runSync(notes.latch(threadId, "sig-a"));
    expect(Effect.runSync(notes.pending(threadId))).toBe("sig-a");
    expect(Effect.runSync(notes.consume(threadId, "sig-a"))).toBe(true);
    expect(Effect.runSync(notes.pending(threadId))).toBeNull();
    expect(Effect.runSync(notes.consume(threadId, "sig-a"))).toBe(false);
  });

  it("no note without suspicion", () => {
    const notes = makeRepeatedFailureNotes();
    expect(Effect.runSync(notes.pending(threadId))).toBeNull();
    expect(Effect.runSync(notes.consume(threadId, "sig-a"))).toBe(false);
  });

  it("keeps a newer signature latched while an older delivery is in flight", () => {
    const notes = makeRepeatedFailureNotes();
    Effect.runSync(notes.latch(threadId, "sig-a"));
    Effect.runSync(notes.latch(threadId, "sig-b"));
    expect(Effect.runSync(notes.consume(threadId, "sig-a"))).toBe(false);
    expect(Effect.runSync(notes.pending(threadId))).toBe("sig-b");
  });

  it("stops after an ignored note and settles after a clean turn", () => {
    const notes = makeRepeatedFailureNotes();
    expect(Effect.runSync(notes.recordSuspicion(threadId, "sig-a"))).toBe("note");
    expect(Effect.runSync(notes.consume(threadId, "sig-a"))).toBe(true);
    expect(Effect.runSync(notes.recordSuspicion(threadId, "sig-a"))).toBe("stop");
    expect(Effect.runSync(notes.pending(threadId))).toBeNull();
    // The stop spent the record: the next suspicion owes a fresh note.
    expect(Effect.runSync(notes.recordSuspicion(threadId, "sig-b"))).toBe("note");
    expect(Effect.runSync(notes.consume(threadId, "sig-b"))).toBe(true);
    Effect.runSync(notes.settle(threadId));
    expect(Effect.runSync(notes.recordSuspicion(threadId, "sig-b"))).toBe("note");
  });

  it("does not stop without a delivered note", () => {
    const notes = makeRepeatedFailureNotes();
    expect(Effect.runSync(notes.recordSuspicion(threadId, "sig-a"))).toBe("note");
    expect(Effect.runSync(notes.recordSuspicion(threadId, "sig-a"))).toBe("note");
    expect(Effect.runSync(notes.pending(threadId))).toBe("sig-a");
  });

  it("shares one store between layers that each provide the live layer", async () => {
    class Writer extends ServiceMap.Service<Writer, { readonly latch: Effect.Effect<void> }>()(
      "test/RepeatedFailureNotes/Writer",
    ) {}
    class Reader extends ServiceMap.Service<
      Reader,
      { readonly pending: Effect.Effect<string | null> }
    >()("test/RepeatedFailureNotes/Reader") {}
    const writer = Layer.effect(
      Writer,
      Effect.map(Effect.service(RepeatedFailureNotes), (notes) => ({
        latch: notes.latch(threadId, "sig-shared"),
      })),
    ).pipe(Layer.provide(RepeatedFailureNotesLive));
    const reader = Layer.effect(
      Reader,
      Effect.map(Effect.service(RepeatedFailureNotes), (notes) => ({
        pending: notes.pending(threadId),
      })),
    ).pipe(Layer.provide(RepeatedFailureNotesLive));

    const pending = await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* Writer).latch;
        return yield* (yield* Reader).pending;
      }).pipe(Effect.provide(Layer.mergeAll(writer, reader))),
    );
    expect(pending).toBe("sig-shared");
  });
});
