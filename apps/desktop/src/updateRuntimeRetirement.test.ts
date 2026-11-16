import { describe, expect, it, vi } from "vitest";

import { retireUpdateRuntimes } from "./updateRuntimeRetirement";

function pendingStop() {
  let close!: () => void;
  const stopped = new Promise<void>((resolve) => {
    close = resolve;
  });
  return { stop: vi.fn(() => stopped), recover: vi.fn(async () => {}), close };
}

describe("updater runtime retirement", () => {
  it("waits for every owned runtime to close before handoff or recovery", async () => {
    const runner = pendingStop();
    const companion = pendingStop();
    const retirement = retireUpdateRuntimes([runner, companion]);
    const handoff = vi.fn();
    void retirement.stopped.then(handoff);
    const recovery = retirement.recover();
    expect(retirement.recover()).toBe(recovery);
    runner.close();
    await Promise.resolve();
    await Promise.resolve();
    expect(handoff).not.toHaveBeenCalled();
    expect(runner.recover).not.toHaveBeenCalled();
    companion.close();
    await retirement.stopped;
    await recovery;
    expect(handoff).toHaveBeenCalledOnce();
    expect(runner.recover).toHaveBeenCalledOnce();
    expect(companion.recover).toHaveBeenCalledOnce();
  });

  it("waits out the other runtime when one stop fails and recovers only once", async () => {
    const failed = new Error("child is still alive");
    const runner = {
      stop: vi.fn(async () => {
        throw failed;
      }),
      recover: vi.fn(async () => {}),
    };
    const companion = pendingStop();
    const retirement = retireUpdateRuntimes([runner, companion]);
    const rejected = expect(retirement.stopped).rejects.toBe(failed);
    const recovery = retirement.recover();
    await Promise.resolve();
    await Promise.resolve();
    expect(runner.recover).not.toHaveBeenCalled();
    companion.close();
    await rejected;
    await recovery;
    await retirement.recover();
    expect(runner.recover).toHaveBeenCalledOnce();
    expect(companion.recover).toHaveBeenCalledOnce();
  });

  it("attempts every recovery even when one runtime cannot resume", async () => {
    const failed = new Error("runner could not restore");
    const companion = pendingStop();
    companion.close();
    const retirement = retireUpdateRuntimes([
      {
        stop: async () => {},
        recover: async () => {
          throw failed;
        },
      },
      companion,
    ]);
    await retirement.stopped;
    await expect(retirement.recover()).rejects.toBe(failed);
    expect(companion.recover).toHaveBeenCalledOnce();
  });
});
