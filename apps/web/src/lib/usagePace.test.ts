import { describe, expect, it } from "vitest";

import { deriveUsagePace } from "./usagePace";

const FIVE_HOURS = 300;
const WEEK = 10_080;

describe("deriveUsagePace", () => {
  it("returns null without reset timing context", () => {
    expect(deriveUsagePace({ remainingPercent: 85 })).toBeNull();
  });

  it("shows reserve when usage is slower than the elapsed window pace", () => {
    const resetMs = Date.parse("2026-06-09T15:00:00.000Z");
    const periodDurationMs = FIVE_HOURS * 60_000;
    const nowMs = resetMs - Math.round(periodDurationMs * 0.12);
    const pace = deriveUsagePace({
      remainingPercent: 85,
      resetsAt: new Date(resetMs).toISOString(),
      windowDurationMins: FIVE_HOURS,
      nowMs,
    });

    expect(pace?.status).toBe("ahead");
    expect(pace?.expectedRemainingPercent).toBeCloseTo(12);
    expect(pace?.amountText).toBe("73% in reserve");
    expect(pace?.etaText).toBe("Lasts until reset");
  });

  it("still shows pace for very early five-hour windows", () => {
    const resetMs = Date.parse("2026-06-09T15:00:00.000Z");
    const periodDurationMs = FIVE_HOURS * 60_000;
    const nowMs = resetMs - Math.round(periodDurationMs * 0.98);
    const pace = deriveUsagePace({
      remainingPercent: 91,
      resetsAt: new Date(resetMs).toISOString(),
      windowDurationMins: FIVE_HOURS,
      nowMs,
    });

    expect(pace?.status).toBe("behind");
    expect(pace?.expectedRemainingPercent).toBeCloseTo(98);
    expect(pace?.amountText).toBe("7% in deficit");
    expect(pace?.deficitText).toBe("7% in deficit");
    expect(pace?.reserveText).toBeNull();
    expect(pace?.deltaPercent).toBeGreaterThan(0);
  });

  it("shows the small real reserve right after a weekly reset", () => {
    const resetMs = Date.parse("2026-06-15T18:00:00.000Z");
    // 6d 23h until reset: one hour into the week, nothing used yet.
    const nowMs = resetMs - (6 * 24 + 23) * 60 * 60_000;
    const pace = deriveUsagePace({
      remainingPercent: 100,
      resetsAt: new Date(resetMs).toISOString(),
      windowDurationMins: WEEK,
      nowMs,
    });

    expect(pace?.status).toBe("ahead");
    expect(pace?.expectedRemainingPercent).toBeGreaterThan(99);
    expect(pace?.deltaPercent).toBeLessThan(0);
    expect(pace?.reserveText).toBe("0.6% in reserve");
    expect(pace?.deficitText).toBeNull();
    expect(pace?.amountText).toBe("0.6% in reserve");
  });

  it("shows deficit and run-out timing when usage is faster than the elapsed window pace", () => {
    const resetMs = Date.parse("2026-06-15T18:00:00.000Z");
    const periodDurationMs = WEEK * 60_000;
    const nowMs = resetMs - Math.round(periodDurationMs * 0.22);
    const pace = deriveUsagePace({
      remainingPercent: 18,
      resetsAt: new Date(resetMs).toISOString(),
      windowDurationMins: WEEK,
      nowMs,
    });

    expect(pace?.status).toBe("behind");
    expect(pace?.expectedRemainingPercent).toBeCloseTo(22);
    expect(pace?.amountText).toBe("4% in deficit");
    expect(pace?.etaText).toMatch(/^Runs out in /u);
  });

  it("hides tiny rounded reserve or deficit labels", () => {
    const resetMs = Date.parse("2026-06-09T15:00:00.000Z");
    const periodDurationMs = FIVE_HOURS * 60_000;
    const nowMs = resetMs - Math.round(periodDurationMs * 0.5);
    const pace = deriveUsagePace({
      remainingPercent: 49.96,
      resetsAt: new Date(resetMs).toISOString(),
      windowDurationMins: FIVE_HOURS,
      nowMs,
    });

    expect(pace?.amountText).toBeNull();
  });
});
