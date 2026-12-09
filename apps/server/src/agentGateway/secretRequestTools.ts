import {
  SECRET_REQUEST_LABEL_MAX_LENGTH,
  SECRET_REQUEST_REASON_MAX_LENGTH,
  type SecretRequest,
  type SecretRequestId,
  ThreadId,
} from "@synara/contracts";
import { Effect, Stream } from "effect";

import {
  SECRET_REQUEST_TTL_MS,
  type SecretRequestServiceShape,
} from "../secrets/SecretRequestService.ts";
import { mcpToolResultError, mcpToolResultJson } from "./protocol.ts";
import { ToolInputError, errorText, readStringArg } from "./toolInput.ts";
import {
  GatewayToolError,
  gatewayToolErrorResult,
  WRITE_TOOL_ANNOTATIONS,
  type ToolEntry,
} from "./toolRuntime.ts";

// #144: an agent asks the owner for a secret. The value never enters this
// module: the owner fulfils over an owner-only RPC, the service writes a 0600
// file, and the tool returns only the status and that file's path.

/** Safety ceiling past the service's own TTL expiry; the service normally settles first. */
const SECRET_REQUEST_WAIT_GRACE_MS = 5_000;

interface SecretRequestToolDependencies {
  readonly secretRequests: SecretRequestServiceShape;
  /** Where the service writes a fulfilled request's value. */
  readonly filePathOf: (id: SecretRequestId) => string;
  /** Whether an owner client that could fulfil the request is connected. */
  readonly hasOwnerConnection: () => boolean;
}

/** Agent text is untrusted and only ever displayed; it is bounded, never interpreted. */
function readBoundedText(args: Record<string, unknown>, name: string, max: number): string {
  const text = readStringArg(args, name, { required: true })!;
  if (text.length > max) {
    throw new ToolInputError(`Argument "${name}" must be at most ${max} characters.`);
  }
  return text;
}

export function makeAgentGatewaySecretRequestTools(
  dependencies: SecretRequestToolDependencies,
): ReadonlyArray<ToolEntry> {
  const { secretRequests, filePathOf, hasOwnerConnection } = dependencies;

  const waitForOutcome = (input: {
    readonly threadId: ThreadId;
    readonly label: string;
    readonly reason: string;
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        // Subscribe before creating so no status change can be missed.
        const pull = yield* Stream.toPull(secretRequests.changes);
        const request = yield* secretRequests.create(input);
        const settled: Effect.Effect<SecretRequest> = pull.pipe(
          Effect.flatMap((batch) => {
            const match = batch.find(
              (change) => change.id === request.id && change.status !== "pending",
            );
            return match ? Effect.succeed(match) : settled;
          }),
          // The stream only ends when the service shuts down.
          Effect.catchCause(() =>
            Effect.succeed<SecretRequest>({ ...request, status: "cancelled" }),
          ),
        );
        return yield* settled.pipe(
          Effect.timeoutOrElse({
            duration: SECRET_REQUEST_TTL_MS + SECRET_REQUEST_WAIT_GRACE_MS,
            onTimeout: () =>
              secretRequests
                .cancel(request.id)
                .pipe(Effect.ignore, Effect.as<SecretRequest>({ ...request, status: "expired" })),
          }),
          // A caller that stops waiting must not leave a request the owner could still fulfil.
          Effect.onInterrupt(() => secretRequests.cancel(request.id).pipe(Effect.ignore)),
        );
      }),
    );

  const requestSecret: ToolEntry = {
    requiredCapability: "thread:write",
    requiresActiveTurn: true,
    definition: {
      name: "synara_request_secret",
      description:
        'Ask the user for a secret (API key, token, password) without it ever entering the conversation. The user sees label and reason in a secure prompt; this call waits until they respond or the request expires (10 minutes). Returns {status:"fulfilled", path} where path is a temporary owner-only file holding the value, or {status:"cancelled"|"expired"}. Read the file only where the secret is needed; never print, log, echo, or copy its contents. The file is deleted at the end of the turn.',
      inputSchema: {
        type: "object",
        properties: {
          label: {
            type: "string",
            minLength: 1,
            maxLength: SECRET_REQUEST_LABEL_MAX_LENGTH,
            description: 'Short name of the secret, for example "OpenAI API key".',
          },
          reason: {
            type: "string",
            minLength: 1,
            maxLength: SECRET_REQUEST_REASON_MAX_LENGTH,
            description: "Why the secret is needed and how it will be used.",
          },
        },
        required: ["label", "reason"],
        additionalProperties: false,
      },
      annotations: { title: "Request a secret", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const { label, reason } = yield* Effect.try({
          try: () => ({
            label: readBoundedText(args, "label", SECRET_REQUEST_LABEL_MAX_LENGTH),
            reason: readBoundedText(args, "reason", SECRET_REQUEST_REASON_MAX_LENGTH),
          }),
          catch: (error) => error,
        });
        if (!hasOwnerConnection()) {
          return yield* Effect.fail(
            new GatewayToolError(
              "secret_request_no_owner",
              "No Synara owner window is connected to answer a secret request. Ask the user to open Synara on this machine, then try again.",
            ),
          );
        }
        const outcome = yield* waitForOutcome({
          threadId: ThreadId.makeUnsafe(context.callerThreadId),
          label,
          reason,
        });
        return mcpToolResultJson(
          outcome.status === "fulfilled"
            ? { status: "fulfilled", path: filePathOf(outcome.id) }
            : { status: outcome.status },
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            error instanceof GatewayToolError
              ? gatewayToolErrorResult(error)
              : mcpToolResultError(errorText(error)),
          ),
        ),
      ),
  };

  return [requestSecret];
}
