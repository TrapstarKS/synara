// FILE: wsExternalMcpBotRpc.ts
// Purpose: The owner RPCs for external MCP bot bindings and the caller identity (BOT-96).
// Layer: server RPC handlers
//
// Kept apart from wsRpc.ts, like wsAccountRpc.ts, so the owner boundary is enumerable:
// every handler built here runs behind the same guard as the integration RPCs, and the
// tests iterate this module's keys.
//
// The guard runs before the handler effect is built, so a refused session reaches no
// repository or secret store. Set and rotate carry a caller secret in the request, so no
// failure keeps its `cause` on the wire: only the service's message and code survive.

import { WS_METHODS, WsRpcError } from "@synara/contracts";
import type {
  ExternalMcpDisableCallerIdentityInput,
  ExternalMcpListBotBindingsInput,
  ExternalMcpRemoveBotBindingInput,
  ExternalMcpRotateCallerSecretInput,
  ExternalMcpSetCallerIdentityInput,
  ExternalMcpUpsertBotBindingInput,
} from "@synara/contracts";
import { Effect } from "effect";

import { ExternalMcpError } from "./externalMcp/Services/ExternalMcpService";
import type { ExternalMcpServiceShape } from "./externalMcp/Services/ExternalMcpService";

export interface ExternalMcpBotRpcHandlerDeps {
  readonly externalMcp: Pick<
    ExternalMcpServiceShape,
    | "listBotBindings"
    | "upsertBotBinding"
    | "removeBotBinding"
    | "setCallerIdentity"
    | "rotateCallerSecret"
    | "disableCallerIdentity"
  >;
  /** The external MCP owner guard from wsRpc.ts (owner role on a loopback-only instance). */
  readonly requireOwner: Effect.Effect<void, WsRpcError>;
}

export function toExternalMcpBotWsRpcError(cause: unknown, fallbackMessage: string): WsRpcError {
  if (cause instanceof ExternalMcpError) {
    return new WsRpcError({ message: cause.message || fallbackMessage, code: cause.code });
  }
  if (cause instanceof WsRpcError) {
    return new WsRpcError({ message: cause.message, code: cause.code });
  }
  return new WsRpcError({ message: fallbackMessage });
}

export function makeExternalMcpBotRpcHandlers({
  externalMcp,
  requireOwner,
}: ExternalMcpBotRpcHandlerDeps) {
  const ownerRpc = <A, E>(make: () => Effect.Effect<A, E>, fallbackMessage: string) =>
    requireOwner.pipe(
      Effect.flatMap(make),
      Effect.mapError((cause) => toExternalMcpBotWsRpcError(cause, fallbackMessage)),
    );

  return {
    [WS_METHODS.serverListExternalMcpBotBindings]: (input: ExternalMcpListBotBindingsInput) =>
      ownerRpc(
        () => externalMcp.listBotBindings(input.integrationId),
        "Failed to list bot bindings",
      ),
    [WS_METHODS.serverUpsertExternalMcpBotBinding]: (input: ExternalMcpUpsertBotBindingInput) =>
      ownerRpc(() => externalMcp.upsertBotBinding(input), "Failed to save the bot binding"),
    [WS_METHODS.serverRemoveExternalMcpBotBinding]: (input: ExternalMcpRemoveBotBindingInput) =>
      ownerRpc(
        () =>
          externalMcp
            .removeBotBinding(input.bindingId)
            .pipe(Effect.map((removed) => ({ removed }))),
        "Failed to remove the bot binding",
      ),
    [WS_METHODS.serverSetExternalMcpCallerIdentity]: ({
      integrationId,
      ...identity
    }: ExternalMcpSetCallerIdentityInput) =>
      ownerRpc(
        () => externalMcp.setCallerIdentity(integrationId, identity),
        "Failed to set the caller identity",
      ),
    [WS_METHODS.serverRotateExternalMcpCallerSecret]: (input: ExternalMcpRotateCallerSecretInput) =>
      ownerRpc(
        () => externalMcp.rotateCallerSecret(input.integrationId, input.secret),
        "Failed to rotate the caller secret",
      ),
    [WS_METHODS.serverDisableExternalMcpCallerIdentity]: (
      input: ExternalMcpDisableCallerIdentityInput,
    ) =>
      ownerRpc(
        () =>
          externalMcp
            .disableCallerIdentity(input.integrationId)
            .pipe(Effect.as({ disabled: true })),
        "Failed to disable the caller identity",
      ),
  };
}
