import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { SERVER_READ_ATTACHMENT_MAX_BYTES } from "@synara/contracts";
import { Effect, Layer, Option } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readAttachmentImage, sniffRasterImageMimeType } from "./attachmentRead";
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
