// FILE: taskArtifacts.ts
// Purpose: `synara_list_task_artifacts`, the external (bot) listing of a thread's image and file attachments.
// Layer: External MCP tool; metadata only, never disk paths or attachment bytes.

import { MessageId, ThreadId, type OrchestrationThread } from "@synara/contracts";
import { Effect, Option, Schema } from "effect";

import { mcpToolResultJson } from "../agentGateway/protocol";
import {
  gatewayToolErrorResult,
  GatewayToolError,
  READ_ONLY_TOOL_ANNOTATIONS,
  type McpToolEntry,
} from "../agentGateway/toolRuntime";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery";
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
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            gatewayToolErrorResult(
              error instanceof GatewayToolError
                ? error
                : error instanceof ExternalMcpError
                  ? new GatewayToolError(error.code, error.message)
                  : new GatewayToolError(
                      "external_operation_failed",
                      "Synara could not list the attachments.",
                    ),
            ),
          ),
        ),
      ),
  };
}
