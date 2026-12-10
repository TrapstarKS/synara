import type { ThreadCoordinationTarget, ThreadCoordinationWait } from "@synara/contracts";
import { ThreadId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { collapseCoordinationTargets, dedupeCoordinationWaits } from "./coordinationWaits.ts";

const target = (
  thread: string,
  state: ThreadCoordinationTarget["state"],
  messageId: string | null = null,
): ThreadCoordinationTarget => ({
  threadId: ThreadId.makeUnsafe(thread),
  title: thread,
  provider: "codex",
  runId: null,
  messageId: messageId as ThreadCoordinationTarget["messageId"],
  state,
});
const wait = (
  waitId: string,
  state: ThreadCoordinationWait["state"],
  createdAt: string,
  targets: ThreadCoordinationTarget[],
): ThreadCoordinationWait => ({
  waitId,
  threadId: ThreadId.makeUnsafe("caller"),
  createdAt,
  state,
  cancellable: true,
  targets,
});

describe("collapseCoordinationTargets", () => {
  it("shows each thread once, with its latest pin, while waiting", () => {
    const targets = [
      target("units", "pending", "m1"),
      target("units", "running", "m2"),
      target("units", "queued", "m3"),
      target("map", "completed"),
    ];
    expect(
      collapseCoordinationTargets(targets, "waiting").map((t) => [t.threadId, t.state]),
    ).toEqual([
      ["units", "queued"],
      ["map", "completed"],
    ]);
  });

  it("keeps the newest outcome of a frozen wait", () => {
    const targets = [target("units", "completed", "m1"), target("units", "running", "m2")];
    expect(collapseCoordinationTargets(targets, "dispatching").map((t) => t.state)).toEqual([
      "completed",
    ]);
  });
});

describe("dedupeCoordinationWaits", () => {
  it("keeps a thread only on the waiting card that still waits for it", () => {
    const resuming = wait("resume", "dispatching", "2026-12-10T10:00:00.000Z", [
      target("map", "completed"),
      target("bug", "completed"),
      target("units", "running", "m1"),
      target("units", "interrupted", "m0"),
    ]);
    const waiting = wait("wait", "waiting", "2026-12-10T10:05:00.000Z", [
      target("units", "queued", "m2"),
      target("mob", "running"),
    ]);
    const result = dedupeCoordinationWaits([waiting, resuming]);
    expect(result.map((w) => [w.waitId, w.targets.map((t) => t.threadId)])).toEqual([
      ["wait", ["units", "mob"]],
      ["resume", ["map", "bug", "units"]],
    ]);
    // The resuming card keeps the outcome its pins already reached for the covered thread.
    expect(result[1]!.targets.find((t) => t.threadId === "units")!.state).toBe("interrupted");
  });

  it("hides an older waiting card whose targets are all held by a newer one", () => {
    const older = wait("older", "waiting", "2026-12-10T10:00:00.000Z", [target("a", "running")]);
    const newer = wait("newer", "waiting", "2026-12-10T10:05:00.000Z", [
      target("a", "running"),
      target("b", "running"),
    ]);
    expect(dedupeCoordinationWaits([newer, older]).map((w) => w.waitId)).toEqual(["newer"]);
  });

  it("leaves unrelated waits alone", () => {
    const first = wait("first", "waiting", "2026-12-10T10:00:00.000Z", [target("a", "running")]);
    const second = wait("second", "waiting", "2026-12-10T10:05:00.000Z", [target("b", "running")]);
    expect(dedupeCoordinationWaits([second, first])).toEqual([second, first]);
  });
});
