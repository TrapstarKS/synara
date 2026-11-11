import "../index.css";

import { createRef, type ComponentProps } from "react";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

type EditorProps = ComponentProps<typeof ComposerPromptEditor>;

async function mountEditor(overrides: Partial<EditorProps> = {}) {
  const ref = createRef<ComposerPromptEditorHandle>();
  const onOpenImageReference = vi.fn();
  let props: EditorProps = {
    value: "",
    cursor: 0,
    terminalContexts: [],
    imageReferences: [{ id: "first", label: "[image1]", name: "First image.png" }],
    onOpenImageReference,
    disabled: false,
    placeholder: "Write a message",
    onRemoveTerminalContext: vi.fn(),
    onChange: vi.fn(),
    onPaste: vi.fn(),
    ...overrides,
  };
  const screen = await render(<ComposerPromptEditor {...props} ref={ref} />);
  const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
  return {
    ref,
    editor,
    onOpenImageReference,
    image: (label: string) =>
      editor.querySelector<HTMLButtonElement>(`[data-image-reference="${label}"]`),
    update: async (updates: Partial<EditorProps>) => {
      props = { ...props, ...ref.current?.readSnapshot(), ...updates };
      await screen.rerender(<ComposerPromptEditor {...props} ref={ref} />);
    },
  };
}

async function focusAt(mounted: Awaited<ReturnType<typeof mountEditor>>, cursor: number) {
  mounted.ref.current?.focusAt(cursor);
  await expect.poll(() => mounted.ref.current?.readSnapshot().cursor).toBe(cursor);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

async function typeText(text: string) {
  await userEvent.keyboard(text.replace(/[{[]/g, "$&$&"));
}

describe("ComposerPromptEditor image references", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("hydrates image chips and opens the captured attachment", async () => {
    const mounted = await mountEditor({ value: "Look at [image1] and [image9]" });
    expect(mounted.image("[image1]")?.disabled).toBe(false);
    expect(mounted.image("[image1]")?.title).toBe("First image.png");
    expect(mounted.image("[image9]")?.disabled).toBe(true);
    await userEvent.click(mounted.image("[image1]")!);
    expect(mounted.onOpenImageReference).toHaveBeenCalledExactlyOnceWith("first");
    expect(mounted.ref.current?.readSnapshot().value).toBe("Look at [image1] and [image9]");
  });

  it("chips a typed complete token immediately and moves the caret across it atomically", async () => {
    const mounted = await mountEditor();
    await focusAt(mounted, 0);
    await typeText("Look [image1]");
    await expect.poll(() => mounted.image("[image1]") !== null).toBe(true);
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({
      value: "Look [image1]",
      cursor: 6,
      expandedCursor: 13,
    });
    await userEvent.keyboard("{ArrowLeft}");
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({ cursor: 5, expandedCursor: 5 });
    await userEvent.keyboard("{ArrowRight}");
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({ cursor: 6, expandedCursor: 13 });
    await userEvent.keyboard("{Backspace}");
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({ value: "Look ", cursor: 5 });
    expect(mounted.image("[image1]")).toBeNull();
  });

  it("deletes a whole chip with forward Delete", async () => {
    const mounted = await mountEditor({ value: "[image1] after" });
    await focusAt(mounted, 0);
    await userEvent.keyboard("{Delete}");
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({ value: " after", cursor: 0 });
  });

  it("selects and deletes a chip with Shift+ArrowLeft", async () => {
    const mounted = await mountEditor({ value: "before [image1]", cursor: 8 });
    await focusAt(mounted, 8);
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}{Backspace}");
    expect(mounted.ref.current?.readSnapshot().value).toBe("before ");
    expect(mounted.image("[image1]")).toBeNull();
  });

  it("removes chips inside a text range without leaving a partial token", async () => {
    const mounted = await mountEditor({ value: "before [image1] after" });
    await focusAt(mounted, 0);
    const paragraph = mounted.editor.firstElementChild!;
    const range = document.createRange();
    range.setStart(paragraph.firstChild!.firstChild!, 3);
    range.setEnd(paragraph.lastChild!.firstChild!, 3);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await userEvent.keyboard("{Backspace}");
    expect(mounted.ref.current?.readSnapshot().value).toBe("befter");
    expect(mounted.image("[image1]")).toBeNull();
  });

  it("keeps cursor math aligned when typing joins a reference to a word", async () => {
    const mounted = await mountEditor({ value: "[image1]", cursor: 1 });
    await focusAt(mounted, 1);
    await typeText("x");
    expect(mounted.image("[image1]")).toBeNull();
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({
      value: "[image1]x",
      cursor: 9,
      expandedCursor: 9,
    });
  });

  it("resolves restored references after same-value image hydration", async () => {
    const mounted = await mountEditor({
      value: "A [image2]",
      cursor: 3,
      imageReferences: [],
    });
    expect(mounted.image("[image2]")?.disabled).toBe(true);
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({
      value: "A [image2]",
      cursor: 3,
      expandedCursor: 10,
    });
    await mounted.update({
      imageReferences: [{ id: "restored", label: "[image2]", name: "Restored image.png" }],
    });
    expect(mounted.image("[image2]")?.disabled).toBe(false);
    await userEvent.click(mounted.image("[image2]")!);
    expect(mounted.onOpenImageReference).toHaveBeenCalledExactlyOnceWith("restored");
  });

  it("does not rebind an unavailable image ID when another image reuses its label", async () => {
    const mounted = await mountEditor({ value: "[image1]", cursor: 1 });
    await mounted.update({ imageReferences: [] });
    expect(mounted.image("[image1]")?.disabled).toBe(true);
    await mounted.update({
      imageReferences: [{ id: "replacement", label: "[image1]", name: "Replacement.png" }],
    });
    expect(mounted.image("[image1]")?.disabled).toBe(true);
    expect(mounted.onOpenImageReference).not.toHaveBeenCalled();
  });

  it("keeps an undo-restored reference bound to its original attachment ID", async () => {
    const mounted = await mountEditor({ value: "[image1]", cursor: 1 });
    await focusAt(mounted, 1);
    await userEvent.keyboard("{Backspace}");
    expect(mounted.ref.current?.readSnapshot().value).toBe("");
    await mounted.update({
      imageReferences: [{ id: "replacement", label: "[image1]", name: "Replacement.png" }],
    });
    const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modifier}>}z{/${modifier}}`);
    await expect.poll(() => mounted.image("[image1]") !== null).toBe(true);
    expect(mounted.image("[image1]")?.disabled).toBe(true);
    expect(mounted.onOpenImageReference).not.toHaveBeenCalled();
  });
});
