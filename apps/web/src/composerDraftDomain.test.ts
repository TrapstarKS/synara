import { describe, expect, it } from "vitest";

import { type ModelSelection, ProjectId, ThreadId } from "@synara/contracts";

import {
  COMPOSER_DRAFT_PREVIEW_MAX_CHARS,
  buildDraftThreadState,
  draftThreadStatesEqual,
  composerDraftHasUnsentContent,
  composerThreadDraftIsPending,
  composerThreadDraftPreviewText,
  createEmptyThreadDraft,
  selectThreadIdsWithPendingDraft,
  type ComposerThreadDraftState,
} from "./composerDraftDomain";
import { normalizeCurrentPersistedComposerDraftStoreState } from "./composerDraftPersistence";

describe("composerDraftHasUnsentContent", () => {
  it("counts collapsed pasted text and pull-request cards, which dispatch does not carry", () => {
    const empty = createEmptyThreadDraft();
    expect(composerDraftHasUnsentContent(empty)).toBe(false);
    expect(composerDraftHasUnsentContent({ ...empty, prompt: "  " })).toBe(false);
    expect(composerDraftHasUnsentContent({ ...empty, prompt: "Ship it" })).toBe(true);
    expect(
      composerDraftHasUnsentContent({
        ...empty,
        pastedTexts: [{}] as unknown as ComposerThreadDraftState["pastedTexts"],
      }),
    ).toBe(true);
    expect(
      composerDraftHasUnsentContent({
        ...empty,
        pullRequestContexts: [{}] as unknown as ComposerThreadDraftState["pullRequestContexts"],
      }),
    ).toBe(true);
  });
});

describe("composerThreadDraftIsPending", () => {
  it("ignores model-only drafts and reads the saved draft while browsing prompt history", () => {
    const empty = createEmptyThreadDraft();
    expect(composerThreadDraftIsPending({ ...empty, runtimeMode: "full-access" })).toBe(false);
    expect(composerThreadDraftIsPending({ ...empty, prompt: "half-written" })).toBe(true);
    const { promptHistorySavedDraft: _unused, ...savedFields } = empty;
    expect(
      composerThreadDraftIsPending({
        ...empty,
        prompt: "recalled history entry",
        promptHistorySavedDraft: { ...savedFields, prompt: "" },
      }),
    ).toBe(false);
  });

  it("lists pending thread ids in a stable sorted order", () => {
    const empty = createEmptyThreadDraft();
    expect(
      selectThreadIdsWithPendingDraft({
        draftsByThreadId: {
          [ThreadId.makeUnsafe("b")]: { ...empty, prompt: "two" },
          [ThreadId.makeUnsafe("c")]: { ...empty, runtimeMode: "full-access" },
          [ThreadId.makeUnsafe("a")]: { ...empty, prompt: "one" },
        },
      }),
    ).toEqual(["a", "b"]);
  });
});

describe("composerThreadDraftPreviewText", () => {
  it("collapses whitespace, drops inline placeholders, and caps long drafts", () => {
    const empty = createEmptyThreadDraft();
    expect(composerThreadDraftPreviewText(undefined)).toBeNull();
    expect(composerThreadDraftPreviewText({ ...empty, prompt: " \n " })).toBeNull();
    expect(
      composerThreadDraftPreviewText({ ...empty, prompt: "Fix\n\n the \uFFFC sidebar  " }),
    ).toBe("Fix the sidebar");
    const preview = composerThreadDraftPreviewText({ ...empty, prompt: "a".repeat(1000) });
    expect(preview).toHaveLength(COMPOSER_DRAFT_PREVIEW_MAX_CHARS + 1);
    expect(preview?.endsWith("…")).toBe(true);
  });

  it("previews the saved draft while prompt history is browsed", () => {
    const empty = createEmptyThreadDraft();
    const { promptHistorySavedDraft: _unused, ...savedFields } = empty;
    expect(
      composerThreadDraftPreviewText({
        ...empty,
        prompt: "recalled history entry",
        promptHistorySavedDraft: { ...savedFields, prompt: "my real draft" },
      }),
    ).toBe("my real draft");
  });
});

describe("draft orchestra worker", () => {
  const projectId = ProjectId.makeUnsafe("project-1");
  const worker = { provider: "codex", instanceId: "codex", model: "gpt-5.4" } as ModelSelection;

  it("draft keeps the orchestra worker until the thread is created", () => {
    const staged = buildDraftThreadState({
      projectId,
      existingThread: undefined,
      options: { orchestraWorker: worker, createdAt: "2026-12-09T00:00:00.000Z" },
      createdAtMode: "accept-empty",
    });
    expect(staged.orchestraWorker).toEqual(worker);

    // Unrelated edits leave the staged worker alone.
    const edited = buildDraftThreadState({
      projectId,
      existingThread: staged,
      options: { goal: "ship it", runtimeMode: "approval-required" },
      createdAtMode: "preserve-existing-on-empty",
    });
    expect(edited.orchestraWorker).toEqual(worker);

    // It survives a reload through the persisted store.
    const threadId = ThreadId.makeUnsafe("thread-1");
    const reloaded = normalizeCurrentPersistedComposerDraftStoreState({
      draftsByThreadId: {},
      draftThreadsByThreadId: { [threadId]: edited },
      projectDraftThreadIdByProjectId: { [projectId]: threadId },
    });
    expect(reloaded.draftThreadsByThreadId[threadId]?.orchestraWorker).toEqual(worker);

    // null turns it off and counts as a change.
    const cleared = buildDraftThreadState({
      projectId,
      existingThread: edited,
      options: { orchestraWorker: null },
      createdAtMode: "preserve-existing-on-empty",
    });
    expect(cleared.orchestraWorker).toBeNull();
    expect(draftThreadStatesEqual(edited, cleared)).toBe(false);
  });
});
