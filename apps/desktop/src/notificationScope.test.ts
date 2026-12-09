import { describe, expect, it } from "vitest";
import {
  LOCAL_NOTIFICATION_SCOPE,
  peerThreadMenuAction,
  resolveNotificationScope,
} from "./notificationScope";
import { NotificationLedger } from "./notificationLedger";

describe("resolveNotificationScope", () => {
  it("treats a missing environment as this computer", () => {
    expect(resolveNotificationScope(undefined)).toBe(LOCAL_NOTIFICATION_SCOPE);
    expect(resolveNotificationScope(null)).toBe(LOCAL_NOTIFICATION_SCOPE);
  });

  it("scopes a peer alert by its environment id", () => {
    expect(resolveNotificationScope(" env-peer ")).toEqual({
      scope: "env:env-peer",
      environmentId: "env-peer",
    });
  });

  it("refuses malformed environment ids instead of falling back to local", () => {
    expect(resolveNotificationScope(42)).toBeNull();
    expect(resolveNotificationScope("   ")).toBeNull();
    expect(resolveNotificationScope("a".repeat(257))).toBeNull();
    expect(resolveNotificationScope("env\npeer")).toBeNull();
  });

  it("dedupes a replayed peer event once and keeps peers apart from local", () => {
    const ledger = new NotificationLedger();
    const peer = resolveNotificationScope("env-peer")!;
    const other = resolveNotificationScope("env-other")!;
    const identity = "env-peer|thread-1|turn:turn-1";
    expect(ledger.claim(`${peer.scope}|${identity}`)).toBe(true);
    // A reconnect replays the same shell event: still one alert.
    expect(ledger.claim(`${peer.scope}|${identity}`)).toBe(false);
    expect(ledger.claim(`${other.scope}|${identity}`)).toBe(true);
    expect(ledger.claim(`${LOCAL_NOTIFICATION_SCOPE.scope}|${identity}`)).toBe(true);
  });
});

describe("peerThreadMenuAction", () => {
  it("encodes both ids so a separator inside an id cannot change the target", () => {
    expect(peerThreadMenuAction("env/peer", "thread:1")).toBe(
      "notification-open-peer-thread:env%2Fpeer/thread%3A1",
    );
  });
});
