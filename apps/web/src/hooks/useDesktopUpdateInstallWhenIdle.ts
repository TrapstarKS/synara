// FILE: useDesktopUpdateInstallWhenIdle.ts
// Purpose: Defers a local desktop update install until no agents are running.
// Layer: Web UI hook
// Depends on: server desktop update status, running chat store signal, FEAT-12 install logic.

import type { ServerDesktopUpdateStatus } from "@synara/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type DesktopUpdateWaitingForAgents,
  getDesktopUpdateWaitingForAgents,
  resolveInstallAction,
} from "~/components/desktopUpdate.logic";
import { listRunningChatsFromDesktopStore } from "~/lib/runningChatsQuitConfirmation";
import { readNativeApi } from "~/nativeApi";
import { useStore } from "~/store";

export const DESKTOP_UPDATE_IDLE_RECHECK_MS = 15_000;

// An unreadable status fails closed to "wait", so a restart never interrupts unknown work.
async function readInstallGate() {
  let status: ServerDesktopUpdateStatus | null = null;
  try {
    status = (await readNativeApi()?.server.getDesktopUpdateStatus()) ?? null;
  } catch {
    status = null;
  }
  const waiting = getDesktopUpdateWaitingForAgents(status);
  return {
    action: resolveInstallAction({
      busy: status?.busy ?? null,
      count: waiting?.count ?? null,
      installWhenIdle: true,
    }),
    waiting: waiting ?? { count: null },
  };
}

/**
 * The intent lives only in memory. `requestInstall` installs at once when the server reports
 * idle, otherwise it waits; once local running chats reach zero the server is read again and the
 * install only proceeds on its idle answer.
 */
export function useDesktopUpdateInstallWhenIdle(installNow: () => void) {
  const [waiting, setWaiting] = useState<DesktopUpdateWaitingForAgents | null>(null);
  const runningCount = useStore((state) =>
    waiting ? listRunningChatsFromDesktopStore(state).length : 0,
  );
  const installNowRef = useRef(installNow);
  useEffect(() => {
    installNowRef.current = installNow;
  });
  const install = useCallback(() => {
    setWaiting(null);
    installNowRef.current();
  }, []);

  const requestInstall = useCallback(async (): Promise<boolean> => {
    const gate = await readInstallGate();
    if (gate.action === "install") {
      install();
      return false;
    }
    setWaiting(gate.waiting);
    return true;
  }, [install]);

  useEffect(() => {
    if (!waiting || runningCount > 0) return;
    let cancelled = false;
    let recheck: ReturnType<typeof setTimeout> | undefined;
    void readInstallGate().then((gate) => {
      if (cancelled) return;
      if (gate.action === "install") {
        install();
        return;
      }
      // ponytail: fixed re-check; server work outside local chats has no push signal here.
      recheck = setTimeout(() => setWaiting(gate.waiting), DESKTOP_UPDATE_IDLE_RECHECK_MS);
    });
    return () => {
      cancelled = true;
      clearTimeout(recheck);
    };
  }, [install, runningCount, waiting]);

  return {
    waitingForAgents: waiting && runningCount > 0 ? { count: runningCount } : waiting,
    requestInstall,
    restartNow: install,
    cancel: useCallback(() => setWaiting(null), []),
  };
}
