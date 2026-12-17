import {
  SECRET_REQUEST_LABEL_MAX_LENGTH,
  SECRET_REQUEST_REASON_MAX_LENGTH,
  type SecretRequest,
  ThreadId,
} from "@synara/contracts";
import { Effect, Stream } from "effect";

import {
  SECRET_REQUEST_TTL_MS,
  type SecretRequestServiceShape,
} from "../secrets/SecretRequestService.ts";
import {
  SecretChecks,
  readCheckTarget,
  secretDeliveryGuidance,
  secretDeliveryProperties,
} from "./secretChecks.ts";
import { mcpToolResultError, mcpToolResultJson } from "./protocol.ts";
import { ToolInputError, readVerbatimStringArg } from "./toolInput.ts";
import {
  GatewayToolError,
  gatewayToolErrorResult,
  WRITE_TOOL_ANNOTATIONS,
  type ToolEntry,
} from "./toolRuntime.ts";

/** Safety ceiling past the service's own TTL expiry; the service normally settles first. */
const SECRET_REQUEST_WAIT_GRACE_MS = 5_000;

interface SecretRequestToolDependencies {
  readonly secretRequests: SecretRequestServiceShape;
  readonly checks?: SecretChecks;
  /** Whether an owner window or an attested human peer is connected. */
  readonly hasOwnerConnection: () => boolean;
}

/** Agent text is untrusted and only ever displayed; it is bounded, never interpreted. */
function readBoundedText(args: Record<string, unknown>, name: string, max: number): string {
  const text = readVerbatimStringArg(args, name);
  if (!text || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) {
    throw new ToolInputError("Provide a label and reason in plain text.");
  }
  if (text.length > max) {
    throw new ToolInputError(`Argument "${name}" must be at most ${max} characters.`);
  }
  return text.trim();
}

export function makeAgentGatewaySecretRequestTools(
  dependencies: SecretRequestToolDependencies,
): ReadonlyArray<ToolEntry> {
  const { secretRequests, checks = new SecretChecks(), hasOwnerConnection } = dependencies;

  const waitForOutcome = (input: Parameters<SecretRequestServiceShape["create"]>[0]) =>
    Effect.scoped(
      Effect.gen(function* () {
        // Subscribe before creating so no status change can be missed.
        const changes = yield* secretRequests.subscribeChanges;
        const pull = yield* Stream.toPull(changes);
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
        "Ask for an API key, token or password in a private card. The request expires in ten minutes. " +
        secretDeliveryGuidance,
      inputSchema: {
        type: "object",
        properties: {
          ...secretDeliveryProperties,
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
        additionalProperties: false,
      },
      annotations: { title: "Request a secret", ...WRITE_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        if (Object.hasOwn(args, "secretRef")) return yield* checks.run(args, context);
        const { label, reason, target } = yield* Effect.try({
          try: () => {
            if (
              Object.keys(args).some(
                (key) => !["label", "reason", "delivery", "target"].includes(key),
              )
            ) {
              throw new ToolInputError("Unexpected secret request argument.");
            }
            return {
              target: readCheckTarget(args),
              label: readBoundedText(args, "label", SECRET_REQUEST_LABEL_MAX_LENGTH),
              reason: readBoundedText(args, "reason", SECRET_REQUEST_REASON_MAX_LENGTH),
            };
          },
          catch: (error) => error,
        });
        if (!hasOwnerConnection()) {
          return yield* Effect.fail(
            new GatewayToolError(
              "secret_request_no_owner",
              "No Synara owner window is connected to answer a secret request. Ask the user to open Synara here or on a paired computer, then try again.",
            ),
          );
        }
        if (!context.callerTurnId)
          return yield* Effect.fail(new ToolInputError("An active turn is required."));
        yield* context.assertCallerTurnActive();
        let secretRef: string | undefined;
        const outcome = yield* waitForOutcome({
          threadId: ThreadId.makeUnsafe(context.callerThreadId),
          turnId: context.callerTurnId,
          label,
          reason,
          ...(target
            ? {
                target,
                onAuthorize: (value: string) => {
                  secretRef = checks.authorize(context, target, value);
                },
              }
            : {}),
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (secretRef) checks.discard(secretRef);
            }),
          ),
        );
        if (outcome.status !== "fulfilled") return mcpToolResultJson({ status: outcome.status });
        if (target)
          return mcpToolResultJson(
            secretRef ? { status: "saved", secretRef } : { status: "cancelled" },
          );
        const path = secretRequests.filePathOf(outcome.id);
        return mcpToolResultJson(path ? { status: "fulfilled", path } : { status: "cancelled" });
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            error instanceof GatewayToolError
              ? gatewayToolErrorResult(error)
              : mcpToolResultError(
                  error instanceof ToolInputError ? error.message : "Unable to request a secret.",
                ),
          ),
        ),
      ),
  };

  return [requestSecret];
}
