/**
 * McpConnectorsLive - Connectors backed by the server secret store.
 *
 * The whole connector document (names, URLs, OAuth tokens) is one secret-store
 * entry: a 0600 file in this app's data home. Connected connectors are handed
 * to AgentGatewayCredentials so new provider sessions receive their proxies.
 *
 * @module mcpConnectors/Layers/McpConnectors
 */
import type { HostedBotsConnectorReadInput, HostedBotsReadResult } from "@synara/contracts";
import { MCP_CONNECTORS_BETA_FEATURE } from "@synara/shared/betaFeatures";
import { normalizeHostedWorkspaceOrigin } from "@synara/shared/hostedWorkspace";
import { Effect, Layer, Option } from "effect";

import { version } from "../../../package.json" with { type: "json" };
import { AgentGatewayCredentials } from "../../agentGateway/Services/AgentGatewayCredentials.ts";
import { ServerSecretStore } from "../../auth/Services/ServerSecretStore.ts";
import { isServerBetaFeatureEnabled } from "../../betaFeatureGate.ts";
import { createLogger } from "../../logger.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { HostedBotsCache } from "../hostedBotsCache.ts";
import { McpElicitationBridge, McpElicitationStream } from "../elicitation.ts";
import { jsonRpcErrorResult } from "../proxy.ts";
import { McpConnectorFailure, McpConnectorRuntime } from "../runtime.ts";
import {
  McpConnectorError,
  McpConnectors,
  type McpConnectorsShape,
} from "../Services/McpConnectors.ts";

export const MCP_CONNECTORS_SECRET_NAME = "mcp-connectors";
const log = createLogger("mcp-connectors");
export const MCP_CONNECTOR_OAUTH_CALLBACK_PATH = "/oauth/mcp/callback";

/** The redirect URL on the port this server listens on (the gateway's origin). */
export function mcpConnectorRedirectUrl(mcpEndpointUrl: string): string {
  return `${new URL(mcpEndpointUrl).origin}${MCP_CONNECTOR_OAUTH_CALLBACK_PATH}`;
}

const toConnectorError = (fallback: string) => (cause: unknown) =>
  new McpConnectorError({
    message: cause instanceof McpConnectorFailure ? cause.message : fallback,
    ...(cause instanceof McpConnectorFailure && cause.code ? { code: cause.code } : {}),
    cause,
  });

