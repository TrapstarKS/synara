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

  it("closes only the read thread's alerts and keeps their identities claimed", () => {
    const ledger = new NotificationLedger();
    const closed: string[] = [];
    const alert = (name: string) => ({ close: () => closed.push(name) });
    ledger.claim("local|t1|turn:a");
    ledger.track("local|t1|turn:a", "local|t1", alert("t1a"));
    ledger.track("local|t1|turn:b", "local|t1", alert("t1b"));
    ledger.track("local|t2|turn:a", "local|t2", alert("t2a"));
    ledger.track("remote-1|t1|turn:a", "remote-1|t1", alert("r1"));

    expect(ledger.dismissThread("local|t1")).toBe(2);
    expect(closed).toEqual(["t1a", "t1b"]);
    expect(ledger.dismissThread("local|t1")).toBe(0);
    expect(ledger.claim("local|t1|turn:a")).toBe(false);
    expect(ledger.dismissThread("local|t2")).toBe(1);
    expect(closed).toEqual(["t1a", "t1b", "t2a"]);
  });
});
