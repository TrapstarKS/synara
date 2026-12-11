import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { SERVER_READ_ATTACHMENT_MAX_BYTES } from "@synara/contracts";
import { Effect, Layer, Option } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readAttachmentImage, readFileImage, sniffRasterImageMimeType } from "./attachmentRead";
import { ServerConfig, type ServerConfigShape } from "./config";
import {
  ManagedAttachmentRepository,
  type ManagedAttachmentRepositoryShape,
} from "./persistence/Services/ManagedAttachments";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);

let attachmentsDir: string;
beforeEach(async () => {
  attachmentsDir = await FS.mkdtemp(Path.join(OS.tmpdir(), "synara-attachment-read-"));
});
afterEach(async () => {
  await FS.rm(attachmentsDir, { recursive: true, force: true });
});

const read = (attachmentId: string) =>
  Effect.runPromise(
    readAttachmentImage({ attachmentId }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ServerConfig, { attachmentsDir } as unknown as ServerConfigShape),
          Layer.succeed(ManagedAttachmentRepository, {
            // No managed blob is claimed in these fixtures.
            findClaimedById: () => Effect.succeed(Option.none()),
          } as unknown as ManagedAttachmentRepositoryShape),
          NodeServices.layer,
        ),
      ),
    ),
  );

describe("sniffRasterImageMimeType", () => {
  it("recognizes raster images by their bytes only", () => {
    expect(sniffRasterImageMimeType(PNG)).toBe("image/png");
    expect(sniffRasterImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffRasterImageMimeType(Buffer.from("GIF89a..."))).toBe("image/gif");
    expect(sniffRasterImageMimeType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffRasterImageMimeType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBe(
      null,
    );
    expect(sniffRasterImageMimeType(Buffer.from("<!doctype html>"))).toBeNull();
    expect(sniffRasterImageMimeType(new Uint8Array())).toBeNull();
  });
});

describe("readAttachmentImage", () => {
  it("returns a stored image as base64 with the type its bytes prove", async () => {
    await FS.writeFile(Path.join(attachmentsDir, "img-1.png"), PNG);
    expect(await read("img-1")).toEqual({
      result: { mimeType: "image/png", dataBase64: PNG.toString("base64") },
    });
  });

  it("refuses a non-image named like one, a missing id and an unclaimed managed id", async () => {
    await FS.writeFile(Path.join(attachmentsDir, "fake.png"), "<script>alert(1)</script>");
    expect(await read("fake")).toEqual({ refusal: "unsupported-type" });
    expect(await read("missing")).toEqual({ refusal: "not-found" });
    expect(await read("att_v2_unclaimed")).toEqual({ refusal: "not-found" });
  });

  it("refuses an image over the bridge ceiling without reading it", async () => {
    const large = Buffer.alloc(SERVER_READ_ATTACHMENT_MAX_BYTES + 1);
    PNG.copy(large);
    await FS.writeFile(Path.join(attachmentsDir, "large.png"), large);
    expect(await read("large")).toEqual({ refusal: "too-large" });
  });
});

describe("readFileImage", () => {
  it("reads an absolute image path and a relative one inside the thread folder", async () => {
    await FS.mkdir(Path.join(attachmentsDir, "docs"));
    await FS.writeFile(Path.join(attachmentsDir, "docs", "shot.png"), PNG);
    const expected = { result: { mimeType: "image/png", dataBase64: PNG.toString("base64") } };
    expect(await readFileImage({ path: Path.join(attachmentsDir, "docs", "shot.png") })).toEqual(
      expected,
    );
    expect(await readFileImage({ path: "docs/shot.png", cwd: attachmentsDir })).toEqual(expected);
  });

  it("keeps a relative path inside its folder and refuses what is not an image", async () => {
    const outside = await FS.mkdtemp(Path.join(OS.tmpdir(), "synara-file-image-outside-"));
    try {
      await FS.writeFile(Path.join(outside, "secret.png"), PNG);
      await FS.symlink(Path.join(outside, "secret.png"), Path.join(attachmentsDir, "link.png"));
      expect(
        await readFileImage({
          path: `../${Path.basename(outside)}/secret.png`,
          cwd: attachmentsDir,
        }),
      ).toEqual({ refusal: "not-found" });
      expect(await readFileImage({ path: "link.png", cwd: attachmentsDir })).toEqual({
        refusal: "not-found",
      });
      // A relative path needs an absolute folder to resolve against.
      expect(await readFileImage({ path: "link.png" })).toEqual({ refusal: "not-found" });
    } finally {
      await FS.rm(outside, { recursive: true, force: true });
    }
    await FS.writeFile(Path.join(attachmentsDir, "notes.png"), "# not an image");
    expect(await readFileImage({ path: Path.join(attachmentsDir, "notes.png") })).toEqual({
      refusal: "unsupported-type",
    });
    expect(await readFileImage({ path: Path.join(attachmentsDir, "missing.png") })).toEqual({
      refusal: "not-found",
    });
  });
});
