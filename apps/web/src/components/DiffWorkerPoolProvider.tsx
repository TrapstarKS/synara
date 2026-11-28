import { WorkerPoolContext, useWorkerPool } from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import DiffsWorker from "@pierre/diffs/worker/worker.js?worker";
import { useEffect, useState, type ReactNode } from "react";
import { useTheme } from "../hooks/useTheme";
import { resolveDiffThemeName, type DiffThemeName } from "../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../lib/syntaxHighlighting";

// Closing the last diff or file view keeps the workers this long, so reopening
// one does not pay the worker and highlighter startup again.
export const DIFF_WORKER_IDLE_TTL_MS = 30_000;

interface SharedDiffWorkerPool {
  readonly pool: WorkerPoolManager;
  consumers: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

// Every provider shares this one pool, so its options live only here.
let sharedWorkerPool: SharedDiffWorkerPool | undefined;

function createSharedWorkerPool(themeName: DiffThemeName): SharedDiffWorkerPool {
  const cores =
    typeof navigator === "undefined" ? 4 : Math.max(1, navigator.hardwareConcurrency || 4);
  const pool = new WorkerPoolManager(
    {
      workerFactory: () => new DiffsWorker(),
      poolSize: Math.max(2, Math.min(6, Math.floor(cores / 2))),
      totalASTLRUCacheSize: 240,
    },
    {
      theme: themeName,
      tokenizeMaxLineLength: 1_000,
      preferredHighlighter: PREFERRED_HIGHLIGHTER,
    },
  );
  return { pool, consumers: 0, idleTimer: undefined };
}

function scheduleIdleTermination(entry: SharedDiffWorkerPool) {
  clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = undefined;
    if (entry.consumers > 0) return;
    entry.pool.terminate();
    if (sharedWorkerPool === entry) sharedWorkerPool = undefined;
  }, DIFF_WORKER_IDLE_TTL_MS);
}

function peekSharedWorkerPool(themeName: DiffThemeName): WorkerPoolManager | undefined {
  if (typeof window === "undefined") return undefined;
  if (!sharedWorkerPool) {
    sharedWorkerPool = createSharedWorkerPool(themeName);
    // A render that never commits must not keep the workers alive forever.
    scheduleIdleTermination(sharedWorkerPool);
  }
  return sharedWorkerPool.pool;
}

function acquireSharedWorkerPool(themeName: DiffThemeName): SharedDiffWorkerPool {
  const entry = (sharedWorkerPool ??= createSharedWorkerPool(themeName));
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  entry.consumers += 1;
  return entry;
}

function releaseSharedWorkerPool(entry: SharedDiffWorkerPool) {
  entry.consumers -= 1;
  if (entry.consumers === 0) scheduleIdleTermination(entry);
}

function DiffWorkerThemeSync({ themeName }: { themeName: DiffThemeName }) {
  const workerPool = useWorkerPool();

  useEffect(() => {
    if (!workerPool) {
      return;
    }

    const current = workerPool.getDiffRenderOptions();
    if (current.theme === themeName) {
      return;
    }

    void workerPool
      .setRenderOptions({
        ...current,
        theme: themeName,
      })
      .catch(() => undefined);
  }, [themeName, workerPool]);

  return null;
}

export function DiffWorkerPoolProvider({ children }: { children?: ReactNode }) {
  const { resolvedTheme } = useTheme();
  const diffThemeName = resolveDiffThemeName(resolvedTheme);
  // Read during render so Pierre instances created in the first commit already
  // see the pool; the effect below holds it for as long as this provider lives.
  const [workerPool, setWorkerPool] = useState(() => peekSharedWorkerPool(diffThemeName));

  // A theme change releases and reacquires in one commit; the reacquire clears
  // the idle timer the release just started.
  useEffect(() => {
    const entry = acquireSharedWorkerPool(diffThemeName);
    setWorkerPool(entry.pool);
    return () => releaseSharedWorkerPool(entry);
  }, [diffThemeName]);

  return (
    <WorkerPoolContext value={workerPool}>
      <DiffWorkerThemeSync themeName={diffThemeName} />
      {children}
    </WorkerPoolContext>
  );
}
