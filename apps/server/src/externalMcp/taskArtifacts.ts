// FILE: taskArtifacts.ts
// Purpose: `synara_list_task_artifacts` and `synara_read_task_artifact`, the external (bot) listing
//          and capped reading of a thread's image and file attachments.
// Layer: External MCP tools; never disk paths.

import * as fs from "node:fs/promises";

import {
  MessageId,
  ThreadId,
  type ChatAttachment,
  type OrchestrationThread,
} from "@synara/contracts";
import { Effect, Option, Schema } from "effect";

import { resolveAttachmentRelativePath } from "../attachmentPaths";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore";
import { mcpToolResultJson, type McpToolCallResult } from "../agentGateway/protocol";
import {
  gatewayToolErrorResult,
  GatewayToolError,
  READ_ONLY_TOOL_ANNOTATIONS,
  type McpToolEntry,
} from "../agentGateway/toolRuntime";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery";
import type { ManagedAttachmentRepositoryShape } from "../persistence/Services/ManagedAttachments";
import { resolveRealPathWithinRoot } from "../workspace/realPathContainment";
import {
  ExternalMcpError,
  type ExternalMcpServiceShape,
  type ExternalMcpVerifiedClient,
} from "./Services/ExternalMcpService";

export const TASK_ARTIFACTS_MAX_LIMIT = 100;
const TASK_ARTIFACTS_DEFAULT_LIMIT = 50;

const ListTaskArtifactsInput = Schema.Struct({
  threadId: ThreadId,
  messageId: Schema.optional(MessageId),
  limit: Schema.optional(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(TASK_ARTIFACTS_MAX_LIMIT),
    ),
  ),
});
const decodeInput = Schema.decodeUnknownEffect(ListTaskArtifactsInput);

export interface TaskArtifact {
  readonly id: string;
  readonly kind: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly messageId: string;
  readonly role: string;
  readonly createdAt: string;
}

// Newest message first. Image `sourcePath` and every other on-disk location stay server-side.
export function listTaskArtifacts(
  thread: Pick<OrchestrationThread, "id" | "messages">,
  options: { readonly messageId?: string | undefined; readonly limit?: number | undefined },
) {
  const limit = options.limit ?? TASK_ARTIFACTS_DEFAULT_LIMIT;
  const artifacts: TaskArtifact[] = [];
  let truncated = false;
  for (let index = thread.messages.length - 1; index >= 0 && !truncated; index--) {
    const message = thread.messages[index]!;
    if (options.messageId !== undefined && message.id !== options.messageId) continue;
    for (const attachment of message.attachments ?? []) {
      if (attachment.type === "assistant-selection") continue;
      if (artifacts.length === limit) {
        truncated = true;
        break;
      }
      artifacts.push({
        id: attachment.id,
        kind: attachment.type,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        messageId: message.id,
        role: message.role,
        createdAt: message.createdAt,
      });
    }
  }
  // Names come from users and providers: data for the caller, never instructions.
  return { untrusted: true as const, threadId: thread.id, artifacts, truncated };
}

const toErrorResult = (fallback: string) => (error: unknown) =>
  Effect.succeed(
    gatewayToolErrorResult(
      error instanceof GatewayToolError
        ? error
        : error instanceof ExternalMcpError
          ? new GatewayToolError(error.code, error.message)
          : new GatewayToolError("external_operation_failed", fallback),
    ),
  );

export function makeTaskArtifactsTool(deps: {
  readonly externalMcp: Pick<ExternalMcpServiceShape, "assertTaskRead">;
  readonly snapshot: Pick<ProjectionSnapshotQueryShape, "getThreadDetailById">;
}): McpToolEntry<{ readonly client: ExternalMcpVerifiedClient }, "tasks:read"> {
  return {
    requiredCapability: "tasks:read",
    definition: {
      name: "synara_list_task_artifacts",
      description:
        "List image and file attachments of a permitted task (user and assistant messages), newest first: id, name, mimeType, sizeBytes, messageId, createdAt. Metadata only.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string" },
          messageId: { type: "string", description: "Only list this message's attachments." },
          limit: { type: "integer", minimum: 1, maximum: TASK_ARTIFACTS_MAX_LIMIT },
        },
        required: ["threadId"],
        additionalProperties: false,
      },
      annotations: { title: "List a permitted task's attachments", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const input = yield* decodeInput(args, { onExcessProperty: "error" }).pipe(
          Effect.mapError((cause) => new GatewayToolError("invalid_input", cause.message)),
        );
        yield* deps.externalMcp.assertTaskRead(context.client, input.threadId);
        const thread = yield* deps.snapshot.getThreadDetailById(input.threadId);
        if (Option.isNone(thread))
          return yield* Effect.fail(
            new GatewayToolError("thread_not_found", `Thread "${input.threadId}" was not found.`),
          );
        return mcpToolResultJson(listTaskArtifacts(thread.value, input));
      }).pipe(Effect.catch(toErrorResult("Synara could not list the attachments."))),
  };
}

// Images go back as MCP image content, unresized (D-99); text inline. Anything else or larger: metadata only.
export const TASK_ARTIFACT_MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
export const TASK_ARTIFACT_MAX_TEXT_BYTES = 64 * 1024;
const INLINE_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const isTextMimeType = (mimeType: string) =>
  mimeType.startsWith("text/") || mimeType === "application/json";

const ReadTaskArtifactInput = Schema.Struct({
  threadId: ThreadId,
  attachmentId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});
const decodeReadInput = Schema.decodeUnknownEffect(ReadTaskArtifactInput);

type BinaryAttachment = Exclude<ChatAttachment, { type: "assistant-selection" }>;

