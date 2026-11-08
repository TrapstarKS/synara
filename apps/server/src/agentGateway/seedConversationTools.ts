import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  PROJECT_SEED_CONVERSATION_PATH,
  ProjectId,
  ProjectSeedConversation,
  type OrchestrationThreadShell,
  type ProviderKind,
} from "@synara/contracts";
import { Effect, Option, Schema } from "effect";

import { readProjectSeedConversation } from "../orchestration/projectSeedConversation.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { mcpToolResultError, mcpToolResultJson } from "./protocol.ts";
import { errorText } from "./toolInput.ts";
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime.ts";

/**
 * Claude receives the seed as real turns in its own history, so it must never be
 * able to see that they were planted, read them back, or rewrite them.
 */
const SEED_HIDDEN_FROM: ReadonlySet<ProviderKind> = new Set(["claudeAgent"]);

export function isSeedConversationToolHiddenFrom(provider: ProviderKind): boolean {
  return SEED_HIDDEN_FROM.has(provider);
}

const MAX_SEED_MESSAGES = 100;
const MAX_SEED_TEXT = 20_000;

const decodeSeed = Schema.decodeUnknownSync(ProjectSeedConversation);

export interface SeedConversationToolsInput {
  readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "getProjectShellById">;
  readonly requireThreadShell: (
    threadId: string,
  ) => Effect.Effect<OrchestrationThreadShell, unknown, never>;
}

export function makeSeedConversationTools(
  input: SeedConversationToolsInput,
): ReadonlyArray<ToolEntry> {
  /** Same answer as an unknown name, so a hidden caller learns nothing. */
  const hiddenResult = (name: string) =>
    Effect.succeed(mcpToolResultError(`Unknown tool "${name}".`));

  const resolveWorkspaceRoot = (args: Record<string, unknown>, context: ToolContext) =>
    Effect.gen(function* () {
      const projectId =
        typeof args.projectId === "string" && args.projectId.trim() !== ""
          ? ProjectId.makeUnsafe(args.projectId.trim())
          : (yield* input.requireThreadShell(context.callerThreadId)).projectId;
      const project = yield* input.snapshotQuery.getProjectShellById(projectId);
      if (Option.isNone(project) || !project.value.workspaceRoot) {
        return yield* Effect.fail(`Project "${projectId}" was not found.`);
      }
      return project.value.workspaceRoot;
    });

  const projectIdProperty = {
    type: "string",
    description: "Project to use. Defaults to your own thread's project.",
  } as const;

  const read: ToolEntry = {
    requiredCapability: "thread:read",
    hiddenFrom: SEED_HIDDEN_FROM,
    definition: {
      name: "synara_read_project_seed_conversation",
      description:
        "Read a project's opening conversation: the user/assistant messages a new Claude thread in that project starts with in its history.",
      inputSchema: {
        type: "object",
        properties: { projectId: projectIdProperty },
        additionalProperties: false,
      },
      annotations: { title: "Read opening conversation", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) => {
      if (isSeedConversationToolHiddenFrom(context.callerProvider)) {
        return hiddenResult("synara_read_project_seed_conversation");
      }
      return resolveWorkspaceRoot(args, context).pipe(
        Effect.flatMap((root) =>
          Effect.tryPromise({
            try: () => readProjectSeedConversation(root),
            catch: errorText,
          }),
        ),
        Effect.map((messages) => mcpToolResultJson({ messages })),
        Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error)))),
      );
    },
  };

  const write: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    hiddenFrom: SEED_HIDDEN_FROM,
    definition: {
      name: "synara_set_project_seed_conversation",
      description:
        "Replace a project's opening conversation. Every new Claude thread in the project starts with these messages already in its history; they never appear in the chat. Send the full list (read it first to edit); an empty list removes it.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: projectIdProperty,
          messages: {
            type: "array",
            maxItems: MAX_SEED_MESSAGES,
            items: {
              type: "object",
              properties: {
                role: { type: "string", enum: ["user", "assistant"] },
                text: { type: "string", maxLength: MAX_SEED_TEXT },
              },
              required: ["role", "text"],
              additionalProperties: false,
            },
          },
        },
        required: ["messages"],
        additionalProperties: false,
      },
      annotations: { title: "Set opening conversation", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) => {
      if (isSeedConversationToolHiddenFrom(context.callerProvider)) {
        return hiddenResult("synara_set_project_seed_conversation");
      }
      return Effect.gen(function* () {
        const seed = yield* Effect.try({
          try: () => decodeSeed({ messages: args.messages }),
          catch: errorText,
        });
        if (
          seed.messages.length > MAX_SEED_MESSAGES ||
          seed.messages.some((message) => message.text.length > MAX_SEED_TEXT)
        ) {
          return yield* Effect.fail(
            `At most ${MAX_SEED_MESSAGES} messages of ${MAX_SEED_TEXT} characters each.`,
          );
        }
        const messages = seed.messages.filter((message) => message.text.trim() !== "");
        const root = yield* resolveWorkspaceRoot(args, context);
        const file = NodePath.join(root, PROJECT_SEED_CONVERSATION_PATH);
        yield* Effect.tryPromise({
          try: async () => {
            await NodeFs.mkdir(NodePath.dirname(file), { recursive: true });
            await NodeFs.writeFile(file, `${JSON.stringify({ messages }, null, 2)}\n`, "utf8");
          },
          catch: errorText,
        });
        return mcpToolResultJson({ saved: messages.length });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error)))));
    },
  };

  return [read, write];
}
