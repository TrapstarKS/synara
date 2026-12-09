import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installMobileViewportRecovery } from "./mobileViewportRecovery";

const disposers: Array<() => void> = [];
const frames = async (count = 2) => {
  for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
};

function fakeVisualViewport() {
  const fake = Object.assign(new EventTarget(), { offsetTop: 0, scale: 1 });
  const own = Object.getOwnPropertyDescriptor(window, "visualViewport");
  Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
  disposers.push(() => {
    if (own) Object.defineProperty(window, "visualViewport", own);
    else delete (window as { visualViewport?: unknown }).visualViewport;
  });
  return fake;
}

// A fixed-height shell (header, transcript scroller, composer) above extra document height,
// so the document itself can be left offset the way the iOS keyboard leaves it.
function mountShell() {
  const shell = document.createElement("div");
  shell.style.cssText = "display:flex;flex-direction:column;height:100vh";
  const button = document.createElement("button");
  button.textContent = "Menu";
  button.style.cssText = "height:48px;flex:none";
  const scroller = document.createElement("div");
  scroller.style.cssText = "flex:1;overflow:auto";
  scroller.append(Object.assign(document.createElement("div"), { style: "height:3000px" }));
  const editable = document.createElement("div");
  editable.contentEditable = "true";
  editable.style.cssText = "height:40px;flex:none";
  shell.append(button, scroller, editable);
  const spacer = Object.assign(document.createElement("div"), { style: "height:2000px" });
  document.body.append(shell, spacer);
  disposers.push(() => {
    shell.remove();
    spacer.remove();
  });
  scroller.scrollTop = scroller.scrollHeight;
  return { button, scroller, editable };
}

function buttonCenterHit(button: HTMLElement) {
  const rect = button.getBoundingClientRect();
  return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
}

beforeEach(() => {
  window.scrollTo(0, 0);
});

afterEach(() => {
  for (const dispose of disposers.toReversed()) dispose();
  disposers.length = 0;
  window.scrollTo(0, 0);
});

describe("mobile viewport recovery", () => {
  it("scrolls the document back after the keyboard closes without moving the transcript", async () => {
    const { button, scroller, editable } = mountShell();
    const viewport = fakeVisualViewport();
    disposers.push(
      installMobileViewportRecovery({
        visualViewport: viewport,
        matchMedia: () => ({ matches: true }),
      }),
    );
    const transcriptTop = scroller.scrollTop;
    expect(transcriptTop).toBeGreaterThan(0);

    editable.focus();
    window.scrollTo(0, 300);
    expect(window.scrollY).toBe(300);
    expect(buttonCenterHit(button)).not.toBe(button);

    editable.blur();
    viewport.dispatchEvent(new Event("resize"));
    await frames();

    expect(window.scrollY).toBe(0);
    expect(buttonCenterHit(button)).toBe(button);
    expect(scroller.scrollTop).toBe(transcriptTop);
  });

  it("leaves the document alone while the keyboard is open", async () => {
    const { scroller, editable } = mountShell();
    const viewport = fakeVisualViewport();
    disposers.push(
      installMobileViewportRecovery({
        visualViewport: viewport,
        matchMedia: () => ({ matches: true }),
      }),
    );
    const transcriptTop = scroller.scrollTop;

    editable.focus();
    window.scrollTo(0, 300);
    viewport.dispatchEvent(new Event("resize"));
    await frames();

    expect(document.activeElement).toBe(editable);
    expect(window.scrollY).toBe(300);
    expect(scroller.scrollTop).toBe(transcriptTop);
  });
});
