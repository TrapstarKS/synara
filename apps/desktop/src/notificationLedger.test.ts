import { describe, expect, it } from "vitest";

import { MAX_BADGE_COUNT, NotificationLedger } from "./notificationLedger";

describe("NotificationLedger", () => {
  it("shows each host/thread/event identity once", () => {
    const ledger = new NotificationLedger();
    expect(ledger.claim("local|t1|turn:a")).toBe(true);
    expect(ledger.claim("local|t1|turn:a")).toBe(false);
    expect(ledger.claim("remote-1|t1|turn:a")).toBe(true);
    expect(ledger.claim(undefined)).toBe(true);
    expect(ledger.claim(undefined)).toBe(true);
  });

  it("forgets the oldest identities past its bound", () => {
    const ledger = new NotificationLedger();
    for (let index = 0; index <= 500; index += 1) ledger.claim(`h|t|${index}`);
    expect(ledger.claim("h|t|0")).toBe(true);
    expect(ledger.claim("h|t|500")).toBe(false);
  });

  it("sums pending items across windows and drops closed ones", () => {
    const ledger = new NotificationLedger();
    expect(ledger.setPending(1, 2)).toBe(true);
    expect(ledger.setPending(2, 3)).toBe(true);
    expect(ledger.setPending(2, 3)).toBe(false);
    expect(ledger.badgeCount()).toBe(5);
    expect(ledger.removeOwner(1)).toBe(true);
    expect(ledger.badgeCount()).toBe(3);
    ledger.setPending(2, "x");
    expect(ledger.badgeCount()).toBe(0);
    ledger.setPending(3, 1_000);
    expect(ledger.badgeCount()).toBe(MAX_BADGE_COUNT);
  });
});
