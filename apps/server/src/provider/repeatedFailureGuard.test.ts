import { describe, expect, it } from "vitest";

import {
  normalizeFailureText,
  REPEATED_FAILURE_THRESHOLD,
  REPEATED_FAILURE_WINDOW,
  RepeatedFailureGuard,
  type RepeatedFailureEvent,
} from "./repeatedFailureGuard.ts";

const fail = (target: string, error: string): RepeatedFailureEvent => ({
  kind: "Bash",
  target,
  ok: false,
  error,
});

describe("RepeatedFailureGuard", () => {
  it("fires on 3 identical failures in 8", () => {
    const guard = new RepeatedFailureGuard();
    const results = [
      guard.record(fail("bun run test", "\u001b[31mFAIL\u001b[0m 2 tests in 1.2s /tmp/a1b2/x.ts")),
      guard.record(fail("ls", "no such file")),
      guard.record(fail("bun  run test", "FAIL 2 tests in 3.4s /tmp/zz99/x.ts")),
      guard.record(fail("bun run test", "FAIL 2 tests in 812ms /tmp/q/x.ts")),
    ];
    expect(results.map((r) => r.suspicious)).toEqual([false, false, false, true]);
    expect(results[3]!.count).toBe(REPEATED_FAILURE_THRESHOLD);
    expect(results[3]!.signature).toBe(results[0]!.signature);
  });

  it("different actions do not fire", () => {
    const guard = new RepeatedFailureGuard();
    for (const target of ["a", "b", "c", "d"]) {
      expect(guard.record(fail(target, "boom")).suspicious).toBe(false);
    }
    expect(guard.record({ kind: "Read", target: "a", ok: false, error: "boom" }).suspicious).toBe(
      false,
    );
  });

  it("below threshold does not fire", () => {
    const guard = new RepeatedFailureGuard();
    expect(guard.record(fail("x", "e")).suspicious).toBe(false);
    expect(guard.record(fail("x", "e")).suspicious).toBe(false);
    // The first failure slides out of the window before the third arrives.
    for (let i = 0; i < REPEATED_FAILURE_WINDOW - 2; i++) guard.record(fail(`other-${i}`, "e"));
    expect(guard.record(fail("x", "e")).count).toBe(2);
  });

  it("red test with an edit between attempts does not fire", () => {
    const guard = new RepeatedFailureGuard();
    for (let i = 0; i < 5; i++) {
      expect(guard.record(fail("bun run test", "expected 1 to be 2")).suspicious).toBe(false);
      guard.record({ kind: "Edit", target: "src/a.ts", ok: true, mutating: true });
    }
  });

  it("a different error or a success for the action resets it", () => {
    const guard = new RepeatedFailureGuard();
    guard.record(fail("t", "error A"));
    guard.record(fail("t", "error A"));
    expect(guard.record(fail("t", "error B")).count).toBe(1);
    expect(guard.record(fail("t", "error A")).count).toBe(1);
    guard.record(fail("t", "error A"));
    guard.record({ kind: "Bash", target: "t", ok: true });
    expect(guard.record(fail("t", "error A")).count).toBe(1);
    guard.reset();
    expect(guard.record(fail("t", "error A")).count).toBe(1);
  });

  it("normalizes ANSI, temp paths, durations and numbers", () => {
    expect(
      normalizeFailureText("\u001b[1mErr\u001b[0m line 12 after 30ms in /var/folders/ab/T/x"),
    ).toBe("Err line # after <duration> in <tmp>");
  });
});
