import {
  SERVER_UPLOAD_ATTACHMENT_MAX_BYTES,
  ThreadId,
  WS_METHODS,
  type ServerUploadAttachmentInput,
  type ServerUploadAttachmentResult,
} from "@synara/contracts";
import { describe, expect, it, vi } from "vitest";

import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftDomain";
import { readPeerAttachmentUploader, stagePeerComposerAttachments } from "./peerAttachmentUpload";

const THREAD = ThreadId.makeUnsafe("thread-peer");
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function image(name = "shot.png", bytes: Uint8Array = PNG_BYTES): ComposerImageAttachment {
  const file = new File([bytes as BlobPart], name, { type: "image/png" });
  return {
    type: "image",
    id: `local-${name}`,
    name,
    mimeType: "image/png",
    sizeBytes: bytes.byteLength,
    previewUrl: "blob:preview",
    file,
  };
}

function file(name = "notes.txt"): ComposerFileAttachment {
  const data = new TextEncoder().encode("hello");
  return {
    type: "file",
    id: `local-${name}`,
    name,
    mimeType: "text/plain",
    sizeBytes: data.byteLength,
    file: new File([data as BlobPart], name, { type: "text/plain" }),
  };
}

/** A peer computer that stages what it is sent and hands back the turn's references. */
function fakePeer() {
  const requests: ServerUploadAttachmentInput[] = [];
  let next = 0;
  const upload = vi.fn(
    async (input: ServerUploadAttachmentInput): Promise<ServerUploadAttachmentResult> => {
      requests.push(input);
      if (input.action === "cancel") return { action: "cancel", cancelled: true };
      next += 1;
      return {
        action: "upload",
        attachment: {
          type: input.type ?? "file",
          id: `att_v2_${String(next).padStart(32, "0")}`,
          name: input.name ?? "x",
          mimeType: input.mimeType ?? "application/octet-stream",
          sizeBytes: 1,
        } as never,
      };
    },
  );
  return { upload, requests };
}

describe("readPeerAttachmentUploader", () => {
  it("uploads through the peer's relay request and never for a local api", async () => {
    const request = vi.fn().mockResolvedValue({ action: "cancel", cancelled: true });
    const uploader = readPeerAttachmentUploader({ kind: "peer", request } as never);
    await uploader?.({ action: "cancel", attachmentId: "att_v2_1" });
    expect(request).toHaveBeenCalledWith(WS_METHODS.serverUploadAttachment, {
      action: "cancel",
      attachmentId: "att_v2_1",
    });
    expect(readPeerAttachmentUploader({ kind: "local", request } as never)).toBeNull();
  });
});

const run = async (outcome: "ok" | "rejected" | "unknown") => {
  const { upload, requests } = fakePeer();
  const staged = await stagePeerComposerAttachments({
    upload,
    threadId: THREAD,
    images: [image()],
    files: [],
  });
  const sent = staged.runWithDispatch(async () => {
    if (outcome === "rejected") throw new Error("rejected");
    if (outcome === "unknown") {
      throw Object.assign(new Error("lost"), {
        _tag: "WsTransportRequestInterruptedError",
        code: "WS_REQUEST_RECONNECTED",
        retryable: false,
        delivery: "unknown",
      });
    }
  });
  if (outcome === "ok") await sent;
  else await expect(sent).rejects.toThrow();
  await staged.cleanup();
  return requests.filter((request) => request.action === "cancel").length;
};

describe("stagePeerComposerAttachments", () => {
  it("uploads each image and file once, base64, for the peer's thread", async () => {
    const { upload, requests } = fakePeer();
    const staged = await stagePeerComposerAttachments({
      upload,
      threadId: THREAD,
      images: [image()],
      files: [file()],
    });
    expect(requests).toEqual([
      {
        action: "upload",
        threadId: THREAD,
        type: "image",
        name: "shot.png",
        mimeType: "image/png",
        dataBase64: Buffer.from(PNG_BYTES).toString("base64"),
      },
      {
        action: "upload",
        threadId: THREAD,
        type: "file",
        name: "notes.txt",
        mimeType: "text/plain",
        dataBase64: Buffer.from("hello").toString("base64"),
      },
    ]);
    expect(staged.attachments.map((attachment) => attachment.type)).toEqual(["image", "file"]);
  });

  it("cancels what it staged when a later upload fails, and keeps the error", async () => {
    const { upload, requests } = fakePeer();
    upload.mockImplementationOnce(upload.getMockImplementation()!);
    upload.mockImplementationOnce(async () => {
      throw new Error("Only PNG, JPEG, GIF and WebP images can be attached.");
    });
    await expect(
      stagePeerComposerAttachments({
        upload,
        threadId: THREAD,
        images: [image("a.png"), image("b.png")],
        files: [],
      }),
    ).rejects.toThrow("Only PNG, JPEG, GIF and WebP images can be attached.");
    expect(requests.filter((request) => request.action === "cancel")).toEqual([
      { action: "cancel", attachmentId: `att_v2_${"1".padStart(32, "0")}` },
    ]);
  });

  it("refuses a file over the relay ceiling before sending its bytes", async () => {
    const { upload } = fakePeer();
    const huge = image("huge.png");
    Object.defineProperty(huge.file, "size", { value: SERVER_UPLOAD_ATTACHMENT_MAX_BYTES + 1 });
    await expect(
      stagePeerComposerAttachments({ upload, threadId: THREAD, images: [huge], files: [] }),
    ).rejects.toThrow("'huge.png' exceeds the 10MB limit for another computer.");
    expect(upload).not.toHaveBeenCalled();
  });

  it("cancels on a rejected send, keeps them when the send is unconfirmed, and commits on success", async () => {
    expect(await run("ok")).toBe(0);
    expect(await run("rejected")).toBe(1);
    expect(await run("unknown")).toBe(0);
  });
});
