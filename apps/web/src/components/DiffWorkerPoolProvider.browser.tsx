// The shared Pierre worker pool outlives its last provider for a short grace
// period, so reopening a diff or file view reuses the warm workers.
import { useWorkerPool } from "@pierre/diffs/react";
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { DIFF_WORKER_IDLE_TTL_MS, DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";

afterEach(() => {
  vi.useRealTimers();
});

function PoolProbe(props: { onPool: (pool: WorkerPoolManager | undefined) => void }) {
  props.onPool(useWorkerPool());
  return null;
}

async function mountProvider() {
  let pool: WorkerPoolManager | undefined;
  const screen = await render(
    <DiffWorkerPoolProvider>
      <PoolProbe onPool={(next) => (pool = next)} />
    </DiffWorkerPoolProvider>,
  );
  expect(pool).toBeDefined();
  return { pool: pool!, unmount: () => screen.unmount() };
}

it("keeps the pool through the idle grace and terminates it afterwards", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  const first = await mountProvider();
  await first.unmount();
  vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS - 1);

  const second = await mountProvider();
  expect(second.pool).toBe(first.pool);
  await second.unmount();

  const terminate = vi.spyOn(second.pool, "terminate");
  vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS);
  expect(terminate).toHaveBeenCalledOnce();

  const third = await mountProvider();
  expect(third.pool).not.toBe(first.pool);
  await third.unmount();
  vi.advanceTimersByTime(DIFF_WORKER_IDLE_TTL_MS);
});
