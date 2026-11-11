import "../index.css";

import { ThreadId } from "@synara/contracts";
import { createRef, useImperativeHandle, useState, type Ref } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { collapseExpandedComposerCursor } from "~/composer-logic";
import { useComposerDraftStore, useComposerThreadDraft } from "~/composerDraftStore";
import { resetComposerDraftStore } from "~/composerDraftStoreTestFixtures";
import { useComposerImageIntake } from "~/hooks/useComposerImageIntake";
import {
  canonicalizeComposerImageReferences,
  composerImageReferenceLabel,
} from "~/lib/composerImageReferences";
import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";
import { buildExpandedImagePreview } from "./chat/ExpandedImagePreview";
import { ExpandedImageOverlay } from "./chat/ExpandedImageOverlay";
import { useExpandedImagePreview } from "./chat/useExpandedImagePreview";

const threadId = ThreadId.makeUnsafe("image-reference-integration");
const previewScreenshot = "node_modules/.cache/image-reference-preview.png";

function IntegratedComposer({
  editorRef,
  intakeRef,
  onError,
}: {
  editorRef: Ref<ComposerPromptEditorHandle>;
  intakeRef: Ref<{ waitForPending: () => Promise<boolean> }>;
  onError: (error: string | null) => void;
}) {
  const draft = useComposerThreadDraft(threadId);
  const [cursor, setCursor] = useState(0);
  const preview = useExpandedImagePreview();
  const intake = useComposerImageIntake({
    threadId,
    existingAttachmentCount: () =>
      useComposerDraftStore.getState().draftsByThreadId[threadId]?.images.length ?? 0,
    commitImages: (images) =>
      useComposerDraftStore.getState().addImages(threadId, images, { insertReferences: true }),
    onError,
  });
  useImperativeHandle(intakeRef, () => ({ waitForPending: intake.waitForPending }), [intake]);

  return (
    <div className="mx-auto mt-12 max-w-xl rounded-xl border border-border bg-background p-6">
      <ComposerPromptEditor
        ref={editorRef}
        value={draft.prompt}
        cursor={cursor}
        terminalContexts={draft.terminalContexts}
        imageReferences={draft.images.map((image, index) => ({
          id: image.id,
          label: `[${composerImageReferenceLabel(image, index)}]`,
          name: image.name,
        }))}
        onOpenImageReference={(imageId) => {
          const expanded = buildExpandedImagePreview(draft.images, imageId);
          if (expanded) preview.setExpandedImage(expanded);
        }}
        onChange={(value, nextCursor) => {
          useComposerDraftStore.getState().setPromptFromEditor(threadId, value);
          setCursor(nextCursor);
        }}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.files);
          if (files.length === 0) return;
          event.preventDefault();
          intake.addImages(files);
        }}
        onRemoveTerminalContext={vi.fn()}
        disabled={false}
        placeholder="Write a message"
      />
      <input
        type="file"
        accept="image/*"
        aria-label="Upload image"
        onChange={(event) => intake.addImages(Array.from(event.currentTarget.files ?? []))}
      />
      <ExpandedImageOverlay
        expandedImage={preview.expandedImage}
        onClose={preview.closeExpandedImage}
        onNavigate={preview.navigateExpandedImage}
      />
    </div>
  );
}

async function makeImageFile(name: string, color: string): Promise<File> {
  const canvas = new OffscreenCanvas(400, 240);
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 400, 240);
  context.fillStyle = "white";
  context.font = "24px sans-serif";
  context.fillText("Synthetic image reference test", 26, 120);
  return new File([await canvas.convertToBlob({ type: "image/png" })], name, {
    type: "image/png",
  });
}

const readDraft = () => useComposerDraftStore.getState().draftsByThreadId[threadId];

beforeEach(() => resetComposerDraftStore());

afterEach(() => {
  for (const image of readDraft()?.images ?? []) URL.revokeObjectURL(image.previewUrl);
  resetComposerDraftStore();
});

it("keeps image intake, inline references, preview, deletion, and outgoing labels in sync", async () => {
  await page.viewport(1100, 720);
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const intakeRef = createRef<{ waitForPending: () => Promise<boolean> }>();
  const onError = vi.fn();
  const screen = await render(
    <IntegratedComposer editorRef={editorRef} intakeRef={intakeRef} onError={onError} />,
  );
  try {
    const firstFile = await makeImageFile("Pasted sample.png", "#7955bd");
    const secondFile = await makeImageFile("Uploaded sample.png", "#286c9e");
    const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
    const clipboard = new DataTransfer();
    clipboard.items.add(firstFile);
    editor.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }),
    );
    expect(await intakeRef.current!.waitForPending()).toBe(true);
    await expect.poll(() => readDraft()?.images.length).toBe(1);

    const upload = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const files = new DataTransfer();
    files.items.add(secondFile);
    upload.files = files.files;
    upload.dispatchEvent(new Event("change", { bubbles: true }));
    expect(await intakeRef.current!.waitForPending()).toBe(true);
    await expect.poll(() => readDraft()?.images.length).toBe(2);
    expect(readDraft()?.prompt).toBe("[image1] [image2] ");
    expect(readDraft()?.images.map((image) => image.name)).toEqual([
      firstFile.name,
      secondFile.name,
    ]);
    await expect.poll(() => editor.querySelectorAll("[data-image-reference]").length).toBe(2);

    await userEvent.click(editor.querySelector('[data-image-reference="[image2]"]')!);
    const selectedImage = page.getByRole("img", { name: secondFile.name });
    await expect.element(selectedImage).toBeVisible();
    await expect.poll(() => (selectedImage.element() as HTMLImageElement).naturalWidth).toBe(400);
    await page.screenshot({ path: previewScreenshot });
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("dialog", { name: "Expanded image preview" }))
      .not.toBeInTheDocument();

    editorRef.current!.focusAt(1);
    await userEvent.keyboard("{Backspace}");
    await expect.poll(() => readDraft()?.images.length).toBe(1);
    expect(readDraft()?.images[0]?.name).toBe(secondFile.name);
    expect(readDraft()?.images[0]?.referenceLabel).toBe("image2");
    expect(readDraft()?.prompt).toBe(" [image2] ");
    expect(canonicalizeComposerImageReferences(readDraft()!.prompt, readDraft()!.images)).toBe(
      " [image1] ",
    );

    editorRef.current!.focusAtEnd();
    await userEvent.keyboard("[[image2]");
    await expect.poll(() => readDraft()?.prompt).toBe(" [image2] [image2]");
    const firstReferenceEnd = readDraft()!.prompt.indexOf("[image2]") + "[image2]".length;
    editorRef.current!.focusAt(
      collapseExpandedComposerCursor(readDraft()!.prompt, firstReferenceEnd),
    );
    await userEvent.keyboard("{Backspace}");
    expect(readDraft()?.images.length).toBe(1);
    expect(readDraft()?.prompt.match(/\[image2\]/g)).toHaveLength(1);

    editorRef.current!.focusAtEnd();
    await userEvent.keyboard("{Backspace}");
    await expect.poll(() => readDraft()?.images.length ?? 0).toBe(0);
    expect(readDraft()?.prompt ?? "").not.toContain("[image2]");
    expect(onError.mock.calls.every(([error]) => error === null)).toBe(true);
  } finally {
    await screen.unmount();
  }
});
