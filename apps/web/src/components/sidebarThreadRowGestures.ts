// FILE: sidebarThreadRowGestures.ts
// Purpose: Single source for the pointer gestures every sidebar thread row shares —
//          double-click (plus touch double-tap) rename and right-click context menu —
//          so the classic list, the pinned list, and the activity feed behave alike —
//          plus the touch long-press that stands in for right-click on phones.
// Layer: Sidebar UI helper
// Exports: createSidebarThreadRowGestures, installLongPressContextMenu,
//          SidebarRowContextMenuPosition, SidebarThreadRowGestureProps

import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";

import type { ThreadId } from "@synara/contracts";

export type SidebarRowContextMenuPosition = { x: number; y: number };

export type SidebarThreadRowGestureProps = {
  onDoubleClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
};

/**
 * Builds the gesture props for one thread row. Both gestures stop propagation so a
 * row nested inside a project/group block never opens two menus (or renames while
 * its container also reacts).
 */
export function createSidebarThreadRowGestures({
  threadId,
  onRename,
  onRenamePointerUp,
  onContextMenu,
}: {
  threadId: ThreadId;
  onRename: (threadId: ThreadId) => void;
  /** Touch/pen double-tap fallback: pointer events, not dblclick, on touch devices. */
  onRenamePointerUp: (event: ReactPointerEvent<HTMLElement>, threadId: ThreadId) => void;
  onContextMenu: (threadId: ThreadId, position: SidebarRowContextMenuPosition) => void;
}): SidebarThreadRowGestureProps {
  return {
    onDoubleClick: (event) => {
      event.preventDefault();
      event.stopPropagation();
      onRename(threadId);
    },
    onPointerUp: (event) => {
      onRenamePointerUp(event, threadId);
    },
    onContextMenu: (event) => {
      event.preventDefault();
      event.stopPropagation();
      onContextMenu(threadId, { x: event.clientX, y: event.clientY });
    },
  };
}

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/**
 * Touch/pen long-press opens the row's existing right-click menu. iOS never fires
 * `contextmenu`, so a steady press re-dispatches one at the press point and every
 * `onContextMenu` under `root` handles it unchanged. When a handler took it
 * (preventDefault), the release is swallowed so the row doesn't also activate.
 * A React 19 ref callback: returns the cleanup.
 */
export function installLongPressContextMenu(root: HTMLElement | null): (() => void) | undefined {
  if (!root) return undefined;
  let press: {
    pointerId: number;
    x: number;
    y: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let opened = false;
  const cancel = () => {
    if (press) clearTimeout(press.timer);
    press = null;
  };
  const controller = new AbortController();
  const options = { signal: controller.signal };

  root.addEventListener(
    "pointerdown",
    (event) => {
      cancel();
      opened = false;
      const target = event.target;
      if (event.pointerType === "mouse" || !target) return;
      const { pointerId, clientX: x, clientY: y } = event;
      const timer = setTimeout(() => {
        press = null;
        opened = !target.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
          }),
        );
      }, LONG_PRESS_MS);
      press = { pointerId, x, y, timer };
    },
    options,
  );
  root.addEventListener(
    "pointermove",
    (event) => {
      if (
        press?.pointerId === event.pointerId &&
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_SLOP_PX
      ) {
        cancel();
      }
    },
    options,
  );
  root.addEventListener("pointerup", cancel, options);
  root.addEventListener("pointercancel", cancel, options);
  // Lifting the finger after the menu opened must not tap through: touchend's
  // preventDefault drops the compat mousedown (which closes the browser menu) and the click.
  root.addEventListener(
    "touchend",
    (event) => {
      if (opened) event.preventDefault();
    },
    { ...options, passive: false },
  );
  root.addEventListener(
    "click",
    (event) => {
      if (!opened) return;
      opened = false;
      event.preventDefault();
      event.stopPropagation();
    },
    { ...options, capture: true },
  );
  // Android fires its own contextmenu on long-press; whichever arrives first wins.
  root.addEventListener(
    "contextmenu",
    (event) => {
      if (!event.isTrusted) return;
      if (!opened) {
        cancel();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    },
    { ...options, capture: true },
  );

  return () => {
    cancel();
    controller.abort();
  };
}
