// FILE: peerTurnRuntimeMode.ts
// Purpose: Keeps a paired computer's turn on the thread's own runtime mode.
// Layer: Server peer-session policy (see peerSessionPolicy.ts and dispatchCommandNormalization.ts)
//
// `stripPeerDispatchCommandPrivileges` forces `approval-required` on every peer `thread.turn.start`
// so a peer can never ask for more than a thread was given. On a thread the owner left at
// full-access (the default) that is a downgrade, not a limit: the provider reactor sees a runtime
// mode change, restarts the live session (Codex, mid-turn) or refuses with "Wait for Claude's
// active turn to finish before changing session settings" (Claude), and the turn's mode is written
// back onto the thread. A paired computer's message sent while the thread works was never
// delivered. A peer sets a thread's runtime mode only through `thread.runtime-mode.set` (or at creation), never
// on a turn, so the thread's current mode is the mode a peer turn was granted: use it.
import type { ClientOrchestrationCommand, RuntimeMode, ThreadId } from "@synara/contracts";
import { Effect, Option } from "effect";

import { CurrentWsSessionRole } from "./wsConnectionSessions";

/** The thread's current runtime mode; none when the thread is unknown or the read fails. */
export type PeerThreadRuntimeModeLookup = (
  threadId: ThreadId,
) => Effect.Effect<Option.Option<RuntimeMode>, unknown>;

/** The lookup over the projection's thread shell read. */
export function makePeerThreadRuntimeModeLookup(
  getThreadShellById: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<{ readonly runtimeMode: RuntimeMode }>, unknown>,
): PeerThreadRuntimeModeLookup {
  return (threadId) =>
    getThreadShellById(threadId).pipe(Effect.map(Option.map((shell) => shell.runtimeMode)));
}

/**
 * For a `peer` session's `thread.turn.start` or `thread.message.edit-and-resend` (both start a
 * turn), replaces the forced `approval-required` with the thread's own runtime mode. Any other
 * command, and any owner or client session, passes unchanged. Without a readable thread the
 * forced mode stays: fail closed.
 *
 * Run it after `stripPeerDispatchCommandPrivileges` on both the dispatch and the settlement of a
 * peer's send, so the two keep the same command fingerprint.
 */
export function keepPeerTurnRuntimeMode<C extends ClientOrchestrationCommand>(
  command: C,
  lookupThreadRuntimeMode: PeerThreadRuntimeModeLookup,
): Effect.Effect<C> {
  return Effect.gen(function* () {
    if (
      (yield* CurrentWsSessionRole) !== "peer" ||
      (command.type !== "thread.turn.start" && command.type !== "thread.message.edit-and-resend")
    ) {
      return command;
    }
    const mode = yield* lookupThreadRuntimeMode(command.threadId).pipe(
      Effect.orElseSucceed(() => Option.none<RuntimeMode>()),
    );
    return Option.isSome(mode) ? { ...command, runtimeMode: mode.value } : command;
  });
}
