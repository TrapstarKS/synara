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
        "Coordinator only. Link an existing ordinary Synara project to this hub, by linkedProjectId or by its workspacePath. New hub threads can then be started in that repository. Unlinking stays a user action.",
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
        'Coordinator only. List every non-archived hub with its id, name, status and paused flag; current marks your own hub. Other hubs\' config is never included: read your own with synara_project_get_overview view "config". Mate hubs are left out.',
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
        "Propose a new hub. Nothing is created until the owner accepts the proposal card in Synara. spec: name, coordinatorTarget (model selection), optional goal, instructions, linkedProjectIds, workerDefaults, maxConcurrentWorkers (1-8), autoMemoryEnabled, pickupThreadId. Retrying with the same requestId returns the same proposal. Workers cannot propose hubs.",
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
              coordinatorTarget: { type: "object" },
              workerDefaults: { type: "object" },
              maxConcurrentWorkers: { type: "integer", minimum: 1, maximum: 8 },
              autoMemoryEnabled: { type: "boolean" },
              pickupThreadId: { type: "string" },
            },
            required: ["name", "coordinatorTarget"],
          },
        },
        required: ["requestId", "spec"],
      },
      annotations: { title: "Propose hub", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(HubProposeCreateInput, args);
        const result = yield* projectAgent
          .proposeHubChange(
            {
              kind: "create",
              requestId: input.requestId,
              spec: input.spec,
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
        "Change a hub's settings or lifecycle (pause, resume, archive, unarchive). Only name on your own hub applies now; every other field becomes a proposal the owner accepts in Synara. A stale expectedRevision fails without saving: reload the config and retry. Deleting a hub is not supported.",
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
        const { requestId, projectId, ...patch } = yield* Effect.try({
          try: () =>
            Schema.decodeUnknownSync(HubProposeUpdateInput)(args, { onExcessProperty: "error" }),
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
        "Coordinator only. Create a hub now, no proposal; the log names you. Same spec as synara_hub_propose_create. goal and instructions are saved as agent-set context, not the owner's. Worker runtime and environment, links and pickupThreadId stay within your own hub. Limited to 3 hubs per day. Retrying with the same requestId returns the same hub.",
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
              coordinatorTarget: { type: "object" },
              workerDefaults: { type: "object" },
              maxConcurrentWorkers: { type: "integer", minimum: 1, maximum: 8 },
              autoMemoryEnabled: { type: "boolean" },
              pickupThreadId: { type: "string" },
            },
            required: ["name", "coordinatorTarget"],
          },
        },
        required: ["requestId", "spec"],
      },
      annotations: { title: "Create hub", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const principal = yield* resolvePrincipal(context.callerThreadId);
        const input = yield* decodeInput(HubCreateInput, args);
        const result = yield* projectAgent
          .applyHubChange(
            { kind: "create", requestId: input.requestId, spec: input.spec },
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
        "Coordinator only. Change a hub's settings or lifecycle now, no proposal; the log names you. Same fields as synara_hub_propose_update. goal and instructions are saved as agent-set context; worker runtime, environment and links stay within your own hub. A stale expectedRevision fails: reload and retry. Deleting a hub is not supported. Mate hubs are refused.",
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
        const { requestId, projectId, ...patch } = yield* Effect.try({
          try: () =>
            Schema.decodeUnknownSync(HubProposeUpdateInput)(args, { onExcessProperty: "error" }),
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
