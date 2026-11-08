import { describe, expect, it } from "vitest";

import { attachmentReferenceLabels, formatAttachmentReferenceToken } from "./attachmentReferences";

describe("attachmentReferenceLabels", () => {
  it("numbers images and files independently in persisted order", () => {
    const labels = attachmentReferenceLabels([
      { id: "a", type: "image" },
      { id: "b", type: "file" },
      { id: "c", type: "assistant-selection" },
      { id: "d", type: "image" },
    ]);
    expect([...labels]).toEqual([
      ["a", "image1"],
      ["b", "file1"],
      ["d", "image2"],
    ]);
    expect(formatAttachmentReferenceToken(labels.get("d")!)).toBe("[image2]");
  });

  it("is deterministic for the same attachments", () => {
    const attachments = [
      { id: "x", type: "file" },
      { id: "y", type: "image" },
    ];
    expect([...attachmentReferenceLabels(attachments)]).toEqual([
      ...attachmentReferenceLabels(attachments.map((attachment) => ({ ...attachment }))),
    ]);
  });
});
