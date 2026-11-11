import { beforeEach, describe, expect, it } from "vitest";
import { formatOutgoingComposerPrompt } from "./composerSend";
import { ThreadId } from "@synara/contracts";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  makeImage as buildImage,
  resetComposerDraftStore,
} from "../composerDraftStoreTestFixtures";
import {
  canonicalizeComposerImageReferences,
  removedComposerImageReferenceIds,
} from "./composerImageReferences";

function makeImage(input: Partial<Parameters<typeof buildImage>[0]> = {}) {
  return buildImage({ id: "image", previewUrl: "data:image/png;base64,AQID", ...input });
}

const threadId = ThreadId.makeUnsafe("image-references");
beforeEach(resetComposerDraftStore);

describe("linked image references", () => {
  it("inserts only accepted images at the caret and keeps the surrounding text", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadId, "before after");
    const first = makeImage({ id: "first", name: "first.png", sizeBytes: 1 });
    expect(
      store.addImages(threadId, [first, { ...first, id: "duplicate" }], {
        insertReferences: true,
        insertAt: 7,
        expectedPrompt: "before after",
      }),
    ).toBe(1);
    const draft = useComposerDraftStore.getState().draftsByThreadId[threadId]!;
    expect(draft.prompt).toBe("before [image1] after");
    expect(draft.images[0]?.referenceLabel).toBe("image1");
  });

  it("does not inject tokens into a restored draft", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadId, "existing prompt");
    store.addImages(threadId, [makeImage({})]);
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe(
      "existing prompt",
    );
  });

  it("removes the image only after its last reference is deleted", () => {
    const store = useComposerDraftStore.getState();
    store.addImages(threadId, [makeImage({})], { insertReferences: true });
    store.setPrompt(threadId, "[image1] compare [image1]");
    store.setPromptFromEditor(threadId, "compare [image1]");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.images).toHaveLength(1);
    store.setPromptFromEditor(threadId, "compare ");
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.images).toHaveLength(0);
  });

  it("keeps surviving identities and never reuses a removed label", () => {
    const store = useComposerDraftStore.getState();
    store.addImages(
      threadId,
      [makeImage({ id: "a", name: "a.png" }), makeImage({ id: "b", name: "b.png" })],
      { insertReferences: true },
    );
    store.removeImage(threadId, "a");
    let draft = useComposerDraftStore.getState().draftsByThreadId[threadId]!;
    expect(draft.prompt).toBe(" [image2] ");
    expect(draft.images[0]?.referenceLabel).toBe("image2");
    expect(canonicalizeComposerImageReferences(draft.prompt, draft.images)).toBe(" [image1] ");
    store.removeImage(threadId, "b");
    store.addImages(threadId, [makeImage({ id: "c", name: "c.png" })], { insertReferences: true });
    draft = useComposerDraftStore.getState().draftsByThreadId[threadId]!;
    expect(draft.images[0]?.referenceLabel).toBe("image3");
  });

  it("does not treat literal code or paths as image reference edits", () => {
    const image = { ...makeImage({}), referenceLabel: "image1" };
    expect(
      removedComposerImageReferenceIds("`[image1]` /tmp/[image1]/file.png", "", [image]),
    ).toEqual([]);
    expect(
      canonicalizeComposerImageReferences("`[image3]` [image3]", [
        { ...image, referenceLabel: "image3" },
      ]),
    ).toBe("`[image3]` [image1]");
  });

  it("uses the latest prompt when preparation completed after another edit", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(threadId, "latest");
    store.addImages(threadId, [makeImage({})], {
      insertReferences: true,
      insertAt: 0,
      expectedPrompt: "stale",
    });
    expect(useComposerDraftStore.getState().draftsByThreadId[threadId]?.prompt).toBe(
      "latest [image1] ",
    );
  });
});

it.each(["codex", "claudeAgent"] as const)("keeps provider attachment order for %s", (provider) => {
  expect(
    formatOutgoingComposerPrompt({
      provider,
      model: null,
      effort: null,
      text: "see [image3]",
      images: [{ ...makeImage(), referenceLabel: "image3" }],
    }),
  ).toBe("see [image1]");
});

it.each(["card", "editor"] as const)("pins legacy image identities before %s removal", (method) => {
  const store = useComposerDraftStore.getState();
  store.addImages(threadId, [
    makeImage({ id: "legacy-a", name: "a.png" }),
    makeImage({ id: "legacy-b", name: "b.png" }),
  ]);
  store.setPrompt(threadId, "[image1] then [image2]");
  if (method === "card") store.removeImage(threadId, "legacy-a");
  else store.setPromptFromEditor(threadId, " then [image2]");
  const draft = useComposerDraftStore.getState().draftsByThreadId[threadId]!;
  expect(draft.images.map((image) => [image.id, image.referenceLabel])).toEqual([
    ["legacy-b", "image2"],
  ]);
  expect(canonicalizeComposerImageReferences(draft.prompt, draft.images)).toBe(" then [image1]");
});
