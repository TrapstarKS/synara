import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  SYNARA_GATEWAY_MAX_REQUEST_ID_LENGTH,
  type OrchestrationThreadShell,
  type ProviderKind,
  type SynaraCreateThreadsInput,
  type SynaraCreateThreadsResult,
} from "@synara/contracts";
import { Effect } from "effect";

import type {
  GatewayCreationContext,
  OrchestraDelegationIsolation,
} from "./creationCoordinator.ts";
import { assertNotOrchestraWorker } from "./creationCoordinator.ts";
import { orchestraModeActive, providerHasSynaraGatewayControl } from "./harnessPolicy.ts";
import type { PinnedWaitScope } from "./awaitRepository.ts";
import { type McpToolCallResult, mcpToolResultJson } from "./protocol.ts";
import { readStringArg, ToolInputError } from "./toolInput.ts";
import {
  GatewayToolError,
  gatewayToolErrorResult,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime.ts";

export const SYNARA_DELEGATE_TOOL_NAME = "synara_delegate";

const ORCHESTRA_DELEGATE_DESCRIPTION =
  "Delegate one task to this thread's Orchestra worker. The worker gets only `task`, no conversation history. Include goal, done criteria, paths, constraints and validation. No secrets. Results return to you; do not poll.";

const ORCHESTRA_DELEGATE_RUNNING_INSTRUCTION =
  "The worker is running. Its result returns to you in this thread when it finishes; do not poll. Finish this response when independent work is done.";

/**
 * Orchestra mode is live for this caller: the thread chose a worker, its
 * provider has the thread-scoped Synara gateway it is calling through, and it
 * is not itself a worker.
 */
export function orchestraDelegateAvailable(
  thread: Pick<OrchestrationThreadShell, "orchestraWorker" | "orchestraRole">,
  provider: ProviderKind,
): boolean {
  return (
    thread.orchestraRole !== "worker" &&
    orchestraModeActive(
      thread,
      providerHasSynaraGatewayControl({ provider, scopedGatewayConnectionAvailable: true }),
    )
  );
}

function readIsolation(args: Record<string, unknown>): OrchestraDelegationIsolation {
  const value = args.isolation;
  if (value === undefined || value === null) return "shared";
  if (value === "shared" || value === "worktree") return value;
  throw new ToolInputError('Argument "isolation" must be "shared" or "worktree".');
}

function readTask(args: Record<string, unknown>): string {
  const task = readStringArg(args, "task", { required: true })!;
  if (task.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
    throw new ToolInputError(
      `Argument "task" must be at most ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS} characters.`,
    );
  }
  return task;
}

/** Reduce the creation result to the one worker the orchestrator delegated to. */
function toDelegateResult(result: McpToolCallResult): McpToolCallResult {
  if (result.isError === true) return result;
  const first = result.content[0];
  if (first?.type !== "text") return result;
  let created: SynaraCreateThreadsResult;
  try {
    created = JSON.parse(first.text) as SynaraCreateThreadsResult;
  } catch {
    return result;
  }
  const worker = created.threads?.[0];
  if (!worker) return result;
  return mcpToolResultJson({
    requestId: created.requestId,
    threadId: worker.threadId,
    link: worker.link ?? `thread://${worker.threadId}`,
    state: "running",
    title: worker.title,
    provider: worker.provider,
    model: worker.model,
    isolation: worker.environment === "worktree" ? "worktree" : "shared",
    ...(worker.worktreePath ? { worktreePath: worker.worktreePath } : {}),
    ...(worker.branch ? { branch: worker.branch } : {}),
    ...(created.waitId ? { waitId: created.waitId } : {}),
    instruction: ORCHESTRA_DELEGATE_RUNNING_INSTRUCTION,
  });
}

export function makeOrchestraDelegateTool(input: {
  readonly requireThreadShell: (
    threadId: string,
  ) => Effect.Effect<
    Pick<OrchestrationThreadShell, "orchestraWorker" | "orchestraRole" | "modelSelection">,
    unknown
  >;
  readonly createThreads: (
    input: SynaraCreateThreadsInput,
    context: GatewayCreationContext,
  ) => Effect.Effect<McpToolCallResult>;
  readonly prepareWait: (context: ToolContext) => Effect.Effect<PinnedWaitScope, unknown>;
}): ToolEntry {
  return {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    listedFor: (thread, provider) => orchestraDelegateAvailable(thread, provider),
    definition: {
      name: SYNARA_DELEGATE_TOOL_NAME,
      description: ORCHESTRA_DELEGATE_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          requestId: {
            type: "string",
            maxLength: SYNARA_GATEWAY_MAX_REQUEST_ID_LENGTH,
            description:
              "Stable id for this delegation. Retrying with the same requestId returns the same worker.",
          },
          task: {
            type: "string",
            maxLength: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
            description: "The complete brief. The worker sees nothing else.",
          },
          title: { type: "string", description: "Short title for the worker thread." },
          isolation: {
            type: "string",
            enum: ["shared", "worktree"],
            description:
              "shared (default) runs in this thread's workspace; worktree gives the worker its own Git worktree.",
          },
        },
        required: ["requestId", "task"],
        additionalProperties: false,
      },
      annotations: {
        title: "Delegate to the Orchestra worker",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const requestId = readStringArg(args, "requestId", { required: true })!;
        const task = readTask(args);
        const title = readStringArg(args, "title");
        const isolation = readIsolation(args);
        if (context.remoteCaller) {
          return yield* Effect.fail(
            new GatewayToolError(
              "capability_denied",
              "Orchestra delegation runs only on the orchestrator's own computer.",
            ),
          );
        }
        const caller = yield* input
          .requireThreadShell(context.callerThreadId)
          .pipe(
            Effect.mapError(
              () =>
                new GatewayToolError(
                  "caller_turn_inactive",
                  "The orchestrator thread could no longer be verified.",
                ),
            ),
          );
        yield* assertNotOrchestraWorker(caller);
        if (
          !orchestraDelegateAvailable(caller, context.callerProvider) ||
          !caller.orchestraWorker
        ) {
          return yield* Effect.fail(
            new GatewayToolError(
              "capability_denied",
              "Orchestra mode is off for this thread. Do the task yourself or tell the user to choose a worker.",
            ),
          );
        }
        if (context.callerTurnId === null) {
          return yield* Effect.fail(
            new GatewayToolError(
              "caller_turn_inactive",
              "Orchestra delegation requires an active orchestrator turn.",
            ),
          );
        }
        const result = yield* input.createThreads(
          {
            requestId,
            awaitResult: true,
            threads: [
              {
                prompt: task,
                ...(title !== undefined ? { title } : {}),
                // Placeholder only: the coordinator resolves the worker target
                // from the orchestrator thread and never trusts this value.
                target: caller.orchestraWorker,
                awaitResult: true,
              },
            ],
          },
          {
            kind: "orchestra-delegation",
            callerThreadId: context.callerThreadId,
            callerTurnId: context.callerTurnId,
            isolation,
            assertAuthority: context.assertCallerTurnActive,
            prepareWait: () => input.prepareWait(context),
          },
        );
        return toDelegateResult(result);
      }).pipe(Effect.catch((error) => Effect.succeed(gatewayToolErrorResult(error)))),
  };
}
