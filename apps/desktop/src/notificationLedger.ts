// FILE: notificationLedger.ts
// Purpose: One source of truth for desktop alerts: each `host|thread|event` identity is shown
//          once, and the app badge is the sum of what every window still has pending.
// Layer: Desktop main-process state (pure, unit-tested).

const MAX_REMEMBERED_NOTIFICATIONS = 500;
export const MAX_BADGE_COUNT = 99;

export class NotificationLedger {
  private readonly shown = new Set<string>();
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
