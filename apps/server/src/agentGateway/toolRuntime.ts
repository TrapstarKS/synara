import type {
  OrchestrationThreadShell,
  ProviderKind,
  RemoteAgentCallerPolicy,
} from "@synara/contracts";
import type { Effect } from "effect";

import type { AgentGatewayTargetError } from "./targetResolver.ts";
import type { AgentGatewayCapability } from "./Services/AgentGatewaySessionRegistry.ts";
import {
  mcpToolResultJson,
  type JsonRpcId,
  type McpToolCallResult,
  type McpToolDefinition,
} from "./protocol.ts";

export const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export interface ProviderSessionPrincipal {
  readonly kind: "provider-session";
  readonly sessionKey: string;
  readonly threadId: string;
  readonly provider: ProviderKind;
  readonly turnId: string | null;
}

export interface ExternalClientPrincipal {
  readonly kind: "external-client";
  readonly integrationId: string;
  readonly name: string;
}

export type AgentGatewayPrincipal = ProviderSessionPrincipal | ExternalClientPrincipal;

export interface ToolContext {
  readonly remoteCaller?: RemoteAgentCallerPolicy;
  readonly principal: ProviderSessionPrincipal;
  readonly callerThreadId: string;
  readonly callerThreadLabel: string | null;
  readonly callerSessionKey: string;
  readonly callerProvider: ProviderKind;
  /** Provider account (instance) selected by the caller thread. */
  readonly callerInstanceId?: string;
  readonly callerCapabilities: ReadonlySet<AgentGatewayCapability>;
  readonly callerTurnId: string | null;
  readonly assertCallerTurnActive: () => Effect.Effect<void, GatewayToolError>;
  readonly jsonRpcRequestId: JsonRpcId;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolContext,
) => Effect.Effect<McpToolCallResult>;

export interface ToolEntry {
  readonly definition: McpToolDefinition;
  readonly handler: ToolHandler;
  readonly requiredCapability: AgentGatewayCapability;
  readonly requiresActiveTurn?: boolean;
  readonly discoveryOnly?: boolean;
  /** Providers that neither see this tool in `tools/list` nor may call it. */
  readonly hiddenFrom?: ReadonlySet<ProviderKind>;
  /**
   * Per-caller `tools/list` filter read from the caller's thread when the
   * catalog is served. Listing only: the handler must still refuse a caller
   * that does not qualify, since a model can call a tool by name.
   */
  readonly listedFor?: (thread: OrchestrationThreadShell, provider: ProviderKind) => boolean;
  /**
   * Like `listedFor`, for a filter that must read server state (for example
   * whether the caller's project has a decision resolver). A failure hides the
   * tool. Listing only: the handler still refuses an unqualified caller.
   */
  readonly listedForEffect?: (
    thread: OrchestrationThreadShell,
    provider: ProviderKind,
  ) => Effect.Effect<boolean>;
  /**
   * Advertise in `tools/list` only to callers this predicate accepts (for example SynMate tools
   * to mate chats). Like `discoveryOnly`, it is not a permission: handlers still check.
   */
  readonly advertisedTo?: (
    context: Omit<ToolContext, "jsonRpcRequestId">,
  ) => Effect.Effect<boolean>;
  readonly unavailable?: () => GatewayToolError | null;
}

export interface McpToolEntry<Context, Capability extends string> {
  readonly definition: McpToolDefinition;
  readonly handler: (
    args: Record<string, unknown>,
    context: Context,
  ) => Effect.Effect<McpToolCallResult>;
  readonly requiredCapability: Capability;
}

export function filterToolsByCapability<
  Capability extends string,
  Tool extends { readonly requiredCapability: Capability },
>(tools: ReadonlyArray<Tool>, capabilities: ReadonlySet<Capability>): ReadonlyArray<Tool> {
  return tools.filter((tool) => capabilities.has(tool.requiredCapability));
}

export class GatewayToolError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function gatewayToolErrorResult(error: GatewayToolError | AgentGatewayTargetError) {
  return {
    ...mcpToolResultJson({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    }),
    isError: true as const,
  };
}
