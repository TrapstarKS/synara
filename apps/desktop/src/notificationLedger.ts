// FILE: notificationLedger.ts
// Purpose: One source of truth for desktop alerts: each `host|thread|event` identity is shown
//          once, and the app badge is the sum of what every window still has pending.
// Layer: Desktop main-process state (pure, unit-tested).

const MAX_REMEMBERED_NOTIFICATIONS = 500;
export const MAX_BADGE_COUNT = 99;

/** The bit of an Electron `Notification` the ledger needs to take a shown alert down. */
export interface ClosableNotification {
  close(): void;
}

export class NotificationLedger {
  private readonly shown = new Set<string>();
  /** Alerts still on screen, by identity, with the `host|thread` they belong to. */
  private readonly live = new Map<string, { thread: string; notification: ClosableNotification }>();
  private readonly pendingByOwner = new Map<number, number>();

  /** True the first time an identity is seen; replays and other windows get false. */
  claim(notificationId: string | undefined): boolean {
    const id = notificationId?.trim();
    if (!id) return true;
    if (this.shown.has(id)) return false;
    this.shown.add(id);
    // Sets iterate in insertion order, so the first entry is the oldest.
    if (this.shown.size > MAX_REMEMBERED_NOTIFICATIONS) {
      this.shown.delete(this.shown.values().next().value!);
    }
    return true;
  }

  /** Remembers a shown alert so a read on another client can close it (#294). */
  track(notificationId: string | undefined, thread: string, notification: ClosableNotification) {
    const id = notificationId?.trim();
    if (!id) return;
    this.live.delete(id);
    this.live.set(id, { thread, notification });
    if (this.live.size > MAX_REMEMBERED_NOTIFICATIONS) {
      this.live.delete(this.live.keys().next().value!);
    }
  }

  /**
   * Closes and forgets every alert of one `host|thread`; other threads keep theirs. The
   * identity stays claimed, so a replay of the same event does not raise it again.
   */
  dismissThread(thread: string): number {
    let closed = 0;
    for (const [id, entry] of this.live) {
      if (entry.thread !== thread) continue;
      this.live.delete(id);
      entry.notification.close();
      closed += 1;
    }
    return closed;
  }

  /** Records one window's pending count; returns whether the badge total changed. */
  setPending(ownerId: number, count: unknown): boolean {
    const before = this.badgeCount();
    const value =
      typeof count === "number" && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (value === 0) this.pendingByOwner.delete(ownerId);
    else this.pendingByOwner.set(ownerId, value);
    return this.badgeCount() !== before;
  }

  /** A closed window's pending items leave the badge with it. */
  removeOwner(ownerId: number): boolean {
    return this.setPending(ownerId, 0);
  }

  badgeCount(): number {
    let total = 0;
    for (const count of this.pendingByOwner.values()) total += count;
    return Math.min(total, MAX_BADGE_COUNT);
  }
}
