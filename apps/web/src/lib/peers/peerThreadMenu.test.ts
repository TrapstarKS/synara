import { describe, expect, it } from "vitest";

import {
  buildPeerThreadContextMenuItems,
  PEER_THREAD_MENU_OMITTED,
  type PeerThreadMenuInput,
} from "./peerThreadMenu";

// Labels are the keys: the menu only has to pick the right rows here.
const t = (key: string) => key;

function menu(overrides: Partial<PeerThreadMenuInput> = {}) {
  return buildPeerThreadContextMenuItems({
    thread: {},
    isPinned: false,
    isAutoArchiveDisabled: false,
    canClearNotification: false,
    canSnooze: true,
    t,
    ...overrides,
  });
}

const ids = (items: ReturnType<typeof menu>) => items.map((item) => item.id);

describe("buildPeerThreadContextMenuItems", () => {
  it("gives a top-level peer thread the local menu's rows that work over the relay", () => {
    expect(ids(menu())).toEqual([
      "rename",
      "toggle-pin",
      "toggle-auto-archive",
      "mark-unread",
      "snooze",
      "copy-thread-id",
      "archive",
      "delete",
    ]);
  });

  it("leaves out what only works on this computer", () => {
    const all = JSON.stringify(menu());
    for (const omitted of PEER_THREAD_MENU_OMITTED) {
      expect(all).not.toContain(`"id":"${omitted}`);
    }
    expect(PEER_THREAD_MENU_OMITTED).toEqual(
      expect.arrayContaining(["open-path-in-terminal", "copy-path", "handoff", "fork", "hub"]),
    );
  });

  it("nests the snooze choices in one submenu", () => {
    const snooze = menu().find((item) => item.id === "snooze");
    expect(snooze?.children?.map((child) => child.id)).toEqual([
      "snooze-30",
      "snooze-60",
      "snooze-120",
      "snooze-tomorrow",
      "snooze-custom",
    ]);
  });

  it("offers Return now and Reschedule for a snoozed thread", () => {
    const items = menu({ thread: { snoozedUntil: "2026-12-11T09:00:00.000Z" } });
    expect(ids(items).slice(3, 6)).toEqual(["mark-unread", "snooze-cancel", "snooze"]);
    expect(items.find((item) => item.id === "snooze")?.label).toBe("workspace:reschedule");
  });

  it("hides snooze where local threads cannot be snoozed", () => {
    expect(ids(menu({ canSnooze: false }))).not.toContain("snooze");
  });

  it("archives subagents with their parent and carries no auto-archive override for them", () => {
    const items = menu({ thread: { parentThreadId: "parent" } });
    expect(ids(items)).not.toContain("archive");
    expect(ids(items)).not.toContain("toggle-auto-archive");
    expect(ids(items)).toContain("delete");
  });

  it("shows Clear notification only for a dismissible status", () => {
    expect(ids(menu())).not.toContain("clear-notification");
    expect(ids(menu({ canClearNotification: true }))).toContain("clear-notification");
  });

  it("flips the pin and auto-archive labels with the thread's state", () => {
    const off = menu();
    const on = menu({ isPinned: true, isAutoArchiveDisabled: true });
    expect(on.find((item) => item.id === "toggle-pin")?.label).not.toBe(
      off.find((item) => item.id === "toggle-pin")?.label,
    );
    expect(on.find((item) => item.id === "toggle-auto-archive")?.label).toBe(
      "workspace:contextMenu_allowAutoArchive",
    );
    expect(off.find((item) => item.id === "toggle-auto-archive")?.label).toBe(
      "workspace:contextMenu_neverAutoArchive",
    );
  });

  it("marks delete destructive", () => {
    expect(menu().find((item) => item.id === "delete")?.destructive).toBe(true);
  });
});
