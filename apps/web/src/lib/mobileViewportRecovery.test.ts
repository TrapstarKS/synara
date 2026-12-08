import { afterEach, describe, expect, it, vi } from "vitest";

import { installMobileViewportRecovery, shouldResetDocumentScroll } from "./mobileViewportRecovery";

const base = { activeIsEditable: false, scrollY: 0, scrollTop: 0, viewportOffsetTop: 0 };

describe("shouldResetDocumentScroll", () => {
  it("leaves the document alone while the keyboard is open", () => {
    expect(shouldResetDocumentScroll({ ...base, activeIsEditable: true, scrollY: 300 })).toBe(
      false,
    );
  });

  it("resets any leftover document offset after blur", () => {
    expect(shouldResetDocumentScroll({ ...base, scrollY: 300 })).toBe(true);
    expect(shouldResetDocumentScroll({ ...base, scrollTop: 40 })).toBe(true);
    expect(shouldResetDocumentScroll({ ...base, viewportOffsetTop: 12 })).toBe(true);
  });

  it("does nothing without an offset or while the reader is pinch-zoomed", () => {
    expect(shouldResetDocumentScroll(base)).toBe(false);
    expect(shouldResetDocumentScroll({ ...base, scrollY: 300, viewportScale: 2 })).toBe(false);
  });
});

// Real EventTargets with queued frames, so dispose is proven by events that no longer fire.
function fakeEnv(options: { activeTag?: string; scrollY?: number; coarse?: boolean } = {}) {
  const frames: FrameRequestCallback[] = [];
  const win = Object.assign(new EventTarget(), {
    scrollY: options.scrollY ?? 0,
    scrollTo: vi.fn(),
    requestAnimationFrame: vi.fn((callback: FrameRequestCallback) => frames.push(callback)),
    cancelAnimationFrame: vi.fn(),
  });
  const active = { matches: (selector: string) => selector.includes(options.activeTag ?? "none") };
  const doc = Object.assign(new EventTarget(), {
    activeElement: active as unknown as Element,
    scrollingElement: { scrollTop: 0 } as Element,
    documentElement: { scrollTop: 0 } as HTMLElement,
  });
  const visualViewport = Object.assign(new EventTarget(), { offsetTop: 0, scale: 1 });
  const matchMedia = vi.fn(() => ({ matches: options.coarse ?? true }));
  const flushFrames = () => frames.splice(0).forEach((callback) => callback(0));
  const fireAll = () => {
    doc.dispatchEvent(new Event("focusout"));
    doc.dispatchEvent(new Event("visibilitychange"));
    visualViewport.dispatchEvent(new Event("resize"));
    visualViewport.dispatchEvent(new Event("scroll"));
    win.dispatchEvent(new Event("pageshow"));
    flushFrames();
  };
  return {
    env: { win, doc, visualViewport, matchMedia, isDesktop: false },
    flushFrames,
    fireAll,
  };
}

describe("installMobileViewportRecovery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not reset while an editable keeps focus", () => {
    const { env, fireAll } = fakeEnv({ activeTag: "textarea", scrollY: 300 });
    const dispose = installMobileViewportRecovery(env);
    fireAll();
    expect(env.win.requestAnimationFrame).toHaveBeenCalled();
    expect(env.win.scrollTo).not.toHaveBeenCalled();
    dispose();
  });

  it("scrolls the document back on the frame after blur leaves an offset", () => {
    const { env, flushFrames } = fakeEnv({ scrollY: 300 });
    const dispose = installMobileViewportRecovery(env);
    env.doc.dispatchEvent(new Event("focusout"));
    env.visualViewport.dispatchEvent(new Event("resize"));
    expect(env.win.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(env.win.scrollTo).not.toHaveBeenCalled();
    flushFrames();
    expect(env.win.scrollTo).toHaveBeenCalledExactlyOnceWith(0, 0);
    dispose();
  });

  it("does not call scrollTo without an offset", () => {
    const { env, fireAll } = fakeEnv();
    const dispose = installMobileViewportRecovery(env);
    fireAll();
    expect(env.win.requestAnimationFrame).toHaveBeenCalled();
    expect(env.win.scrollTo).not.toHaveBeenCalled();
    dispose();
  });

  it("removes every listener on dispose and cancels a pending frame", () => {
    const { env, fireAll } = fakeEnv({ scrollY: 300 });
    const dispose = installMobileViewportRecovery(env);
    env.doc.dispatchEvent(new Event("focusout"));
    dispose();
    expect(env.win.cancelAnimationFrame).toHaveBeenCalledTimes(1);
    env.win.requestAnimationFrame.mockClear();
    fireAll();
    expect(env.win.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it("registers nothing on desktop or with a fine pointer", () => {
    const desktop = fakeEnv({ scrollY: 300 });
    const finePointer = fakeEnv({ scrollY: 300, coarse: false });
    for (const { env, fireAll } of [desktop, finePointer]) {
      const dispose = installMobileViewportRecovery({ ...env, isDesktop: env === desktop.env });
      fireAll();
      expect(env.win.requestAnimationFrame).not.toHaveBeenCalled();
      expect(env.win.scrollTo).not.toHaveBeenCalled();
      dispose();
    }
  });
});
