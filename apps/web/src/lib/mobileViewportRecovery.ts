// FILE: mobileViewportRecovery.ts
// Purpose: On touch devices, undoes the document scroll the on-screen keyboard leaves behind.
// Layer: Mobile web viewport helper
// Exports: installMobileViewportRecovery, shouldResetDocumentScroll
//
// iOS scrolls the document itself to keep a focused field above the keyboard. The app root is a
// fixed-height shell, so after the keyboard closes the document can stay offset: a black band
// appears under the layout and taps land below the controls they were aimed at. Once nothing
// editable is focused, the document is scrolled back to the origin. Internal scrollers (the
// transcript, the sidebar) are never touched, so end-follow and the reader's position survive.

import { isDesktopPresentation } from "./hosts/workspacePresentation";

// Object form: Node's EventTarget does not match a boolean `capture` on removal.
const CAPTURE = { capture: true } as const;

const EDITABLE_SELECTOR = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

export interface DocumentScrollState {
  /** Whether an element that raises the keyboard still has focus. */
  activeIsEditable: boolean;
  scrollY: number;
  /** `scrollTop` of the document's scrolling element. */
  scrollTop: number;
  /** `visualViewport.offsetTop`. */
  viewportOffsetTop: number;
  /** `visualViewport.scale`; a pinch-zoomed reader pans on purpose. */
  viewportScale?: number;
}

/** Reset only once the keyboard is gone and the document is left offset. */
export function shouldResetDocumentScroll(state: DocumentScrollState): boolean {
  if (state.activeIsEditable) return false;
  if (state.viewportScale !== undefined && state.viewportScale > 1) return false;
  return state.scrollY !== 0 || state.scrollTop !== 0 || state.viewportOffsetTop !== 0;
}

type Listenable = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export interface MobileViewportRecoveryEnv {
  win?: Listenable &
    Pick<Window, "requestAnimationFrame" | "cancelAnimationFrame" | "scrollTo" | "scrollY">;
  doc?: Listenable & Pick<Document, "activeElement" | "scrollingElement" | "documentElement">;
  visualViewport?: (Listenable & Pick<VisualViewport, "offsetTop" | "scale">) | null;
  matchMedia?: (query: string) => Pick<MediaQueryList, "matches">;
  isDesktop?: boolean;
}

const noop = () => {};

/** Installs the recovery on touch browsers; returns a dispose that removes every listener. */
export function installMobileViewportRecovery(env: MobileViewportRecoveryEnv = {}): () => void {
  if (env.isDesktop ?? isDesktopPresentation) return noop;
  if (typeof window === "undefined" && (!env.win || !env.doc)) return noop;
  const win = env.win ?? window;
  const doc = env.doc ?? document;
  const viewport = env.visualViewport ?? (env.win ? null : window.visualViewport);
  const matchMedia = env.matchMedia ?? ((query: string) => window.matchMedia(query));
  if (!viewport || !matchMedia("(pointer: coarse)").matches) return noop;

  let frame: number | null = null;
  const evaluate = () => {
    frame = null;
    const active = doc.activeElement;
    const state: DocumentScrollState = {
      activeIsEditable: active?.matches(EDITABLE_SELECTOR) ?? false,
      scrollY: win.scrollY,
      scrollTop: (doc.scrollingElement ?? doc.documentElement).scrollTop,
      viewportOffsetTop: viewport.offsetTop,
      viewportScale: viewport.scale,
    };
    if (shouldResetDocumentScroll(state)) win.scrollTo(0, 0);
  };
  const schedule = () => {
    if (frame === null) frame = win.requestAnimationFrame(evaluate);
  };

  doc.addEventListener("focusout", schedule, CAPTURE);
  doc.addEventListener("visibilitychange", schedule);
  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  win.addEventListener("pageshow", schedule);

  return () => {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    doc.removeEventListener("focusout", schedule, CAPTURE);
    doc.removeEventListener("visibilitychange", schedule);
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    win.removeEventListener("pageshow", schedule);
  };
}
