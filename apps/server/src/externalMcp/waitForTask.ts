import { type MessageId, ThreadId, TurnId } from "@synara/contracts";
import { Effect } from "effect";

import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import { GatewayToolError } from "../agentGateway/toolRuntime.ts";
import { pendingGateStatus, type ThreadPendingGates } from "../agentGateway/threadSummary.ts";

export const externalMcpMessageWaitCall = (threadId: ThreadId, messageId: MessageId) => ({
  tool: "synara_wait_for_task",
  arguments: { threadId, messageId },
});

export type ExternalMcpWaitState =
  | "idle"
  | "pending"
  | "running"
  // Blocked on the owner. Not terminal (the run resumes) and not live (no progress
  // until the owner answers), so neither predicate below matches them.
  | "waiting-for-approval"
  | "waiting-for-user-input"
  | "completed"
  | "error"
  | "interrupted";

const isTerminalWaitState = (state: ExternalMcpWaitState) =>
  state === "completed" || state === "error" || state === "interrupted";

const isLiveWaitState = (state: ExternalMcpWaitState) => state === "pending" || state === "running";

export const isBlockedWaitState = (state: ExternalMcpWaitState) =>
  state === "waiting-for-approval" || state === "waiting-for-user-input";

/** A live run stops at an owner gate; other states pass through unchanged. */
export const gatedExternalMcpWaitState = <S extends ExternalMcpWaitState>(
  thread: ThreadPendingGates,
  state: S,
): S | "waiting-for-approval" | "waiting-for-user-input" =>
  isLiveWaitState(state) ? (pendingGateStatus(thread) ?? state) : state;

export const requestedExternalMcpRunId = (
  input: { readonly runId?: string | null | undefined },
  latestTurnId: string | null,
): string | null => (Object.hasOwn(input, "runId") ? (input.runId ?? null) : latestTurnId);

export const latestExternalMcpWaitState = (
  thread: ThreadPendingGates & {
    readonly latestTurn: {
      readonly turnId: string;
      readonly state: ExternalMcpWaitState;
    } | null;
    readonly session: { readonly status: string } | null;
  },
): { readonly runId: string | null; readonly state: ExternalMcpWaitState } | null => {
  if (thread.latestTurn !== null && isLiveWaitState(thread.latestTurn.state)) {
    return {
      runId: thread.latestTurn.turnId,
      state: gatedExternalMcpWaitState(thread, thread.latestTurn.state),
    };
  }
  if (thread.session?.status === "error") return { runId: null, state: "error" };
  if (thread.session?.status === "interrupted" || thread.session?.status === "stopped") {
    return { runId: null, state: "interrupted" };
  }
  return thread.latestTurn === null
    ? null
    : { runId: thread.latestTurn.turnId, state: thread.latestTurn.state };
};

export const terminalExternalMcpSessionStateForRun = (
  thread: {
    readonly latestTurn: {
      readonly turnId: string;
      readonly state: ExternalMcpWaitState;
    } | null;
    readonly session: { readonly status: string } | null;
  },
  runId: string | null,
): Extract<ExternalMcpWaitState, "error" | "interrupted"> | null => {
  // Session state has no durable run id. Once a run is pinned, its projected
  // turn is authoritative; a session failure can belong to a later startup.
  // A visible live turn is also more specific than uncorrelated session state.
  if (runId !== null || (thread.latestTurn !== null && isLiveWaitState(thread.latestTurn.state))) {
    return null;
  }
  if (thread.session?.status === "error") return "error";
  return thread.session?.status === "interrupted" || thread.session?.status === "stopped"
    ? "interrupted"
    : null;
};

/**
 * Long-poll durable turn state while preserving an immediate revocation boundary.
 *
 * Authority is checked after every sleep (so revocation during the sleep wins
 * before another read) and once more at the response boundary. The caller
 * performs one final check after any terminal-detail read as well.
 */
export const pollExternalMcpTask = <T, E>(
  initial: T,
  timeoutMs: number,
  assertActive: () => Effect.Effect<void, GatewayToolError>,
  isTerminal: (value: T) => boolean,
  read: (previous: T) => Effect.Effect<T, E>,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    let value = initial;
    let delayMs = 200;
    while (!isTerminal(value) && Date.now() < deadline) {
      yield* Effect.sleep(Math.min(delayMs, Math.max(1, deadline - Date.now())));
      yield* assertActive();
      value = yield* read(value);
      delayMs = Math.min(1_000, Math.ceil(delayMs * 1.5));
    }
    yield* assertActive();
    return value;
  });

export const waitForExternalMcpTaskState = Effect.fn(function* (input: {
  readonly threadId: string;
  readonly runId: string | null;
  readonly initialState: ExternalMcpWaitState;
  readonly timeoutMs: number;
  readonly assertActive: () => Effect.Effect<void, GatewayToolError>;
  readonly projectionTurns: Pick<ProjectionTurnRepositoryShape, "getManyWaitSnapshot">;
  readonly resolveLatestTurn?: () => Effect.Effect<
    { readonly runId: string | null; readonly state: ExternalMcpWaitState } | null,
    unknown
  >;
  /** Owner gates of the thread, read while a pinned run is live. */
  readonly readPendingGates?: () => Effect.Effect<ThreadPendingGates, unknown>;
}) {
  const threadId = ThreadId.makeUnsafe(input.threadId);
  const initial = {
    runId: input.runId === null ? null : TurnId.makeUnsafe(input.runId),
    state:
      input.runId === null && input.initialState === "idle"
        ? ("pending" as const)
        : input.initialState,
  };
  const { runId, state } = yield* pollExternalMcpTask(
    initial,
    input.timeoutMs,
    input.assertActive,
    (value) => isTerminalWaitState(value.state) || isBlockedWaitState(value.state),
    ({ runId, state }) =>
      Effect.gen(function* () {
        if (runId === null && input.resolveLatestTurn) {
          const latest = yield* input.resolveLatestTurn();
          return {
            runId: latest?.runId == null ? null : TurnId.makeUnsafe(latest.runId),
            state: latest?.state ?? "pending",
          };
        }
        const snapshot = yield* input.projectionTurns.getManyWaitSnapshot({
          threadIds: [threadId],
          turns: runId ? [{ threadId, turnId: runId }] : [],
        });
        if (!snapshot.existingThreadIds.includes(threadId)) {
          return yield* Effect.fail(
            new GatewayToolError("thread_not_found", `Thread "${input.threadId}" was not found.`),
          );
        }
        const next = runId
          ? (snapshot.turns.find((turn) => turn.turnId === runId)?.state ?? state)
          : "pending";
        return {
          runId,
          state:
            input.readPendingGates && isLiveWaitState(next)
              ? gatedExternalMcpWaitState(yield* input.readPendingGates(), next)
              : next,
        };
      }),
  );
  return {
    runId,
    state,
    terminal: isTerminalWaitState(state),
    // A blocked run returns at once: it is neither finished nor a timeout.
    timedOut: !isTerminalWaitState(state) && !isBlockedWaitState(state),
  } as const;
});
