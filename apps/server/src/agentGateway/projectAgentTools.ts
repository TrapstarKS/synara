import { randomUUID } from "node:crypto";

import {
  HubConfigPatch,
  HubMoveRequest,
  HubSpec,
  ProjectAgentForgetInput,
  ProjectAgentGetOverviewInput,
  ProjectAgentLibraryAddInput,
  ProjectAgentLibraryListInput,
  ProjectAgentLinkRepositoryInput,
  ProjectAgentListTasksInput,
  ProjectAgentListThreadsInput,
  ProjectAgentReadDocumentInput,
  ProjectAgentRememberInput,
  ProjectAgentReportResultInput,
  ProjectAgentRequestId,
  ProjectAgentWriteDocumentInput,
  ProjectId,
  ThreadId,
} from "@synara/contracts";
import { Effect, Schema } from "effect";

import type { ProjectAgentServiceShape } from "../projectAgent/Services/ProjectAgentService.ts";
import type { HubMessageSender } from "../projectAgent/hubCoordinatorMessaging.ts";
import { listProjectLibrary, readProjectDocument } from "./projectDocs.ts";
import { mcpToolResultError, mcpToolResultJson } from "./protocol.ts";
import { ToolInputError, errorText } from "./toolInput.ts";
import {
  READ_ONLY_TOOL_ANNOTATIONS,
  WRITE_TOOL_ANNOTATIONS,
  type ToolEntry,
} from "./toolRuntime.ts";

const HubProposeCreateInput = Schema.Struct({
  requestId: ProjectAgentRequestId,
  spec: HubSpec,
});

// Flat on purpose: the patch fields sit next to requestId and projectId.
// Unknown keys (a `delete` flag, for one) are refused instead of dropped.
const HubProposeUpdateInput = Schema.Struct({
  requestId: ProjectAgentRequestId,
  projectId: ProjectId,
  ...HubConfigPatch.fields,
});

const HubCreateInput = Schema.Struct({
  requestId: ProjectAgentRequestId,
  spec: HubSpec,
});

const HubSendMessageInput = Schema.Struct({
  projectId: ProjectId,
  text: Schema.String,
  mode: Schema.optional(Schema.Literals(["queue", "steer"])),
  idempotencyKey: Schema.optional(Schema.String),
});

const HubReadCoordinatorInput = Schema.Struct({
  projectId: ProjectId,
  limit: Schema.optional(Schema.Number),
});

// Peer delegation reaches these tools as a remote sender: queue only.
const senderOf = (context: { readonly remoteCaller?: unknown }): HubMessageSender =>
  context.remoteCaller !== undefined ? { kind: "remote-agent" } : { kind: "agent" };

interface ProjectAgentToolDependencies {
  readonly projectAgent: ProjectAgentServiceShape;
}

// Repositories are named by project id or by folder. Folders resolve to the
// existing Synara project that owns them (Windows and POSIX spellings match)
// and merge into the ids the schema validates; the path keys never reach it.
const splitRepositoryPaths = (
  args: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): Effect.Effect<
  { readonly rest: Record<string, unknown>; readonly paths: Record<string, string[]> },
  ToolInputError
> =>
  Effect.gen(function* () {
    const rest = { ...args };
    const paths: Record<string, string[]> = {};
    for (const key of keys) {
      const value = rest[key];
      delete rest[key];
      if (value === undefined) continue;
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        return yield* Effect.fail(new ToolInputError(`${key} must be an array of folder paths.`));
      }
      paths[key] = value as string[];
    }
    return { rest, paths };
  });

