import { ThreadId } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ComposerImageAttachment,
  PersistedComposerImageAttachment,
} from "../../composerDraftDomain";

const mocks = vi.hoisted(() => ({
  persistComposerImageBlob: vi.fn(),
  readFileAsDataUrl: vi.fn(),
  clearPersistedAttachments: vi.fn(),
  syncPersistedAttachments: vi.fn(),
  syncPromptHistorySavedDraftPersistedAttachments: vi.fn(),
  draftsByThreadId: {} as Record<
    string,
    {
      persistedAttachments: PersistedComposerImageAttachment[];
      promptHistorySavedDraft: { persistedAttachments: PersistedComposerImageAttachment[] };
    }
  >,
}));

vi.mock("react", async () => (await import("../../test/reactHookHarness")).reactHookHarnessMock);
vi.mock("../../composerDraftStore", () => ({
  useComposerDraftStore: Object.assign(
    (selector: (state: typeof mocks) => unknown) => selector(mocks),
    { getState: () => mocks },
  ),
}));
vi.mock("../../lib/composerImageBlobStore", () => ({
  composerImageBlobKey: (threadId: string, imageId: string) => `${threadId}:${imageId}`,
  persistComposerImageBlob: mocks.persistComposerImageBlob,
}));
vi.mock("../../lib/composerSend", () => ({ readFileAsDataUrl: mocks.readFileAsDataUrl }));

import { makeImage } from "../../composerDraftStoreTestFixtures";
import { reactHookHarness } from "../../test/reactHookHarness";
import { useComposerAttachmentPersistence } from "./useComposerAttachmentPersistence";

const threadId = ThreadId.makeUnsafe("image-reference-persistence");

describe("useComposerAttachmentPersistence image references", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reactHookHarness.reset();
    mocks.readFileAsDataUrl.mockResolvedValue("data:image/png;base64,AQID");
    mocks.persistComposerImageBlob.mockResolvedValue(`${threadId}:appsnap-image`);
    mocks.draftsByThreadId = {
      [threadId]: {
        persistedAttachments: [],
        promptHistorySavedDraft: { persistedAttachments: [] },
      },
    };
  });

  afterEach(() => reactHookHarness.unmount());

  it.each(["draft", "prompt-history"] as const)(
    "keeps labels when staging data URLs and AppSnap blobs for %s",
    async (slot) => {
      const images: ComposerImageAttachment[] = [
        {
          ...makeImage({ id: "file-image", previewUrl: "blob:file-image" }),
          referenceLabel: "Image3",
        },
        {
          ...makeImage({ id: "appsnap-image", previewUrl: "blob:appsnap-image" }),
          referenceLabel: "Image8",
          source: {
            kind: "appsnap",
            captureId: "capture-1",
            capturedAt: "2026-11-11T12:00:00.000Z",
            appName: "Synara",
            windowTitle: "Draft",
          },
        },
      ];
      reactHookHarness.beginRender();
      useComposerAttachmentPersistence({
        threadId,
        composerImages: slot === "draft" ? images : [],
        composerPromptHistorySavedDraftImages: slot === "prompt-history" ? images : null,
      });
      const sync =
        slot === "draft"
          ? mocks.syncPersistedAttachments
          : mocks.syncPromptHistorySavedDraftPersistedAttachments;

      await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
      expect(sync).toHaveBeenCalledWith(
        threadId,
        expect.arrayContaining([
          expect.objectContaining({ id: "file-image", referenceLabel: "Image3" }),
          expect.objectContaining({ id: "appsnap-image", referenceLabel: "Image8" }),
        ]),
      );
    },
  );

  it("keeps a newly assigned label when image serialization uses existing persisted bytes", async () => {
    const image = {
      ...makeImage({ id: "file-image", previewUrl: "blob:file-image" }),
      referenceLabel: "Image3",
    };
    const attachment = {
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: image.sizeBytes,
      dataUrl: "data:image/png;base64,AQID",
    };
    mocks.draftsByThreadId[threadId]!.persistedAttachments = [attachment];
    mocks.readFileAsDataUrl.mockRejectedValue(new Error("Unable to read image"));
    reactHookHarness.beginRender();
    useComposerAttachmentPersistence({
      threadId,
      composerImages: [image],
      composerPromptHistorySavedDraftImages: null,
    });

    await vi.waitFor(() => expect(mocks.syncPersistedAttachments).toHaveBeenCalledOnce());
    // Upstream persists every draft image as an IndexedDB blob (efbfa7418), so
    // the synced entry may carry a blob key instead of the old bytes; the
    // newly assigned label must survive either way.
    expect(mocks.syncPersistedAttachments).toHaveBeenCalledWith(threadId, [
      expect.objectContaining({ id: attachment.id, referenceLabel: "Image3" }),
    ]);
  });
});
