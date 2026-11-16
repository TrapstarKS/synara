import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installLongPressContextMenu } from "./sidebarThreadRowGestures";

function fire(root: EventTarget, type: string, init: Record<string, unknown> = {}): Event {
  const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), init);
  root.dispatchEvent(event);
  return event;
}

describe("installLongPressContextMenu", () => {
  let root: EventTarget;
  let menus: Array<{ x: number; y: number }>;
  let cleanup: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    // Node has no MouseEvent; the helper only needs the coordinates.
    vi.stubGlobal(
      "MouseEvent",
      class extends Event {
        clientX: number;
        clientY: number;
        constructor(type: string, init: MouseEventInit) {
          super(type, init);
          this.clientX = init.clientX ?? 0;
          this.clientY = init.clientY ?? 0;
        }
      },
    );
    root = new EventTarget();
    menus = [];
    root.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const { clientX: x, clientY: y } = event as MouseEvent;
      menus.push({ x, y });
    });
    cleanup = installLongPressContextMenu(root as HTMLElement)!;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const press = (init: Record<string, unknown> = {}) =>
    fire(root, "pointerdown", {
      pointerType: "touch",
      pointerId: 1,
      clientX: 20,
      clientY: 40,
      ...init,
    });

  it("opens the context menu at the press point and swallows the release", () => {
    press();
    vi.advanceTimersByTime(499);
    expect(menus).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(menus).toEqual([{ x: 20, y: 40 }]);
    fire(root, "pointerup", { pointerId: 1 });
    expect(fire(root, "touchend").defaultPrevented).toBe(true);
    expect(fire(root, "click").defaultPrevented).toBe(true);
    // Only the release right after the long-press is swallowed.
    press();
    fire(root, "pointerup", { pointerId: 1 });
    expect(fire(root, "click").defaultPrevented).toBe(false);
  });

  it("cancels on movement, early release, or a mouse", () => {
    press();
    fire(root, "pointermove", { pointerId: 1, clientX: 31, clientY: 40 });
    press();
    fire(root, "pointerup", { pointerId: 1 });
    press({ pointerType: "mouse" });
    vi.advanceTimersByTime(1_000);
    expect(menus).toEqual([]);
    expect(fire(root, "click").defaultPrevented).toBe(false);
  });

  it("keeps small finger jitter as a long-press", () => {
    press();
    fire(root, "pointermove", { pointerId: 1, clientX: 26, clientY: 46 });
    vi.advanceTimersByTime(500);
    expect(menus).toHaveLength(1);
  });

  it("does not swallow the tap when no row handled the menu", () => {
    const bare = new EventTarget();
    const stop = installLongPressContextMenu(bare as HTMLElement)!;
    fire(bare, "pointerdown", { pointerType: "touch", pointerId: 1, clientX: 0, clientY: 0 });
    vi.advanceTimersByTime(500);
    expect(fire(bare, "click").defaultPrevented).toBe(false);
    stop();
  });
});
