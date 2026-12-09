import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  classifyLiveSession,
  DONE_AFTER_MS,
  LIVE_WINDOW_MS,
  type LiveSessionEventKind,
  THINK_QUIET_MS,
  TOOL_QUIET_MS,
} from "./classify";

const MINUTE_MS = 60_000;

describe("classifyLiveSession", () => {
  let lastEventAt: number;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00.000Z"));
    lastEventAt = Date.now();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const classify = (lastEventKind: LiveSessionEventKind) =>
    classifyLiveSession({ lastEventKind, lastEventAt, now: Date.now() });

  it("uses the agreed windows", () => {
    expect(LIVE_WINDOW_MS).toBe(30 * MINUTE_MS);
    expect(TOOL_QUIET_MS).toBe(10 * MINUTE_MS);
    expect(THINK_QUIET_MS).toBe(3 * MINUTE_MS);
    expect(DONE_AFTER_MS).toBe(3 * MINUTE_MS);
  });

  it("moves from working to done after 3 minutes without events", () => {
    expect(classify("other")).toBe("working");
    vi.advanceTimersByTime(3 * MINUTE_MS - 1);
    expect(classify("other")).toBe("working");
    vi.advanceTimersByTime(1);
    expect(classify("other")).toBe("done");
  });

  it("treats silent thinking like the done window", () => {
    vi.advanceTimersByTime(2 * MINUTE_MS);
    expect(classify("thinking")).toBe("working");
    vi.advanceTimersByTime(MINUTE_MS);
    expect(classify("thinking")).toBe("done");
  });

  it("keeps a long tool call working up to the tool quiet window", () => {
    vi.advanceTimersByTime(9 * MINUTE_MS);
    expect(classify("tool-pending")).toBe("working");
    vi.advanceTimersByTime(MINUTE_MS);
    expect(classify("tool-pending")).toBe("done");
  });

  it("is done right after the assistant ends its turn", () => {
    expect(classify("turn-complete")).toBe("done");
  });

  it("excludes sessions outside the live window", () => {
    vi.advanceTimersByTime(30 * MINUTE_MS);
    expect(classify("other")).toBe("done");
    vi.advanceTimersByTime(1);
    for (const kind of ["tool-pending", "thinking", "turn-complete", "other"] as const) {
      expect(classify(kind)).toBeNull();
    }
  });

  it("counts a timestamp ahead of the clock as just now", () => {
    lastEventAt = Date.now() + 5 * MINUTE_MS;
    expect(classify("other")).toBe("working");
  });

  it("excludes an unreadable timestamp", () => {
    lastEventAt = Number.NaN;
    expect(classify("tool-pending")).toBeNull();
  });
});
