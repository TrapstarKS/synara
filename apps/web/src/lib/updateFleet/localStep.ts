// FILE: localStep.ts
// Purpose: Fleet update local step: this app installs last, through the FEAT-13/14 local flow.
// Layer: Web update-fleet runner step
// Depends on: FEAT-12 install gate, FEAT-14 resume-before-restart, server desktop update status.

import type { ServerDesktopUpdateStatus } from "@synara/contracts";

import {
  getDesktopUpdateWaitingForAgents,
  resolveInstallAction,
} from "~/components/desktopUpdate.logic";
import { restartWithRunningChatsResume } from "~/components/RunningChatsQuitCoordinator";
import { DESKTOP_UPDATE_IDLE_RECHECK_MS } from "~/hooks/useDesktopUpdateInstallWhenIdle";
import { readNativeApi } from "~/nativeApi";

export const LOCAL_UPDATE_COUNTDOWN_MS = 5_000;
const COUNTDOWN_TICK_MS = 1_000;

export type LocalUpdateMode = "when-idle" | "now";

// Visible countdown and "Later" UI belong to UPD-29; until then this is tested state only.
export type LocalUpdateStepState =
  | { phase: "waiting"; count: number | null }
  | { phase: "countdown"; remainingMs: number }
  | { phase: "installing" };

export type LocalUpdateStepResult = "installed" | "later";

export interface LocalUpdateStepEffects {
  /** Starts the already-downloaded local install (the Sidebar install path). */
  install: () => void;
  readStatus?: () => Promise<ServerDesktopUpdateStatus | null>;
  /** "now" with running chats: record resume first (FEAT-14), then install. */
  restartWithResume?: (install: () => void) => Promise<void>;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  onState?: (state: LocalUpdateStepState) => void;
}

async function readServerStatus(): Promise<ServerDesktopUpdateStatus | null> {
  try {
    return (await readNativeApi()?.server.getDesktopUpdateStatus()) ?? null;
  } catch {
    return null;
  }
}

export function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/**
 * Runs the local update after every remote step. Aborting `signal` is "Later": it never installs
 * and leaves the downloaded update in place. "when-idle" waits for the server's idle answer
 * (fail-closed, FEAT-12) before and after the countdown; "now" records running chats for resume.
 */
export async function runLocalUpdateLast(input: {
  mode: LocalUpdateMode;
  signal: AbortSignal;
  effects: LocalUpdateStepEffects;
  /** Aborted when the owner chooses "Update now": stop waiting for idle and restart with resume. */
  installNow?: AbortSignal;
}): Promise<LocalUpdateStepResult> {
  const { signal, effects } = input;
  const installNow = input.installNow;
  const forcedNow = () => installNow?.aborted === true;
  const effectiveMode = (): LocalUpdateMode => (forcedNow() ? "now" : input.mode);
  // A wait also ends when the owner chooses "Update now".
  const waitSignal = installNow ? AbortSignal.any([signal, installNow]) : signal;
  const readStatus = effects.readStatus ?? readServerStatus;
  const wait = effects.wait ?? abortableWait;
  const emit = effects.onState ?? (() => {});

  // Same gate as FEAT-13's install-when-idle: an unreadable status counts as busy.
  const readGate = async () => {
    const status = await readStatus();
    const waiting = getDesktopUpdateWaitingForAgents(status);
    const action = resolveInstallAction({
      busy: status?.busy ?? null,
      count: waiting?.count ?? null,
      installWhenIdle: true,
    });
    return { idle: action === "install", count: waiting?.count ?? null };
  };
  const waitUntilIdle = async () => {
    while (!signal.aborted && !forcedNow()) {
      const gate = await readGate();
      if (gate.idle || signal.aborted || forcedNow()) return;
      emit({ phase: "waiting", count: gate.count });
      await wait(DESKTOP_UPDATE_IDLE_RECHECK_MS, waitSignal);
    }
  };

  for (;;) {
    if (effectiveMode() === "when-idle") await waitUntilIdle();
    for (let remainingMs = LOCAL_UPDATE_COUNTDOWN_MS; remainingMs > 0 && !signal.aborted; ) {
      emit({ phase: "countdown", remainingMs });
      const tick = Math.min(COUNTDOWN_TICK_MS, remainingMs);
      await wait(tick, signal);
      remainingMs -= tick;
    }
    if (signal.aborted) return "later";
    if (effectiveMode() === "now") break;
    // Work may have started during the countdown; only an idle answer installs.
    const gate = await readGate();
    if (signal.aborted) return "later";
    if (gate.idle) break;
  }

  emit({ phase: "installing" });
  if (effectiveMode() === "now") {
    await (effects.restartWithResume ?? restartWithRunningChatsResume)(effects.install);
  } else {
    effects.install();
  }
  return "installed";
}
