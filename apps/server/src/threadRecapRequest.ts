// FILE: threadRecapRequest.ts
// Purpose: Decides what `server.generateThreadRecap` runs with. A paired computer (peer) asks
//          about a thread it reads from this computer, so this computer's accounts generate it
//          from the thread's own folder and model; everything else the request carries that
//          could steer a provider process (folder, codex home, provider options, model) is
//          ignored. Owner and client requests keep the fields they send.
// Layer: Server RPC policy

import type {
  ModelSelection,
  ProviderStartOptions,
  ServerGenerateThreadRecapInput,
} from "@synara/contracts";

import { hasDedicatedTextGenerationProvider } from "./git/textGenerationSelection";
import type { WsSessionRole } from "./wsConnectionSessions";

export interface ThreadRecapRequestThread {
  /** The thread's working directory on this computer, when it resolves. */
  readonly cwd: string | undefined;
  readonly modelSelection: ModelSelection;
}

export interface ResolvedThreadRecapRequest {
  readonly cwd: string | undefined;
  readonly codexHomePath: string | undefined;
  readonly routingInput: {
    readonly textGenerationModel: string | undefined;
    readonly textGenerationModelSelection: ModelSelection | undefined;
    readonly providerOptions: ProviderStartOptions | undefined;
  };
}

export const THREAD_RECAP_NEEDS_WORKSPACE_MESSAGE =
  "A recap needs a thread on this computer or a working directory.";

/** Null when a peer sent no thread of this computer to summarize. */
export function resolveThreadRecapRequest(input: {
  readonly role: WsSessionRole;
  readonly request: ServerGenerateThreadRecapInput;
  readonly thread: ThreadRecapRequestThread | undefined;
}): ResolvedThreadRecapRequest | null {
  const { request, thread } = input;
  if (input.role === "peer") {
    if (!thread) return null;
    return {
      cwd: thread.cwd,
      codexHomePath: undefined,
      routingInput: {
        textGenerationModel: undefined,
        // Like the owner's own window: the thread's account when its driver can generate
        // one-shot text, else the configured text-generation model.
        textGenerationModelSelection: hasDedicatedTextGenerationProvider(
          thread.modelSelection.provider,
        )
          ? thread.modelSelection
          : undefined,
        providerOptions: undefined,
      },
    };
  }
  return {
    cwd: request.cwd ?? thread?.cwd,
    codexHomePath: request.codexHomePath,
    routingInput: {
      textGenerationModel: request.textGenerationModel,
      textGenerationModelSelection: request.textGenerationModelSelection,
      providerOptions: request.providerOptions,
    },
  };
}
