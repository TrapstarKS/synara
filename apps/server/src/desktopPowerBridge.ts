// Purpose: Receives the desktop's suspend/resume notice and reconciles turns orphaned by sleep (#431).
// Layer: Server desktop bridge; Node's owned-child IPC is the authority, as in desktopUpdateBridge.
import { DesktopPowerIpcMessage } from "@synara/contracts";
import { Effect, Queue, Schema, Stream } from "effect";

interface MessageSource {
  on(event: "message", listener: (raw: unknown) => void): unknown;
  removeListener(event: "message", listener: (raw: unknown) => void): unknown;
  readonly channel?: { unref(): void } | undefined;
}

/** Power notices from the desktop parent; empty when the backend runs without one. */
export const desktopPowerNotices = (source: MessageSource = process) =>
  Stream.callback<DesktopPowerIpcMessage["state"]>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (raw: unknown) => {
          if (Schema.is(DesktopPowerIpcMessage)(raw)) Queue.offerUnsafe(queue, raw.state);
        };
        source.on("message", listener);
        // A 'message' listener refs the channel; it must not keep the backend alive.
        source.channel?.unref();
        return listener;
      }),
      (listener) => Effect.sync(() => source.removeListener("message", listener)),
    ),
  );

/**
 * Runs `reconcile` once per resume, with the wake time as the cutoff. Notices are
 * handled one at a time, and reconciliation only settles threads whose runtime is
 * gone, so a repeated resume finds nothing left and nothing is ever resent.
 */
export const reconcileOnDesktopWake = <R>(input: {
  readonly notices: Stream.Stream<DesktopPowerIpcMessage["state"]>;
  readonly reconcile: (touchedBefore: string) => Effect.Effect<void, never, R>;
}) =>
  Stream.runForEach(input.notices, (state) =>
    state === "resume"
      ? Effect.logInfo("host resumed from sleep; reconciling orphaned turns").pipe(
          Effect.andThen(Effect.suspend(() => input.reconcile(new Date().toISOString()))),
        )
      : Effect.logInfo("host is suspending"),
  );
