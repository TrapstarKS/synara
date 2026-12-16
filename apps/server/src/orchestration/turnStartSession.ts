import type {
  OrchestrationSession,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "@synara/contracts";

export { deriveTurnStartModelSelection } from "@synara/shared/model";

export function countNativeTurnStartMessages(
  messages: ReadonlyArray<{ readonly source?: string | null }>,
): number {
  let count = 0;
  for (const message of messages) {
    if (message.source !== "fork-import" && message.source !== "handoff-import") {
      count += 1;
    }
  }
  return count;
}

export function canAdoptFirstTurnProvider(input: {
  readonly hasLatestTurn: boolean;
  readonly hasSession: boolean;
  readonly messages: ReadonlyArray<{ readonly source?: string | null }>;
}): boolean {
  return (
    !input.hasLatestTurn && !input.hasSession && countNativeTurnStartMessages(input.messages) <= 1
  );
}

export function deriveTurnStartSession(input: {
  readonly threadId: ThreadId;
  readonly currentSession:
    | OrchestrationSession
    | (Omit<OrchestrationSession, "providerInstanceId" | "supportsNativeTurnSteering"> & {
        readonly providerInstanceId: ProviderInstanceId | null;
        readonly supportsNativeTurnSteering?: boolean | null | undefined;
      })
    | null;
  readonly providerName: OrchestrationSession["providerName"];
  readonly providerInstanceId?: ProviderInstanceId;
  readonly requestedRuntimeMode: RuntimeMode;
  readonly requestedAt: string;
  /** A pre-turn placeholder row can carry a stale provider; unless established, use input.providerName over the session's own. */
  readonly sessionProviderEstablished?: boolean;
}): OrchestrationSession | null {
  if (input.currentSession?.status === "starting" || input.currentSession?.status === "running") {
    return null;
  }

  const sessionProviderName =
    input.currentSession?.providerName != null && input.sessionProviderEstablished !== false
      ? input.currentSession.providerName
      : undefined;
  const sessionProviderInstanceId =
    input.currentSession?.providerInstanceId != null && input.sessionProviderEstablished !== false
      ? input.currentSession.providerInstanceId
      : input.providerInstanceId;

  return {
    threadId: input.threadId,
    status: "starting",
    providerName: sessionProviderName ?? input.providerName,
    ...(sessionProviderInstanceId !== undefined
      ? { providerInstanceId: sessionProviderInstanceId }
      : {}),
    runtimeMode: input.currentSession?.runtimeMode ?? input.requestedRuntimeMode,
    activeTurnId: null,
    lastError: null,
    updatedAt: input.requestedAt,
  };
}
