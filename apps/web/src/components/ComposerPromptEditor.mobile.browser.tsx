// FILE: ComposerPromptEditor.mobile.browser.tsx
// Purpose: Prevents iOS from auto-zooming the composer when it receives focus.

import "../index.css";

import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { ComposerPromptEditor } from "./ComposerPromptEditor";

afterEach(async () => {
  document.documentElement.style.removeProperty("--app-font-size-chat");
  await page.viewport(960, 720);
});

describe("ComposerPromptEditor mobile typography", () => {
  it("uses the 16px input size that prevents Safari focus zoom", async () => {
    // The default Settings size (13px) is below the zoom threshold.
    document.documentElement.style.setProperty("--app-font-size-chat", "13px");
    await page.viewport(430, 932);
    const mounted = await render(
      <ComposerPromptEditor
        value=""
        cursor={0}
        terminalContexts={[]}
        disabled={false}
        placeholder="Write a message"
        onRemoveTerminalContext={vi.fn()}
        onChange={vi.fn()}
        onPaste={vi.fn()}
      />,
    );

    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    expect(getComputedStyle(editor.element()).fontSize).toBe("16px");
    // A larger Settings size is kept rather than capped at the floor.
    document.documentElement.style.setProperty("--app-font-size-chat", "18px");
    expect(getComputedStyle(editor.element()).fontSize).toBe("18px");

    await mounted.unmount();
  });
});
