// FILE: attachmentRead.ts
// Purpose: Reads one conversation image by attachment id for `server.readAttachment`, the
//          only way a paired computer can show this computer's images: its bridge carries
//          WebSocket frames, never HTTP (DEV-54).
// Layer: server attachments
//
// Same id rules as the `/attachments/<id>` route: a claimed managed blob or a legacy id
// file, never a relative path, a staging object or an inline visual. Only raster images
// recognized by their bytes are returned, and only up to SERVER_READ_ATTACHMENT_MAX_BYTES,
// so the reader can serve them from its own origin without running anything.

import {
  SERVER_READ_ATTACHMENT_MAX_BYTES,
  type ServerReadAttachmentInput,
  type ServerReadAttachmentResult,
} from "@synara/contracts";
import { Effect, FileSystem, Option } from "effect";

import { resolveAttachmentRelativePath } from "./attachmentPaths";
import { resolveAttachmentPathById } from "./attachmentStore.ts";
import { ServerConfig } from "./config";
import { ManagedAttachmentRepository } from "./persistence/Services/ManagedAttachments";

export type ReadAttachmentRefusal = "not-found" | "too-large" | "unsupported-type";

const startsWith = (bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean =>
  bytes.length >= offset + prefix.length && prefix.every((byte, i) => bytes[offset + i] === byte);

/**
 * The raster type the bytes really are, or `null`. Extension and stored MIME are not
 * trusted: an SVG or HTML file named `.png` stays `null`.
 */
export function sniffRasterImageMimeType(
  bytes: Uint8Array,
): ServerReadAttachmentResult["mimeType"] | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) return "image/gif";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8))
    return "image/webp";
  return null;
}

/** Resolves the id like `/attachments/<id>` does for id lookups, then reads and checks it. */
export const readAttachmentImage = (input: ServerReadAttachmentInput) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const managed = input.attachmentId.startsWith("att_v2_")
      ? yield* (yield* ManagedAttachmentRepository)
          .findClaimedById({ attachmentId: input.attachmentId })
          .pipe(Effect.catch(() => Effect.succeed(Option.none())))
      : Option.none();
    const filePath = Option.isSome(managed)
      ? resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath: managed.value.relativePath,
        })
      : input.attachmentId.startsWith("att_v2_")
        ? null
        : resolveAttachmentPathById({
            attachmentsDir: config.attachmentsDir,
            attachmentId: input.attachmentId,
          });
    if (!filePath) return { refusal: "not-found" } as const;
    const info = yield* fileSystem.stat(filePath).pipe(Effect.catch(() => Effect.succeed(null)));
    if (!info || info.type !== "File") return { refusal: "not-found" } as const;
    const size = Number(info.size);
    if (size > SERVER_READ_ATTACHMENT_MAX_BYTES) return { refusal: "too-large" } as const;
    if (
      Option.isSome(managed) &&
      managed.value.sizeBytes !== null &&
      size !== managed.value.sizeBytes
    )
      return { refusal: "not-found" } as const;
    const bytes = yield* fileSystem
      .readFile(filePath)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!bytes) return { refusal: "not-found" } as const;
    // The file may have grown between stat and read.
    if (bytes.byteLength > SERVER_READ_ATTACHMENT_MAX_BYTES)
      return { refusal: "too-large" } as const;
    const mimeType = sniffRasterImageMimeType(bytes);
    if (!mimeType) return { refusal: "unsupported-type" } as const;
    return {
      result: { mimeType, dataBase64: Buffer.from(bytes).toString("base64") },
    } as const satisfies { readonly result: ServerReadAttachmentResult };
  });
