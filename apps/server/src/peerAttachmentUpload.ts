// FILE: peerAttachmentUpload.ts
// Purpose: `server.uploadAttachment`, the only way a paired computer can attach an image or file
//          to a message for a thread of this computer: its bridge carries WebSocket frames, never
//          the HTTP upload a local window uses.
// Layer: server attachments
//
// The bytes enter the same managed store as `POST /attachments` (reservation, quota, staging
// expiry, claim on the owner's `thread.turn.start`) and belong to the principal of the session
// that sent them, so no other session can claim or cancel them. Images must be raster images
// recognized by their bytes. The frame ceiling (SERVER_UPLOAD_ATTACHMENT_MAX_BYTES) applies to
// files too. No path, hash or credential is returned: only the attachment the turn references.

import {
  SERVER_UPLOAD_ATTACHMENT_MAX_BYTES,
  WsRpcError,
  type ServerUploadAttachmentInput,
  type ServerUploadAttachmentResult,
} from "@synara/contracts";
import { Effect } from "effect";

import { sniffRasterImageMimeType } from "./attachmentRead";
import type { ManagedAttachmentPrincipal } from "./managedAttachmentPrincipal";
import {
  ManagedAttachmentStoreError,
  persistReservedManagedAttachment,
  reserveManagedAttachmentUpload,
} from "./managedAttachmentStore";
import type { ManagedAttachmentRepositoryShape } from "./persistence/Services/ManagedAttachments";

// Linear (no nested groups): a 14 MB body must not overflow the regex engine's stack.
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const refuse = (message: string) => new WsRpcError({ message, retryable: false });

/** Strict base64: a malformed body is refused, never decoded leniently into other bytes. */
function decodeBase64(value: string): Uint8Array | null {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) return null;
  return Buffer.from(value, "base64");
}

export interface PeerAttachmentUploadContext {
  readonly attachmentsDir: string;
  readonly repository: ManagedAttachmentRepositoryShape;
  readonly principal: ManagedAttachmentPrincipal;
  readonly now?: () => string;
}

export const uploadPeerAttachment = (
  input: ServerUploadAttachmentInput,
  context: PeerAttachmentUploadContext,
): Effect.Effect<ServerUploadAttachmentResult, WsRpcError> => {
  const now = context.now ?? (() => new Date().toISOString());
  const { principal, repository } = context;
  if (input.action === "cancel") {
    const attachmentId = input.attachmentId;
    if (attachmentId === undefined) return Effect.fail(refuse("The attachment id is missing."));
    // Only the session that staged the bytes can cancel them; an attachment already claimed by a
    // turn, or one this session never staged, is simply not cancelled.
    return repository
      .cancelStaged({
        attachmentId,
        ownerKind: principal.ownerKind,
        ownerId: principal.ownerId,
        reason: "client-cancelled",
        requestedAt: now(),
      })
      .pipe(
        Effect.map(
          (result) =>
            ({
              action: "cancel",
              cancelled: result.status !== "not-found" && result.status !== "already-claimed",
            }) as const,
        ),
        Effect.mapError(() => refuse("Could not cancel the attachment.")),
      );
  }

  const { threadId, type, name, mimeType: declaredMimeType, dataBase64 } = input;
  if (
    threadId === undefined ||
    type === undefined ||
    name === undefined ||
    declaredMimeType === undefined ||
    dataBase64 === undefined
  ) {
    return Effect.fail(refuse("The attachment upload is incomplete."));
  }
  return Effect.gen(function* () {
    const bytes = decodeBase64(dataBase64);
    if (bytes === null || bytes.byteLength === 0) {
      return yield* Effect.fail(refuse("The attachment data is invalid."));
    }
    if (bytes.byteLength > SERVER_UPLOAD_ATTACHMENT_MAX_BYTES) {
      return yield* Effect.fail(refuse("The attachment is too large to send to another computer."));
    }
    let mimeType = declaredMimeType;
    if (type === "image") {
      // Neither the declared type nor the name is trusted: an SVG or HTML file named `.png`
      // stays refused, as it does for `server.readAttachment`.
      const sniffed = sniffRasterImageMimeType(bytes);
      if (sniffed === null) {
        return yield* Effect.fail(refuse("Only PNG, JPEG, GIF and WebP images can be attached."));
      }
      mimeType = sniffed;
    }
    const startedAt = now();
    const reservation = yield* reserveManagedAttachmentUpload({
      type,
      threadId,
      name,
      mimeType,
      reservedBytes: bytes.byteLength,
      now: startedAt,
      principal,
      repository,
    });
    const attachment = yield* persistReservedManagedAttachment({
      reservation,
      bytes,
      attachmentsDir: context.attachmentsDir,
      now: now(),
      principal,
      repository,
    });
    return { action: "upload", attachment } as const;
  }).pipe(
    Effect.mapError((error) =>
      error instanceof WsRpcError
        ? error
        : refuse(
            error instanceof ManagedAttachmentStoreError
              ? error.message
              : "Could not store the attachment.",
          ),
    ),
  );
};