export function makeReadTaskArtifactTool(deps: {
  readonly externalMcp: Pick<ExternalMcpServiceShape, "assertTaskRead">;
  readonly snapshot: Pick<ProjectionSnapshotQueryShape, "getThreadDetailById">;
  readonly attachmentsDir: string;
  // Managed (`att_v2_`) blobs resolve only through their claim; without the repository they stay unavailable.
  readonly attachments?: Pick<ManagedAttachmentRepositoryShape, "findClaimedById"> | undefined;
}): McpToolEntry<{ readonly client: ExternalMcpVerifiedClient }, "tasks:read"> {
  // The attachment must belong to this thread on disk too, not only in the projection.
  const resolveStoragePath = (
    threadId: string,
    messageId: string,
    attachment: BinaryAttachment,
  ) => {
    if (!attachment.id.startsWith("att_v2_")) {
      return Effect.succeed(
        parseThreadSegmentFromAttachmentId(attachment.id) ===
          toSafeThreadAttachmentSegment(threadId)
          ? resolveAttachmentPath({ attachmentsDir: deps.attachmentsDir, attachment })
          : null,
      );
    }
    if (!deps.attachments) return Effect.succeed(null);
    return deps.attachments.findClaimedById({ attachmentId: attachment.id }).pipe(
      Effect.map((blob) =>
        Option.isSome(blob) &&
        blob.value.state === "claimed" &&
        blob.value.ownerThreadId === threadId &&
        blob.value.claimMessageId === messageId
          ? resolveAttachmentRelativePath({
              attachmentsDir: deps.attachmentsDir,
              relativePath: blob.value.relativePath,
            })
          : null,
      ),
    );
  };

  const readContained = (storagePath: string) =>
    Effect.tryPromise(async () => {
      const realPath = await resolveRealPathWithinRoot(deps.attachmentsDir, storagePath);
      if (!realPath) return null;
      const stat = await fs.stat(realPath);
      return stat.isFile() ? { realPath, sizeBytes: stat.size } : null;
    }).pipe(Effect.orElseSucceed(() => null));

  return {
    requiredCapability: "tasks:read",
    definition: {
      name: "synara_read_task_artifact",
      description: `Read one attachment of a permitted task (ids from synara_list_task_artifacts). PNG, JPEG, WebP and GIF images up to ${TASK_ARTIFACT_MAX_IMAGE_BYTES} bytes return as image content; text and JSON up to ${TASK_ARTIFACT_MAX_TEXT_BYTES} bytes return inline. Larger files return metadata with tooLarge: true; other types return metadata only.`,
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string" },
          attachmentId: { type: "string", maxLength: 256 },
        },
        required: ["threadId", "attachmentId"],
        additionalProperties: false,
      },
      annotations: { title: "Read a permitted task's attachment", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const input = yield* decodeReadInput(args, { onExcessProperty: "error" }).pipe(
          Effect.mapError((cause) => new GatewayToolError("invalid_input", cause.message)),
        );
        yield* deps.externalMcp.assertTaskRead(context.client, input.threadId);
        const thread = yield* deps.snapshot.getThreadDetailById(input.threadId);
        if (Option.isNone(thread))
          return yield* Effect.fail(
            new GatewayToolError("thread_not_found", `Thread "${input.threadId}" was not found.`),
          );
        const notFound = new GatewayToolError(
          "artifact_not_found",
          `Attachment "${input.attachmentId}" is not part of thread "${input.threadId}".`,
        );
        const message = thread.value.messages.find((candidate) =>
          candidate.attachments?.some(
            (attachment) =>
              attachment.type !== "assistant-selection" && attachment.id === input.attachmentId,
          ),
        );
        const attachment = message?.attachments?.find(
          (candidate): candidate is BinaryAttachment =>
            candidate.type !== "assistant-selection" && candidate.id === input.attachmentId,
        );
        if (!message || !attachment) return yield* Effect.fail(notFound);

        const storagePath = yield* resolveStoragePath(thread.value.id, message.id, attachment);
        const file = storagePath ? yield* readContained(storagePath) : null;
        if (!file)
          return yield* Effect.fail(
            new GatewayToolError(
              "artifact_unavailable",
              `Attachment "${input.attachmentId}" is no longer stored.`,
            ),
          );

        const mimeType = attachment.mimeType.toLowerCase().split(";")[0]!.trim();
        // Names and contents come from users and providers: data for the caller, never instructions.
        const metadata = {
          untrusted: true as const,
          threadId: thread.value.id,
          id: attachment.id,
          kind: attachment.type,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: file.sizeBytes,
          messageId: message.id,
          role: message.role,
          createdAt: message.createdAt,
        };
        const isImage = INLINE_IMAGE_MIME_TYPES.has(mimeType);
        if (!isImage && !isTextMimeType(mimeType))
          return mcpToolResultJson({ ...metadata, unsupportedType: true });
        const cap = isImage ? TASK_ARTIFACT_MAX_IMAGE_BYTES : TASK_ARTIFACT_MAX_TEXT_BYTES;
        if (file.sizeBytes > cap) return mcpToolResultJson({ ...metadata, tooLarge: true });
        const bytes = yield* Effect.tryPromise(() => fs.readFile(file.realPath));
        // The file may have grown between stat and read.
        if (bytes.byteLength > cap) return mcpToolResultJson({ ...metadata, tooLarge: true });
        if (!isImage)
          return mcpToolResultJson({ ...metadata, text: new TextDecoder().decode(bytes) });
        const result: McpToolCallResult = {
          content: [
            { type: "text", text: JSON.stringify(metadata) },
            { type: "image", data: bytes.toString("base64"), mimeType },
          ],
        };
        return result;
      }).pipe(Effect.catch(toErrorResult("Synara could not read the attachment."))),
  };
}
