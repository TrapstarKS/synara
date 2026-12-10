/** Agent delegation over an already paired execution connection. No bearer tokens cross hosts. */
import { Schema } from "effect";
import { EnvironmentId, ProjectId, ThreadId, TurnId, TrimmedNonEmptyString } from "./baseSchemas";
import { ProviderKind, RuntimeMode } from "./orchestration";

export const REMOTE_AGENT_GATEWAY_CAPABILITY = "agent-gateway.remote-v1";
export const RemoteAgentCaller = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  provider: ProviderKind,
  runtimeMode: RuntimeMode,
  envMode: Schema.Literals(["local", "worktree"]),
  capabilities: Schema.Array(Schema.Literals(["thread:read", "thread:write", "diagnostics:read"])),
});
export type RemoteAgentCaller = typeof RemoteAgentCaller.Type;

export const RemoteAgentCall = Schema.Struct({
  environmentId: EnvironmentId,
  caller: RemoteAgentCaller,
  tool: TrimmedNonEmptyString,
  arguments: Schema.Record(Schema.String, Schema.Json),
});
export type RemoteAgentCall = typeof RemoteAgentCall.Type;

export const RemoteAgentResult = Schema.Struct({
  content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
});
export type RemoteAgentResult = typeof RemoteAgentResult.Type;

/** Remote caller policy has no local project or worktree path to inherit. */
export type RemoteAgentCallerPolicy = {
  readonly runtimeMode: typeof RuntimeMode.Type;
  readonly envMode: "local" | "worktree";
  readonly projectId?: ProjectId;
  readonly worktreePath?: string | null;
};

/**
 * Agent tools that may run on a paired companion computer (#121, D16): discover, read, diagnose,
 * wait, interrupt, send and create. Each one is built from the methods a `peer` session may call,
 * so the list never names a tool that needs an owner-only method. Separate from the built-in
 * `environmentId` target above; a call sets at most one of the two.
 */
export const PEER_AGENT_TOOLS = [
  "synara_list_projects",
  "synara_list_threads",
  "synara_read_thread",
  "synara_read_thread_activity",
  "synara_read_thread_events",
  "synara_read_thread_runtime_events",
  "synara_diagnose_thread",
  "synara_wait_for_threads",
  "synara_create_thread",
  "synara_send_message",
  "synara_interrupt_thread",
] as const;
export const PeerAgentTool = Schema.Literals(PEER_AGENT_TOOLS);
export type PeerAgentTool = typeof PeerAgentTool.Type;

/**
 * Optional target of a peer agent tool: the `environmentId` of a peer from `synara_list_connections`.
 * Omitted keeps the call on this computer. Never carries a peer credential.
 */
export const PeerAgentToolTarget = Schema.Struct({ computerId: Schema.optional(EnvironmentId) });
export type PeerAgentToolTarget = typeof PeerAgentToolTarget.Type;
