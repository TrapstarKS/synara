import type { RemoteAgentCall } from "@synara/contracts";
import type { McpToolCallResult } from "../protocol";
import { ServiceMap } from "effect";
import type { Effect } from "effect";
import type {
  ThreadCoordinationListInput,
  ThreadCoordinationListResult,
  ThreadCoordinationCancelWaitInput,
  ThreadCoordinationAnswerQuestionInput,
  ThreadCoordinationActionResult,
} from "@synara/contracts";

export interface AgentGatewayHttpResult {
  readonly status: number;
  readonly body?: unknown;
}

export interface AgentGatewayShape {
  readonly coordination?: {
    readonly list: (
      input: ThreadCoordinationListInput,
    ) => Effect.Effect<ThreadCoordinationListResult, unknown>;
    readonly cancelWait: (
      input: ThreadCoordinationCancelWaitInput,
    ) => Effect.Effect<ThreadCoordinationActionResult, unknown>;
    readonly answerQuestion: (
      input: ThreadCoordinationAnswerQuestionInput,
    ) => Effect.Effect<ThreadCoordinationActionResult, unknown>;
  };
  /** Called only by the authenticated peer RPC boundary, never public MCP arguments. */
  readonly handleRemoteTool?: (
    call: RemoteAgentCall,
    peerOwnerId: string,
  ) => Effect.Effect<McpToolCallResult>;
  readonly handleMcpPost: (input: {
    readonly authorizationHeader: string | undefined;
    readonly body: unknown;
  }) => Effect.Effect<AgentGatewayHttpResult>;
}

export class AgentGateway extends ServiceMap.Service<AgentGateway, AgentGatewayShape>()(
  "synara/agentGateway/Services/AgentGateway",
) {}
