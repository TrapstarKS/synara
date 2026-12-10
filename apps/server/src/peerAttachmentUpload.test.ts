import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  SERVER_UPLOAD_ATTACHMENT_MAX_BYTES,
  ServerUploadAttachmentInput,
  ThreadId,
  type ServerUploadAttachmentResult,
} from "@synara/contracts";
import { Effect, Layer, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  attachmentPrincipalForSession,
  type ManagedAttachmentPrincipal,
} from "./managedAttachmentPrincipal";
import { uploadPeerAttachment } from "./peerAttachmentUpload";
import { makeManagedAttachmentRepositoryLive } from "./persistence/Layers/ManagedAttachments";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite";
import {
  DEFAULT_MANAGED_ATTACHMENT_LIMITS,
  ManagedAttachmentRepository,
  type ManagedAttachmentRepositoryShape,
} from "./persistence/Services/ManagedAttachments";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);
const peerA = attachmentPrincipalForSession("peer-session-a");
const peerB = attachmentPrincipalForSession("peer-session-b");
const roots: string[] = [];
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function withUploads<A>(
  program: (input: {
    readonly attachmentsDir: string;
    readonly repository: ManagedAttachmentRepositoryShape;
    readonly upload: (
      input: ServerUploadAttachmentInput,
      principal?: ManagedAttachmentPrincipal,
    ) => Promise<ServerUploadAttachmentResult>;
    readonly fail: (
      input: ServerUploadAttachmentInput,
      principal?: ManagedAttachmentPrincipal,
    ) => Promise<string>;
  }) => Promise<A>,
): Promise<A> {
  const attachmentsDir = await fs.mkdtemp(path.join(os.tmpdir(), "synara-peer-upload-"));
  roots.push(attachmentsDir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* ManagedAttachmentRepository;
      return yield* Effect.promise(() =>
        program({
          attachmentsDir,
          repository,
          upload: (input, principal = peerA) =>
            run(uploadPeerAttachment(input, { attachmentsDir, repository, principal })),
          fail: (input, principal = peerA) =>
            run(
              uploadPeerAttachment(input, { attachmentsDir, repository, principal }).pipe(
                Effect.flip,
                Effect.map((error) => error.message),
              ),
            ),
        }),
      );
    }).pipe(
      Effect.provide(
        makeManagedAttachmentRepositoryLive(DEFAULT_MANAGED_ATTACHMENT_LIMITS).pipe(
          Layer.provideMerge(SqlitePersistenceMemory),
        ),
      ),
    ),
  );
}

const imageInput = (overrides: Partial<{ name: string; mimeType: string; data: Buffer }> = {}) =>
  ({
    action: "upload",
    threadId: "thread-1",
    type: "image",
    name: overrides.name ?? "shot.png",
    mimeType: overrides.mimeType ?? "image/png",
    dataBase64: (overrides.data ?? PNG).toString("base64"),
  }) as ServerUploadAttachmentInput;