/** Cache key arguments for one hosted Bots view (scope, page cursor, ids). */
const hostedBotsCacheArgs = (input: HostedBotsConnectorReadInput) => {
  switch (input.view) {
    case "conversation":
      return { conversationId: input.conversationId, before: input.before ?? null };
    case "wikiPage":
      return { pageId: input.pageId };
    default:
      return null;
  }
};
export const makeMcpConnectors = (options: { readonly enabled?: boolean } = {}) =>
  Effect.gen(function* () {
    const enabled = options.enabled ?? isServerBetaFeatureEnabled(MCP_CONNECTORS_BETA_FEATURE);
    const secretStore = yield* ServerSecretStore;
    const credentials = yield* AgentGatewayCredentials;
    const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));

    const elicitations = new McpElicitationBridge();
    const runtime = new McpConnectorRuntime({
      ownerActive: (token) => credentials.verifySession(token) !== null,
      load: () =>
        Effect.runPromise(
          secretStore
            .get(MCP_CONNECTORS_SECRET_NAME)
            .pipe(Effect.map((bytes) => (bytes ? new TextDecoder().decode(bytes) : null))),
        ),
      save: (document) =>
        Effect.runPromise(
          secretStore.set(MCP_CONNECTORS_SECRET_NAME, new TextEncoder().encode(document)),
        ),
      redirectUrl: () => mcpConnectorRedirectUrl(credentials.mcpEndpointUrl),
      publish: (registrations) => credentials.setConnectorServers?.(registrations),
      clientVersion: version,
      logWarning: (message, fields) => log.warn(message, fields),
      ...(settings
        ? {
            hostedWorkspaceOrigin: () =>
              Effect.runPromise(settings.getSettings).then(({ hostedWorkspaceUrl }) =>
                hostedWorkspaceUrl ? normalizeHostedWorkspaceOrigin(hostedWorkspaceUrl) : null,
              ),
          }
        : {}),
    });
    // Restore only this app's connector document; each flavor has its own home.
    if (enabled) {
      yield* Effect.promise(() => runtime.init());
      yield* Effect.addFinalizer(() => Effect.promise(() => runtime.dispose()));
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.tryPromise(async () => {
            await runtime.refreshLocalStatus();
            await runtime.sweepStdio((token) => credentials.verifySession(token) !== null);
          }).pipe(
            Effect.catch(() =>
              Effect.sync(() =>
                log.warn("Could not refresh local connectors or complete process cleanup."),
              ),
            ),
            Effect.andThen(Effect.sleep("10 seconds")),
          ),
        ),
      );
    }

    // Several tabs and paired clients share hosted reads; the principal is in the key.
    const hostedBotsCache = new HostedBotsCache();
    const loadHostedBots = async (
      input: HostedBotsConnectorReadInput,
    ): Promise<HostedBotsReadResult> => {
      switch (input.view) {
        case "overview":
          return {
            view: "overview",
            data: await runtime.readHostedBotsOverview(input.connectorId),
          };
        case "conversation":
          return {
            view: "conversation",
            data: await runtime.readHostedConversation({
              connectorId: input.connectorId,
              conversationId: input.conversationId,
              before: input.before,
            }),
          };
        case "wikiList":
          return { view: "wikiList", data: await runtime.listHostedWikiPages(input.connectorId) };
        case "wikiPage":
          return {
            view: "wikiPage",
            data: await runtime.readHostedWikiPage({
              connectorId: input.connectorId,
              pageId: input.pageId,
            }),
          };
      }
    };
    /** Drops cached hosted reads for any connector a change touched. */
    const invalidateHostedBots = (...connectorIds: ReadonlyArray<string | undefined>) => {
      for (const connectorId of connectorIds) {
        if (connectorId) hostedBotsCache.invalidate(connectorId);
      }
    };

    const unavailable = Effect.fail(
      new McpConnectorError({ message: "Connectors are unavailable on this server." }),
    );

    return {
      enabled,
      readHostedWorkspace: (connectorId) =>
        enabled
          ? Effect.tryPromise({
              try: () => runtime.readHostedWorkspace(connectorId),
              catch: toConnectorError("Could not read the workspace."),
            })
          : unavailable,
      readHostedBots: (input, principal) =>
        enabled
          ? Effect.tryPromise({
              try: () =>
                hostedBotsCache.read(
                  {
                    principal,
                    connectorId: input.connectorId,
                    view: input.view,
                    args: hostedBotsCacheArgs(input),
                  },
                  () => loadHostedBots(input),
                ),
              catch: toConnectorError("Could not read the workspace."),
            })
          : unavailable,
      listProposals: () => (enabled ? Effect.sync(() => runtime.listProposals()) : unavailable),
      proposeAdd: (input, threadId, cwd, source) =>
        enabled
          ? Effect.tryPromise({
              try: () => runtime.proposeAdd(input, threadId, cwd, source),
              catch: toConnectorError(
                "Invalid connector proposal. Check the URL or process settings.",
              ),
            })
          : unavailable,
      proposeRemove: (connectorId, threadId) =>
        enabled
          ? Effect.tryPromise({
              try: () => runtime.proposeRemove(connectorId, threadId),
              catch: toConnectorError("Could not propose connector removal."),
            })
          : unavailable,
      resolveProposal: (input, options) =>
        enabled
          ? Effect.tryPromise({
              try: async () => {
                const result = await runtime.resolveProposal(input, options);
                invalidateHostedBots(result.proposal.connector.connectorId);
                return result;
              },
              catch: toConnectorError(
                "Could not apply the connector proposal. Check Settings → Connectors.",
              ),
            })
          : unavailable,
      list: () => (enabled ? Effect.sync(() => runtime.list()) : unavailable),
      connect: (input, options) =>
        enabled
          ? Effect.tryPromise({
              try: async () => {
                const result = await runtime.connect(input, options);
                invalidateHostedBots(result.connector?.connectorId);
                return result;
              },
              catch: toConnectorError("Synara could not connect this server."),
            })
          : unavailable,
      reconnect: (connectorId, options) =>
        enabled
          ? Effect.tryPromise({
              try: async () => {
                const result = await runtime.reconnect(connectorId, options);
                invalidateHostedBots(connectorId, result.connector?.connectorId);
                return result;
              },
              catch: toConnectorError("Synara could not connect this server."),
            })
          : unavailable,
      setup: () =>
        enabled
          ? Effect.sync(() => ({
              redirectUrl: mcpConnectorRedirectUrl(credentials.mcpEndpointUrl),
            }))
          : unavailable,
      disconnect: (connectorId) =>
        enabled
          ? Effect.tryPromise({
              try: async () => {
                const disconnected = await runtime.disconnect(connectorId);
                invalidateHostedBots(connectorId);
                return disconnected;
              },
              catch: toConnectorError("Synara could not disconnect this server."),
            })
          : unavailable,
      completeAuthorization: (query) =>
        enabled
          ? Effect.tryPromise(() => runtime.completeAuthorization(query)).pipe(
              Effect.catch(() =>
                Effect.succeed({
                  ok: false as const,
                  title: "Connection failed",
                  message: "Synara could not finish the sign-in. Try connecting again.",
                }),
              ),
            )
          : Effect.succeed({
              ok: false as const,
              title: "Connectors are unavailable",
              message: "This version of Synara does not support connectors.",
            }),
      forward: (connectorId, request) =>
        Effect.tryPromise((signal) =>
          runtime.forward(connectorId, {
            ...request,
            signal: request.signal ? AbortSignal.any([signal, request.signal]) : signal,
          }),
        ).pipe(
          Effect.catch(() =>
            Effect.succeed(
              jsonRpcErrorResult(request.body, "Synara could not forward this request."),
            ),
          ),
        ),
      openElicitationStream: (ownerToken) =>
        new McpElicitationStream(elicitations, ownerToken, () => crypto.randomUUID()),
      resolveElicitation: (ownerToken, message) => elicitations.resolve(ownerToken, message),
    } satisfies McpConnectorsShape;
  });

export const McpConnectorsLive = Layer.effect(McpConnectors, makeMcpConnectors());