const mergeResolvedIds = (
  ids: ReadonlyArray<string> | undefined,
  resolved: ReadonlyArray<string>,
): string[] | undefined =>
  ids === undefined && resolved.length === 0
    ? undefined
    : [...new Set([...(ids ?? []), ...resolved])];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function makeProjectAgentTools(
  dependencies: ProjectAgentToolDependencies,
): ReadonlyArray<ToolEntry> {
  const { projectAgent } = dependencies;

  const resolvePrincipal = (threadId: string) =>
    projectAgent
      .resolvePrincipalForThread(ThreadId.makeUnsafe(threadId))
      .pipe(Effect.mapError((error) => new ToolInputError(error.message)));

  // Tool args are untrusted agent input — decode them through the same
  // contract schemas the service enforces for its own callers so limits like
  // note/title/path length apply to tool calls too.
  const decodeInput = <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    args: unknown,
  ): Effect.Effect<S["Type"], ToolInputError> =>
    Effect.try({
      try: () => Schema.decodeUnknownSync(schema)(args),
      catch: (error) => new ToolInputError(`Invalid tool input: ${errorText(error)}`),
    });

  const prepareCreateArgs = (
    args: Record<string, unknown>,
    principal: Parameters<typeof projectAgent.resolveRepositoryPaths>[1],
  ) =>
    Effect.gen(function* () {
      const { allowDuplicate, ...top } = args;
      if (allowDuplicate !== undefined && typeof allowDuplicate !== "boolean") {
        return yield* Effect.fail(new ToolInputError("allowDuplicate must be a boolean."));
      }
      if (!isRecord(top.spec)) return { args: top, allowDuplicate: allowDuplicate === true };
      const { rest, paths } = yield* splitRepositoryPaths(top.spec, ["linkedWorkspacePaths"]);
      const wanted = paths.linkedWorkspacePaths ?? [];
      const resolved =
        wanted.length === 0
          ? []
          : yield* projectAgent
              .resolveRepositoryPaths(wanted, principal)
              .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
      const linked = mergeResolvedIds(
        Array.isArray(rest.linkedProjectIds) ? (rest.linkedProjectIds as string[]) : undefined,
        resolved,
      );
      return {
        args: {
          ...top,
          spec: { ...rest, ...(linked !== undefined ? { linkedProjectIds: linked } : {}) },
        },
        allowDuplicate: allowDuplicate === true,
      };
    });

  const prepareUpdateArgs = (
    args: Record<string, unknown>,
    principal: Parameters<typeof projectAgent.resolveRepositoryPaths>[1],
  ) =>
    Effect.gen(function* () {
      const { rest, paths } = yield* splitRepositoryPaths(args, [
        "linkedWorkspacePaths",
        "unlinkedWorkspacePaths",
      ]);
      const resolve = (list: string[] | undefined) =>
        list === undefined || list.length === 0
          ? Effect.succeed([] as ReadonlyArray<string>)
          : projectAgent
              .resolveRepositoryPaths(list, principal)
              .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
      const linked = mergeResolvedIds(
        Array.isArray(rest.linkedProjectIds) ? (rest.linkedProjectIds as string[]) : undefined,
        yield* resolve(paths.linkedWorkspacePaths),
      );
      const unlinked = mergeResolvedIds(
        Array.isArray(rest.unlinkedProjectIds) ? (rest.unlinkedProjectIds as string[]) : undefined,
        yield* resolve(paths.unlinkedWorkspacePaths),
      );
      return {
        ...rest,
        ...(linked !== undefined ? { linkedProjectIds: linked } : {}),
        ...(unlinked !== undefined ? { unlinkedProjectIds: unlinked } : {}),
      };
    });

  const getOverview: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_project_get_overview",
      description:
        'Read the current hub\'s overview: goal, focus, blockers, last summary, and linked repositories (the coordinator may create threads in any of them). No document bodies. Pass view "config" for the compact hub config instead: models and windows per role, limits, runtime mode, links, memory, library, routines (no prompts) and revision.',
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          view: { type: "string", enum: ["overview", "config"] },
        },
        required: ["projectId"],
      },
      annotations: { title: "Read project overview", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentGetOverviewInput, args);
        const toToolError = (error: { readonly message: string }) =>
          new ToolInputError(error.message);
        if (input.view === "config") {
          return mcpToolResultJson(
            yield* projectAgent.getConfigView(input, principal).pipe(Effect.mapError(toToolError)),
          );
        }
        const overview = yield* projectAgent
          .getOverview(input, principal)
          .pipe(Effect.mapError(toToolError));
        return mcpToolResultJson(overview);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const listTasks: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_project_list_tasks",
      description: "List project coordinator tasks, including review state and dependencies.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          includeArchived: { type: "boolean" },
        },
        required: ["projectId"],
      },
      annotations: { title: "List project tasks", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentListTasksInput, args);
        const result = yield* projectAgent
          .listTasks(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const readDocument: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_project_read_document",
      description:
        "Read a shared project document by relative path. Additional documents are retrieved through this tool instead of being injected into context.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          logicalPath: { type: "string" },
        },
        required: ["projectId", "logicalPath"],
      },
      annotations: { title: "Read project document", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentReadDocumentInput, args);
        const result = yield* readProjectDocument(projectAgent, input, principal);
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const writeDocument: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_project_write_document",
      description:
        "Write a shared project document with an expected revision. Workers may write inbox entries only. Conflicting edits return a conflict instead of overwriting.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          logicalPath: { type: "string" },
          expectedRevision: { type: "number" },
          content: { type: "string" },
        },
        required: ["requestId", "projectId", "logicalPath", "content"],
      },
      annotations: { title: "Write project document", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentWriteDocumentInput, args);
        const result = yield* projectAgent
          .writeDocument(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const reportResult: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_project_report_result",
      description:
        "Report worker findings into the project inbox. This records evidence and moves the task to review. It does not mark the task done.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          taskId: { type: "string" },
          summary: { type: "string" },
        },
        required: ["requestId", "projectId", "taskId", "summary"],
      },
      annotations: { title: "Report project task result", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentReportResultInput, args);
        const result = yield* projectAgent
          .reportResult(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const contextPacket: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_project_context",
      description:
        "Load the bounded project context packet (goal, instructions, decisions, tasks) capped at 32,000 characters.",
      inputSchema: {
        type: "object",
        properties: { projectId: { type: "string" } },
        required: ["projectId"],
      },
      annotations: { title: "Read project context packet", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const packet = yield* projectAgent
          .buildContextPacket(
            (yield* decodeInput(ProjectAgentGetOverviewInput, args)).projectId,
            ThreadId.makeUnsafe(context.callerThreadId),
          )
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(packet);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const remember: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_project_remember",
      description:
        "Save a note to the hub's shared memory (memory/<date>-<slug>.md) and update the MEMORY.md index every hub thread reads. Near-identical notes are deduplicated onto the existing memory file.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          note: { type: "string" },
          title: { type: "string" },
        },
        required: ["projectId", "note"],
      },
      annotations: { title: "Remember hub note", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentRememberInput, {
          ...args,
          requestId: args.requestId ?? randomUUID(),
        });
        const result = yield* projectAgent
          .remember(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const forget: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_project_forget",
      description:
        "Remove a hub memory note file (memory/<date>-<slug>.md) and its index line in MEMORY.md.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          path: { type: "string" },
        },
        required: ["projectId", "path"],
      },
      annotations: { title: "Forget hub note", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentForgetInput, {
          ...args,
          requestId: args.requestId ?? randomUUID(),
        });
        const result = yield* projectAgent
          .forget(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const linkRepository: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_project_link_repository",
      description:
        "Coordinator only. Link an existing ordinary Synara project to THIS hub by linkedProjectId or workspacePath (Windows or POSIX spelling both match). To link into another hub or to unlink, use synara_hub_update / synara_hub_propose_update. Unlinking needs the owner.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          linkedProjectId: { type: "string" },
          workspacePath: { type: "string" },
        },
        required: ["projectId"],
      },
      annotations: { title: "Link repository to hub", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentLinkRepositoryInput, {
          ...args,
          requestId: args.requestId ?? randomUUID(),
        });
        if ((input.linkedProjectId === undefined) === (input.workspacePath === undefined)) {
          return yield* Effect.fail(
            new ToolInputError("Pass exactly one of linkedProjectId or workspacePath."),
          );
        }
        const result = yield* projectAgent
          .linkRepository(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const libraryList: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_project_library_list",
      description:
        "List files in the hub's Library (optionally under relativePath). Returns the library root path and entries.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          relativePath: { type: "string" },
        },
        required: ["projectId"],
      },
      annotations: { title: "List hub library", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentLibraryListInput, args);
        const result = yield* listProjectLibrary(projectAgent, input, principal);
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const libraryAdd: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_project_library_add",
      description:
        "Copy a file or folder from this thread's own workspace into the hub's Library and commit it. sourcePath must resolve inside your workspace; destinationPath defaults to the source name at the library root.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          sourcePath: { type: "string" },
          destinationPath: { type: "string" },
        },
        required: ["projectId", "sourcePath"],
      },
      annotations: { title: "Add file to hub library", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentLibraryAddInput, {
          ...args,
          requestId: args.requestId ?? randomUUID(),
        });
        const result = yield* projectAgent
          .libraryAdd(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const listThreads: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_project_list_threads",
      description:
        "Coordinator only. List every hub thread — in the hub and in linked repositories — with its live state, PR link, last update time, and task id.",
      inputSchema: {
        type: "object",
        properties: { projectId: { type: "string" } },
        required: ["projectId"],
      },
      annotations: { title: "List hub threads", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(ProjectAgentListThreadsInput, args);
        const result = yield* projectAgent
          .listGroupThreads(input, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubList: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_hub_list",
      description:
        'Coordinator only. List non-archived hubs: id, name, status, paused; current marks yours. Call it before creating a hub: if one has the same purpose, name or repository, edit it (synara_hub_update or synara_hub_propose_update) instead of creating another. Own config: synara_project_get_overview view "config". Mate hubs are left out.',
      inputSchema: { type: "object", properties: {} },
      annotations: { title: "List hubs", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (_args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const result = yield* projectAgent
          .listHubs(principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubProposeCreate: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_hub_propose_create",
      description:
        "Propose a NEW hub. Nothing is created until the owner accepts the card in Synara. Check synara_hub_list first: if one has the same purpose, name or repository, use synara_hub_propose_update; a similar hub fails this call unless allowDuplicate. spec: name, coordinatorTarget, goal, instructions, linkedProjectIds or linkedWorkspacePaths, workerDefaults, maxConcurrentWorkers, autoMemoryEnabled, icon, colors, pickupThreadId. Same requestId replays.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          spec: {
            type: "object",
            properties: {
              name: { type: "string" },
              goal: { type: "string" },
              instructions: { type: "string" },
              linkedProjectIds: { type: "array", items: { type: "string" } },
              linkedWorkspacePaths: {
                type: "array",
                items: { type: "string" },
                description:
                  "Folders of existing Synara projects to link as repositories (same as the Add repository picker). Accepts D:\\Projects\\app or D:/Projects/app.",
              },
              icon: { type: ["string", "null"] },
              coordinatorIcon: { type: ["string", "null"] },
              coordinatorColor: { type: ["string", "null"] },
              coordinatorTarget: { type: "object" },
              workerDefaults: { type: "object" },
              maxConcurrentWorkers: { type: "integer", minimum: 1, maximum: 8 },
              autoMemoryEnabled: { type: "boolean" },
              pickupThreadId: { type: "string" },
            },
            required: ["name", "coordinatorTarget"],
          },
          allowDuplicate: {
            type: "boolean",
            description:
              "Only when the owner explicitly wants a separate hub although one with the same name or repository exists.",
          },
        },
        required: ["requestId", "spec"],
      },
      annotations: { title: "Propose hub", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const prepared = yield* prepareCreateArgs(args, principal);
        const input = yield* decodeInput(HubProposeCreateInput, prepared.args);
        const result = yield* projectAgent
          .proposeHubChange(
            {
              kind: "create",
              requestId: input.requestId,
              spec: input.spec,
              ...(prepared.allowDuplicate ? { allowDuplicate: true } : {}),
              ...(context.remoteCaller !== undefined ? { remoteCaller: true } : {}),
            },
            principal,
          )
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        if (result.proposal === null) {
          return yield* Effect.fail(
            new ToolInputError("The hub proposal was not recorded; nothing was created."),
          );
        }
        return mcpToolResultJson({
          proposalId: result.proposal.proposalId,
          state: result.proposal.state,
          message: "Review the hub proposal card in Synara.",
        });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubProposeUpdate: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_hub_propose_update",
      description:
        'Edit an EXISTING hub (preferred over creating one): name, goal, instructions, models, workers, parallel limit, icon, colors, add repos (linkedProjectIds or linkedWorkspacePaths), remove repos (unlinkedProjectIds or unlinkedWorkspacePaths), lifecycle. Own-hub name, icon and colors apply now; the rest is a proposal the owner accepts. expectedRevision comes from synara_project_get_overview view "config"; stale fails. Deleting a hub is not supported.',
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          expectedRevision: { type: "number" },
          name: { type: "string" },
          goal: { type: "string" },
          instructions: { type: "string" },
          linkedProjectIds: { type: "array", items: { type: "string" } },
          linkedWorkspacePaths: {
            type: "array",
            items: { type: "string" },
            description:
              "Folders of existing Synara projects to ADD as linked repositories (same as Add repository). Accepts D:\\Projects\\app or D:/Projects/app.",
          },
          unlinkedProjectIds: {
            type: "array",
            items: { type: "string" },
            description:
              "Repositories to REMOVE from the hub. Always needs the owner (propose only).",
          },
          unlinkedWorkspacePaths: { type: "array", items: { type: "string" } },
          icon: { type: ["string", "null"] },
          coordinatorIcon: { type: ["string", "null"] },
          coordinatorColor: { type: ["string", "null"] },
          coordinatorTarget: { type: "object" },
          workerDefaults: { type: "object" },
          maxConcurrentWorkers: { type: "number" },
          autoMemoryEnabled: { type: "boolean" },
          lifecycle: { type: "string", enum: ["pause", "resume", "archive", "unarchive"] },
        },
        required: ["requestId", "projectId", "expectedRevision"],
      },
      annotations: { title: "Propose hub update", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const updateArgs = yield* prepareUpdateArgs(args, principal);
        const { requestId, projectId, ...patch } = yield* Effect.try({
          try: () =>
            Schema.decodeUnknownSync(HubProposeUpdateInput)(updateArgs, {
              onExcessProperty: "error",
            }),
          catch: (error) => new ToolInputError(`Invalid tool input: ${errorText(error)}`),
        });
        const result = yield* projectAgent
          .proposeHubChange(
            {
              kind: "update",
              requestId,
              projectId,
              patch,
              callerThreadId: ThreadId.makeUnsafe(context.callerThreadId),
              remoteCaller: context.remoteCaller !== undefined,
            },
            principal,
          )
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        const proposal = result.proposal;
        return mcpToolResultJson({
          appliedFields: result.appliedFields,
          pendingProposalId: proposal?.proposalId ?? null,
          pendingFields:
            proposal?.kind === "update"
              ? Object.keys(proposal.payload).filter((key) => key !== "expectedRevision")
              : [],
          ...(proposal ? { state: proposal.state } : {}),
          message:
            proposal === null
              ? "Applied."
              : "The pending fields wait for the owner. Review the hub proposal card in Synara.",
        });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubProposeMove: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_hub_propose_move",
      description:
        'Coordinator only. Propose moving a queued work item out of your hub (kind "work-item": workItemId, fromProjectId, toProjectId) or a thread into another hub (kind "thread": threadId, toProjectId). Nothing moves until the owner accepts the proposal card; running work cannot move. Replaying requestId returns the same proposal.',
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          kind: { type: "string", enum: ["work-item", "thread"] },
          workItemId: { type: "string" },
          fromProjectId: { type: "string" },
          threadId: { type: "string" },
          toProjectId: { type: "string" },
        },
        required: ["requestId", "kind", "toProjectId"],
      },
      annotations: { title: "Propose hub move", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const { requestId } = yield* decodeInput(
          Schema.Struct({ requestId: ProjectAgentRequestId }),
          args,
        );
        const move = yield* decodeInput(HubMoveRequest, args);
        const result = yield* projectAgent
          .proposeHubChange(
            {
              kind: "move",
              requestId,
              callerThreadId: ThreadId.makeUnsafe(context.callerThreadId),
              move,
            },
            principal,
          )
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        if (result.proposal === null) {
          return mcpToolResultError("The move was not turned into a proposal.");
        }
        return mcpToolResultJson({
          proposalId: result.proposal.proposalId,
          state: result.proposal.state,
          message: "Review the hub proposal card in Synara.",
        });
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubCreate: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_hub_create",
      description:
        "Coordinator only. Create a NEW hub now; the log names you. Same spec as synara_hub_propose_create. A hub with the same name or repository fails, naming it: edit it with synara_hub_update, unless allowDuplicate. goal and instructions save as agent-set context. Linked repos, worker runtime and pickup stay within your hub scope; else propose. 3 hubs a day.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          spec: {
            type: "object",
            properties: {
              name: { type: "string" },
              goal: { type: "string" },
              instructions: { type: "string" },
              linkedProjectIds: { type: "array", items: { type: "string" } },
              linkedWorkspacePaths: {
                type: "array",
                items: { type: "string" },
                description:
                  "Folders of existing Synara projects to link as repositories (same as the Add repository picker). Accepts D:\\Projects\\app or D:/Projects/app.",
              },
              icon: { type: ["string", "null"] },
              coordinatorIcon: { type: ["string", "null"] },
              coordinatorColor: { type: ["string", "null"] },
              coordinatorTarget: { type: "object" },
              workerDefaults: { type: "object" },
              maxConcurrentWorkers: { type: "integer", minimum: 1, maximum: 8 },
              autoMemoryEnabled: { type: "boolean" },
              pickupThreadId: { type: "string" },
            },
            required: ["name", "coordinatorTarget"],
          },
          allowDuplicate: {
            type: "boolean",
            description:
              "Only when the owner explicitly wants a separate hub although one with the same name or repository exists.",
          },
        },
        required: ["requestId", "spec"],
      },
      annotations: { title: "Create hub", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const prepared = yield* prepareCreateArgs(args, principal);
        const input = yield* decodeInput(HubCreateInput, prepared.args);
        const result = yield* projectAgent
          .applyHubChange(
            {
              kind: "create",
              requestId: input.requestId,
              spec: input.spec,
              ...(prepared.allowDuplicate ? { allowDuplicate: true } : {}),
            },
            principal,
          )
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubUpdate: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_hub_update",
      description:
        "Coordinator only. Edit an EXISTING hub now (preferred over creating one); the log names you. Fields as synara_hub_propose_update. goal and instructions save as agent-set context. Added repos and worker runtime stay within your hub scope; otherwise propose. Removing repos is refused here: propose it. Stale expectedRevision fails. Deleting a hub is not supported. Mate hubs are refused.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          projectId: { type: "string" },
          expectedRevision: { type: "number" },
          name: { type: "string" },
          goal: { type: "string" },
          instructions: { type: "string" },
          linkedProjectIds: { type: "array", items: { type: "string" } },
          linkedWorkspacePaths: {
            type: "array",
            items: { type: "string" },
            description:
              "Folders of existing Synara projects to ADD as linked repositories (same as Add repository). Accepts D:\\Projects\\app or D:/Projects/app.",
          },
          unlinkedProjectIds: {
            type: "array",
            items: { type: "string" },
            description:
              "Repositories to REMOVE from the hub. Always needs the owner (propose only).",
          },
          unlinkedWorkspacePaths: { type: "array", items: { type: "string" } },
          icon: { type: ["string", "null"] },
          coordinatorIcon: { type: ["string", "null"] },
          coordinatorColor: { type: ["string", "null"] },
          coordinatorTarget: { type: "object" },
          workerDefaults: { type: "object" },
          maxConcurrentWorkers: { type: "number" },
          autoMemoryEnabled: { type: "boolean" },
          lifecycle: { type: "string", enum: ["pause", "resume", "archive", "unarchive"] },
        },
        required: ["requestId", "projectId", "expectedRevision"],
      },
      annotations: { title: "Update hub", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const updateArgs = yield* prepareUpdateArgs(args, principal);
        const { requestId, projectId, ...patch } = yield* Effect.try({
          try: () =>
            Schema.decodeUnknownSync(HubProposeUpdateInput)(updateArgs, {
              onExcessProperty: "error",
            }),
          catch: (error) => new ToolInputError(`Invalid tool input: ${errorText(error)}`),
        });
        const result = yield* projectAgent
          .applyHubChange({ kind: "update", requestId, projectId, patch }, principal)
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubSendMessage: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_hub_send_message",
      description:
        'Send a message to a hub\'s coordinator. It arrives as untrusted data labeled with you as sender, never as the owner. mode "queue" (default) waits for the live turn; "steer" interrupts and works only on your own hub. Workers reach only their own hub. Rate-limited; an idempotencyKey makes retries safe.',
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          text: { type: "string" },
          mode: { type: "string", enum: ["queue", "steer"] },
          idempotencyKey: { type: "string" },
        },
        required: ["projectId", "text"],
      },
      annotations: { title: "Message hub coordinator", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(HubSendMessageInput, args);
        const result = yield* projectAgent
          .sendToCoordinator({
            projectId: input.projectId,
            text: input.text,
            principal,
            mode: input.mode ?? "queue",
            ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
            sender: senderOf(context),
          })
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  const hubReadCoordinator: ToolEntry = {
    requiredCapability: "thread:read",
    definition: {
      name: "synara_hub_read_coordinator",
      description:
        "Read a hub coordinator's state (active, idle, paused, archived) and title. For your own hub also its last messages (limit, default 5, max 20) and queued or running work. Another hub returns state and title only.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          limit: { type: "integer", minimum: 0, maximum: 20 },
        },
        required: ["projectId"],
      },
      annotations: { title: "Read hub coordinator", ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(HubReadCoordinatorInput, args);
        const result = yield* projectAgent
          .readCoordinator({
            projectId: input.projectId,
            principal,
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            sender: senderOf(context),
          })
          .pipe(Effect.mapError((error) => new ToolInputError(error.message)));
        return mcpToolResultJson(result);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  };

  return [
    getOverview,
    listTasks,
    readDocument,
    writeDocument,
    reportResult,
    contextPacket,
    remember,
    forget,
    linkRepository,
    libraryList,
    libraryAdd,
    listThreads,
    hubList,
    hubProposeCreate,
    hubProposeUpdate,
    hubProposeMove,
    hubCreate,
    hubUpdate,
    hubSendMessage,
    hubReadCoordinator,
  ];
}