describe("uploadPeerAttachment", () => {
  it("stores an image for the sending session and returns only the turn's reference", async () => {
    await withUploads(async ({ upload, attachmentsDir }) => {
      const result = await upload(imageInput());
      expect(result).toMatchObject({
        action: "upload",
        attachment: {
          type: "image",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: PNG.length,
        },
      });
      if (result.action !== "upload") throw new Error("expected an upload result");
      expect(result.attachment.id).toMatch(/^att_v2_[0-9a-f]{32}$/u);
      expect(Object.keys(result.attachment).toSorted()).toEqual(
        ["id", "mimeType", "name", "sizeBytes", "type"].toSorted(),
      );
      expect(await fs.readdir(path.join(attachmentsDir, ".staging"))).toEqual([]);
    });
  });

  it("types an image by its bytes, not by what the sender declared", async () => {
    await withUploads(async ({ upload, fail }) => {
      const result = await upload(imageInput({ mimeType: "image/jpeg", name: "x.jpg" }));
      expect(result).toMatchObject({ attachment: { mimeType: "image/png" } });
      expect(await fail(imageInput({ data: Buffer.from("<svg xmlns='x'/>") }))).toBe(
        "Only PNG, JPEG, GIF and WebP images can be attached.",
      );
      expect(await fail(imageInput({ data: Buffer.from("<html></html>"), name: "a.png" }))).toBe(
        "Only PNG, JPEG, GIF and WebP images can be attached.",
      );
    });
  });

  it("refuses malformed base64, empty data and data over the frame ceiling", async () => {
    await withUploads(async ({ fail }) => {
      const base = imageInput();
      for (const dataBase64 of ["", "not base64!", "AAA", "AA=A", "A".repeat(3)]) {
        expect(await fail({ ...base, dataBase64 } as ServerUploadAttachmentInput)).toBe(
          "The attachment data is invalid.",
        );
      }
      const oversized = Buffer.alloc(SERVER_UPLOAD_ATTACHMENT_MAX_BYTES + 3);
      PNG.copy(oversized);
      expect(await fail(imageInput({ data: oversized }))).toBe(
        "The attachment is too large to send to another computer.",
      );
    });
  });

  it("refuses an upload without its fields and a cancel without an id", async () => {
    await withUploads(async ({ fail }) => {
      expect(await fail({ action: "upload", threadId: ThreadId.makeUnsafe("thread-1") })).toBe(
        "The attachment upload is incomplete.",
      );
      expect(await fail({ action: "cancel" })).toBe("The attachment id is missing.");
    });
  });

  it("keeps the wire schema's own base64 length ceiling", () => {
    const decode = Schema.decodeUnknownSync(ServerUploadAttachmentInput);
    expect(() => decode({ ...imageInput(), dataBase64: "A".repeat(13_981_020) })).toThrow();
  });

  it("stores a file under its declared name and type", async () => {
    await withUploads(async ({ upload }) => {
      const data = Buffer.from("hello notes");
      const result = await upload({
        action: "upload",
        threadId: ThreadId.makeUnsafe("thread-1"),
        type: "file",
        name: "notes.txt",
        mimeType: "text/plain",
        dataBase64: data.toString("base64"),
      });
      expect(result).toMatchObject({
        attachment: {
          type: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: data.length,
        },
      });
    });
  });

  it("lets only the staging session cancel, and never a claimed attachment", async () => {
    await withUploads(async ({ upload, repository }) => {
      const staged = await upload(imageInput());
      if (staged.action !== "upload") throw new Error("expected an upload result");
      const id = staged.attachment.id;
      const cancelAs = (principal: ManagedAttachmentPrincipal) =>
        Effect.runPromise(
          uploadPeerAttachment(
            { action: "cancel", attachmentId: id },
            { attachmentsDir: "unused", repository, principal },
          ),
        );
      expect(await cancelAs(peerB)).toEqual({ action: "cancel", cancelled: false });
      expect(await cancelAs(peerA)).toEqual({ action: "cancel", cancelled: true });

      const second = await upload(imageInput());
      if (second.action !== "upload") throw new Error("expected an upload result");
      await Effect.runPromise(
        repository.claimForAcceptedTurn({
          attachmentIds: [second.attachment.id],
          ownerThreadId: "thread-1",
          ownerKind: peerA.ownerKind,
          ownerId: peerA.ownerId,
          commandId: "cmd-1",
          messageId: "msg-1",
          now: new Date().toISOString(),
        } as never),
      );
      expect(
        await Effect.runPromise(
          uploadPeerAttachment(
            { action: "cancel", attachmentId: second.attachment.id },
            { attachmentsDir: "unused", repository, principal: peerA },
          ),
        ),
      ).toEqual({ action: "cancel", cancelled: false });
    });
  });

  it("only another session's turn is refused the claim", async () => {
    await withUploads(async ({ upload, repository }) => {
      const staged = await upload(imageInput());
      if (staged.action !== "upload") throw new Error("expected an upload result");
      const claimAs = (principal: ManagedAttachmentPrincipal) =>
        Effect.runPromise(
          repository.claimForAcceptedTurn({
            attachmentIds: [staged.attachment.id],
            ownerThreadId: "thread-1",
            ownerKind: principal.ownerKind,
            ownerId: principal.ownerId,
            commandId: "cmd-claim",
            messageId: "msg-claim",
            now: new Date().toISOString(),
          } as never),
        );
      expect((await claimAs(peerB)).status).toBe("rejected");
      expect((await claimAs(peerA)).status).toBe("claimed");
    });
  });
});
