import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import type {
  CapturedProcess,
  CapturedProcessTree,
  ProcessTreeKiller,
  TerminalKillSignal,
} from "../terminal/processTreeKiller";
import {
  ProviderProcessExitUnprovenError,
  teardownChildProcessTree,
  teardownProviderProcessTree,
} from "./supervisedProcessTeardown";
import {
  createProcessTreeKiller,
  defaultProcessTreeKiller,
  inspectProcessTree,
} from "../platform/processTreeController";
import type { TeardownProcessChildrenSnapshotObserver } from "../platform/windowsProcessSnapshot";

function deterministicClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("teardownProviderProcessTree", () => {
  it("borrows the runtime observer for fresh Windows capture, liveness, and exit proof", async () => {
    const rootExit = deferred<void>();
    let current = new Map([
      [0, [{ pid: 91, command: "provider.exe", startedAt: "root-start" }]],
      [91, [{ pid: 92, command: "worker.exe", startedAt: "worker-start" }]],
    ]);
    const observer: TeardownProcessChildrenSnapshotObserver = {
      capture: vi.fn(async () => current),
      captureWithin: vi.fn(async () => current),
      retryDelayMs: () => 0,
      dispose: vi.fn(),
    };
    const signal = vi.spyOn(defaultProcessTreeKiller, "signal").mockImplementation(() => {
      current = new Map();
      rootExit.resolve(undefined);
    });
    try {
      const result = await teardownProviderProcessTree(
        { rootPid: 91, rootExited: rootExit.promise },
        { platform: "win32", windowsProcessSnapshotObserver: observer, ...deterministicClock() },
      );
      expect(result).toEqual({ escalated: false, signalErrors: [], capturedBeforeRootExit: true });
      expect(observer.captureWithin).toHaveBeenNthCalledWith(1, 7_000);
      expect(observer.captureWithin).toHaveBeenNthCalledWith(2, 2_000);
      expect(observer.captureWithin).toHaveBeenNthCalledWith(3, 1_500);
      expect(signal).toHaveBeenCalledWith(
        expect.objectContaining({
          signal: "SIGTERM",
          tree: {
            descendants: [{ pid: 92, command: "worker.exe", startedAt: "worker-start" }],
            captureComplete: true,
          },
        }),
      );
      expect(observer.dispose).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
      observer.dispose();
    }
  });

  it("keeps failed borrowed Windows snapshots unproven after the root exits", async () => {
    const observer: TeardownProcessChildrenSnapshotObserver = {
      capture: vi.fn(async () => null),
      captureWithin: vi.fn(async () => null),
      retryDelayMs: () => 0,
      dispose: vi.fn(),
    };
    const signal = vi.spyOn(defaultProcessTreeKiller, "signal").mockImplementation(() => {});
    try {
      const failure = await teardownProviderProcessTree(
        { rootPid: 91, rootExited: Promise.resolve(), termGraceMs: 5, forceExitMs: 5 },
        { platform: "win32", windowsProcessSnapshotObserver: observer, ...deterministicClock() },
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
      expect(failure).toMatchObject({
        rootExited: true,
        captureComplete: false,
        remainingDescendantPids: null,
      });
      expect(signal).toHaveBeenCalledTimes(2);
      for (const [input] of signal.mock.calls) expect(input.includeRootTree).toBe(false);
      expect(observer.dispose).not.toHaveBeenCalled();
    } finally {
      signal.mockRestore();
      observer.dispose();
    }
  });

  it.each(["linux", "win32"] as const)(
    "does not certify cleanup when the OS root is gone before its exit notification on %s",
    async (platform) => {
      const rootExit = deferred<void>();
      const tree: CapturedProcessTree = { descendants: [], captureComplete: true };
      const result = await teardownProviderProcessTree(
        { rootPid: 91, rootExited: rootExit.promise },
        {
          platform,
          isRootRunning: async () => false,
          processTreeKiller: {
            capture: () => tree,
            inspect: () => ({ verified: true, survivors: [] }),
            signal: () => rootExit.resolve(undefined),
          },
          ...deterministicClock(),
        },
      );
      expect(result.capturedBeforeRootExit).toBe(false);
    },
  );

  it("does not certify cleanup if the native liveness probe fails", async () => {
    const rootExit = deferred<void>();
    const result = await teardownProviderProcessTree(
      { rootPid: 91, rootExited: rootExit.promise },
      {
        isRootRunning: async () => {
          throw new Error("process table unavailable");
        },
        processTreeKiller: {
          capture: () => ({ descendants: [], captureComplete: true }),
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => rootExit.resolve(undefined),
        },
        ...deterministicClock(),
      },
    );
    expect(result.capturedBeforeRootExit).toBe(false);
  });

  it.each(["linux", "win32"] as const)(
    "does not certify a pre-exit capture when the root exits during the initial snapshot on %s",
    async (platform) => {
      const tree: CapturedProcessTree = { descendants: [], captureComplete: true };
      const captureStarted = deferred<void>();
      const capturedTree = deferred<CapturedProcessTree>();
      const rootExit = deferred<void>();
      const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> =
        [];
      const clock = deterministicClock();

      const teardown = teardownProviderProcessTree(
        { rootPid: 91, rootExited: rootExit.promise, termGraceMs: 5, forceExitMs: 5, pollMs: 1 },
        {
          platform,
          captureProcessTree: async () => {
            captureStarted.resolve(undefined);
            return capturedTree.promise;
          },
          inspectProcessTree: async () => ({ verified: true, survivors: [] }),
          processTreeKiller: {
            capture: () => tree,
            signal: ({ signal, includeRootTree }) => signals.push({ signal, includeRootTree }),
          },
          ...clock,
        },
      );

      await captureStarted.promise;
      rootExit.resolve(undefined);
      await Promise.resolve();
      capturedTree.resolve(tree);

      await expect(teardown).resolves.toEqual({
        escalated: false,
        signalErrors: [],
        capturedBeforeRootExit: false,
      });
      expect(signals).toEqual([{ signal: "SIGTERM", includeRootTree: false }]);
    },
  );

  it("does not certify an empty PPID snapshot collected after root exit", async () => {
    const tree: CapturedProcessTree = { descendants: [], captureComplete: true };
    const result = await teardownProviderProcessTree(
      { rootPid: 91, rootExited: Promise.resolve() },
      {
        platform: "linux",
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        ...deterministicClock(),
      },
    );
    expect(result.capturedBeforeRootExit).toBe(false);
  });

  it("escalates ignored TERM and returns only after root and descendants prove exit", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 102, command: "provider-worker" }],
      captureComplete: true,
    };
    const runningDescendants = new Map<number, CapturedProcess>([[102, tree.descendants[0]!]]);
    const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> = [];
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    const processTreeKiller: ProcessTreeKiller = {
      capture: () => tree,
      inspect: () => ({ verified: true, survivors: [...runningDescendants.values()] }),
      signal: ({ signal, includeRootTree }) => {
        signals.push({ signal, includeRootTree });
        if (signal === "SIGKILL") {
          runningDescendants.clear();
          resolveRootExit?.();
        }
      },
    };
    const clock = deterministicClock();

    await expect(
      teardownProviderProcessTree(
        { rootPid: 101, rootExited, termGraceMs: 10, forceExitMs: 10, pollMs: 5 },
        {
          isRootRunning: async () => true,
          processTreeKiller,
          ...clock,
        },
      ),
    ).resolves.toEqual({ escalated: true, signalErrors: [], capturedBeforeRootExit: true });
    expect(signals).toEqual([
      { signal: "SIGTERM", includeRootTree: true },
      { signal: "SIGKILL", includeRootTree: true },
    ]);
  });

  it("force-kills captured descendants without re-signalling a root that exited after TERM", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 202, command: "provider-grandchild" }],
      captureComplete: true,
    };
    let descendantsRunning = true;
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> = [];
    const processTreeKiller: ProcessTreeKiller = {
      capture: () => tree,
      inspect: () => ({
        verified: true,
        survivors: descendantsRunning ? tree.descendants : [],
      }),
      signal: ({ signal, includeRootTree }) => {
        signals.push({ signal, includeRootTree });
        if (signal === "SIGTERM") resolveRootExit?.();
        if (signal === "SIGKILL") descendantsRunning = false;
      },
    };
    const clock = deterministicClock();

    await expect(
      teardownProviderProcessTree(
        { rootPid: 201, rootExited, termGraceMs: 10, forceExitMs: 10, pollMs: 5 },
        {
          isRootRunning: async () => true,
          processTreeKiller,
          ...clock,
        },
      ),
    ).resolves.toEqual({ escalated: true, signalErrors: [], capturedBeforeRootExit: true });
    expect(signals.at(-1)).toEqual({ signal: "SIGKILL", includeRootTree: false });
  });

  it("re-verifies Windows descendants before force and signals only current identities", async () => {
    const child: CapturedProcess = {
      pid: 802,
      command: "provider-child.exe",
      startedAt: "20260901100000.000000+000",
    };
    const grandchild: CapturedProcess = {
      pid: 803,
      command: "provider-grandchild.exe",
      startedAt: "20260901100001.000000+000",
    };
    const tree: CapturedProcessTree = {
      descendants: [child, grandchild],
      captureComplete: true,
    };
    let descendantsRunning = true;
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    const signals: Array<{
      signal: TerminalKillSignal;
      includeRootTree: boolean | undefined;
      verifiedDescendants: boolean | undefined;
      descendants: ReadonlyArray<CapturedProcess>;
    }> = [];
    const processTreeKiller: ProcessTreeKiller = {
      capture: () => tree,
      signal: ({ signal, includeRootTree, verifiedDescendants, tree: signalTree }) => {
        signals.push({
          signal,
          includeRootTree,
          verifiedDescendants,
          descendants: [...signalTree.descendants],
        });
        if (signal === "SIGTERM") resolveRootExit?.();
        if (signal === "SIGKILL") descendantsRunning = false;
      },
    };
    const clock = deterministicClock();

    await expect(
      teardownProviderProcessTree(
        { rootPid: 801, rootExited, termGraceMs: 5, forceExitMs: 5, pollMs: 5 },
        {
          platform: "win32",
          isRootRunning: async () => true,
          processTreeKiller,
          captureProcessTree: async () => tree,
          inspectProcessTree: async () => ({
            verified: true,
            survivors: descendantsRunning ? [grandchild] : [],
          }),
          ...clock,
        },
      ),
    ).resolves.toEqual({ escalated: true, signalErrors: [], capturedBeforeRootExit: true });

    expect(signals.at(-1)).toEqual({
      signal: "SIGKILL",
      includeRootTree: false,
      verifiedDescendants: true,
      descendants: [grandchild],
    });
  });

  it.each(["late root exit", "unavailable escalation snapshot", "failed first signal"])(
    "forces only verified Windows survivors after %s, then checks exit again",
    async (scenario) => {
      const rootExit = deferred<void>();
      const worker = { pid: 802, command: "worker.exe", startedAt: "123" };
      const recycled = { ...worker, pid: 803 };
      let running = true;
      let probes = 0;
      const failure = new Error("process busy");
      const retry = scenario === "failed first signal";
      const readCurrentProcesses = vi.fn(() => null);
      const signalPid = vi.fn((): Error | null => {
        running = false;
        return null;
      });
      if (retry) signalPid.mockReturnValueOnce(failure);
      const signalTree = vi.fn((_pid: number, signal: TerminalKillSignal) => {
        if (signal === "SIGKILL" || scenario !== "late root exit") {
          rootExit.resolve(undefined);
        }
      });
      const killer = createProcessTreeKiller({
        platform: "win32",
        readCurrentProcesses,
        signalPid,
        signalTree,
      });
      const result = await teardownProviderProcessTree(
        { rootPid: 801, rootExited: rootExit.promise, termGraceMs: 5, forceExitMs: 500, pollMs: 5 },
        {
          platform: "win32",
          isRootRunning: async () => true,
          captureProcessTree: async () => ({
            descendants: [worker, recycled],
            captureComplete: true,
          }),
          inspectProcessTree: (tree) =>
            inspectProcessTree(tree, {
              platform: "win32",
              captureWindowsChildren: async () => {
                probes += 1;
                if (scenario === "unavailable escalation snapshot" && probes === 3) return null;
                const current = [{ ...recycled, startedAt: "124" }];
                if (running) current.push(worker);
                return new Map([[900, current]]);
              },
            }),
          processTreeKiller: killer,
          ...deterministicClock(),
        },
      );
      expect(result).toEqual({
        escalated: true,
        signalErrors: retry ? [failure] : [],
        capturedBeforeRootExit: true,
      });
      expect(signalTree).toHaveBeenCalledTimes(scenario === "late root exit" ? 2 : 1);
      expect(signalPid.mock.calls).toEqual(
        retry
          ? [
              [worker.pid, "SIGKILL"],
              [worker.pid, "SIGKILL"],
            ]
          : [[worker.pid, "SIGKILL"]],
      );
      expect(readCurrentProcesses).not.toHaveBeenCalled();
    },
  );

  it("keeps detached descendants on the same child across retries, never on a reused root PID", async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 69744,
      exitCode: null,
      signalCode: null,
    });
    const worker = { pid: 71512, command: "worker.exe", startedAt: "123" };
    let current = worker;
    const capture = vi.fn(async () => ({ descendants: [worker], captureComplete: true }));
    const signalTree = vi.fn(() => child.emit("exit"));
    const signalPid = vi.fn(() => null);
    const killer = createProcessTreeKiller({ platform: "win32", signalTree, signalPid });
    const teardown: typeof teardownProviderProcessTree = (input) =>
      teardownProviderProcessTree(
        { ...input, termGraceMs: 5, forceExitMs: 5, pollMs: 5 },
        {
          platform: "win32",
          isRootRunning: async () => true,
          captureProcessTree: capture,
          inspectProcessTree: (tree) =>
            inspectProcessTree(tree, {
              platform: "win32",
              captureWindowsChildren: async () => new Map([[900, [current]]]),
            }),
          processTreeKiller: killer,
          ...deterministicClock(),
        },
      );
    const unproven = { rootExited: true, captureComplete: true, remainingDescendantPids: [71512] };
    await expect(teardownChildProcessTree(child, teardown)).rejects.toMatchObject(unproven);
    capture.mockResolvedValue({ descendants: [], captureComplete: true });
    await expect(teardownChildProcessTree(child, teardown)).rejects.toMatchObject(unproven);
    expect(capture).toHaveBeenCalledOnce();
    expect(signalTree).toHaveBeenCalledOnce();
    expect(signalPid.mock.calls).toEqual([
      [71512, "SIGKILL"],
      [71512, "SIGKILL"],
    ]);

    const unrelated = Object.assign(new EventEmitter(), {
      pid: child.pid,
      exitCode: 0,
      signalCode: null,
    });
    await expect(teardownChildProcessTree(unrelated, teardown)).resolves.toMatchObject({
      capturedBeforeRootExit: false,
    });
    expect(capture).toHaveBeenCalledTimes(2);
    current = { ...worker, startedAt: "124" };
    await expect(teardownChildProcessTree(child, teardown)).resolves.toMatchObject({
      capturedBeforeRootExit: true,
    });
    expect(capture).toHaveBeenCalledTimes(2);
    expect(signalPid).toHaveBeenCalledTimes(2);
    expect(signalTree).toHaveBeenCalledOnce();
  });

  it("cannot replace an incomplete capture with an empty post-exit tree on retry", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 801, exitCode: 0, signalCode: null });
    const capture = vi.fn(() => ({ descendants: [], captureComplete: false }));
    const teardown: typeof teardownProviderProcessTree = (input) =>
      teardownProviderProcessTree(
        { ...input, termGraceMs: 5, forceExitMs: 5 },
        {
          platform: "win32",
          processTreeKiller: {
            capture,
            signal: vi.fn(),
            inspect: () => ({ verified: true, survivors: [] }),
          },
          ...deterministicClock(),
        },
      );
    await expect(teardownChildProcessTree(child, teardown)).rejects.toMatchObject({
      rootExited: true,
      captureComplete: false,
    });
    capture.mockReturnValue({ descendants: [], captureComplete: true });
    await expect(teardownChildProcessTree(child, teardown)).rejects.toMatchObject({
      rootExited: true,
      captureComplete: false,
    });
    expect(capture).toHaveBeenCalledOnce();
  });

  it("retains detached identities alongside newly captured children if the root was still alive", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 801, exitCode: null, signalCode: null });
    const detached = { pid: 802, command: "first.exe", startedAt: "123" };
    const added = { pid: 803, command: "next.exe", startedAt: "124" };
    const capture = vi.fn(() => ({ descendants: [detached], captureComplete: true }));
    const teardown: typeof teardownProviderProcessTree = (input) =>
      teardownProviderProcessTree(
        { ...input, termGraceMs: 5, forceExitMs: 5 },
        {
          platform: "win32",
          isRootRunning: async () => true,
          processTreeKiller: {
            capture,
            inspect: (tree) => ({ verified: true, survivors: tree.descendants }),
            signal: ({ signal, tree }) => {
              if (signal === "SIGTERM" && tree.descendants.includes(added)) {
                expect(tree.descendants).toEqual([added]);
                child.emit("exit");
              }
            },
          },
          ...deterministicClock(),
        },
      );
    await expect(teardownChildProcessTree(child, teardown)).rejects.toMatchObject({
      rootExited: false,
      remainingDescendantPids: [802],
    });
    capture.mockReturnValue({ descendants: [added], captureComplete: true });
    await expect(teardownChildProcessTree(child, teardown)).rejects.toMatchObject({
      rootExited: true,
      remainingDescendantPids: [803, 802],
    });
  });

  it("does not accept root exit as descendant proof when the snapshot failed", async () => {
    const tree: CapturedProcessTree = {
      descendants: [],
      captureComplete: false,
      captureError: "ENOENT: spawn ps",
    };
    const signals: Array<{ signal: TerminalKillSignal; includeRootTree: boolean | undefined }> = [];
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      {
        rootPid: 401,
        rootExited: Promise.resolve(),
        termGraceMs: 10,
        forceExitMs: 10,
        pollMs: 5,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: [] }),
          signal: ({ signal, includeRootTree }) => signals.push({ signal, includeRootTree }),
        },
        ...clock,
      },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(failure).toMatchObject({
      rootPid: 401,
      rootExited: true,
      captureComplete: false,
      remainingDescendantPids: null,
      message: expect.stringContaining("process snapshot failed: ENOENT: spawn ps"),
    });
    expect(signals).toEqual([
      { signal: "SIGTERM", includeRootTree: false },
      { signal: "SIGKILL", includeRootTree: false },
    ]);
  });

  it("still fails closed on an incomplete snapshot when the root never proves exit", async () => {
    const tree: CapturedProcessTree = { descendants: [], captureComplete: false };
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      { rootPid: 501, rootExited: new Promise(() => undefined), termGraceMs: 5, forceExitMs: 5 },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: [] }),
          signal: () => undefined,
        },
        ...clock,
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(failure).toMatchObject({ rootPid: 501, rootExited: false, captureComplete: false });
  });

  it("fails closed when forced termination cannot prove process-tree exit", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 302, command: "stuck-provider" }],
      captureComplete: true,
    };
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      { rootPid: 301, rootExited: new Promise(() => undefined), termGraceMs: 5, forceExitMs: 5 },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => ({ verified: true, survivors: tree.descendants }),
          signal: () => undefined,
        },
        ...clock,
      },
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderProcessExitUnprovenError);
    expect(failure).toMatchObject({
      name: "ProviderProcessExitUnprovenError",
      rootPid: 301,
      rootExited: false,
      remainingDescendantPids: [302],
    });
  });

  it("does not scan descendants before the root proves exit", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 602, command: "stuck-provider" }],
      captureComplete: true,
    };
    let inspectCalls = 0;
    const clock = deterministicClock();

    const failure = await teardownProviderProcessTree(
      {
        rootPid: 601,
        rootExited: new Promise(() => undefined),
        termGraceMs: 500,
        forceExitMs: 500,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => {
            inspectCalls += 1;
            return { verified: true, survivors: tree.descendants };
          },
          signal: () => undefined,
        },
        ...clock,
      },
    ).catch((error: unknown) => error);

    expect(inspectCalls).toBe(0);
    expect(failure).toMatchObject({ remainingDescendantPids: [602] });
  });

  it("throttles descendant scans instead of running one per poll", async () => {
    const tree: CapturedProcessTree = {
      descendants: [{ pid: 702, command: "provider-worker" }],
      captureComplete: true,
    };
    let inspectCalls = 0;
    let sleepCalls = 0;
    let resolveRootExit: (() => void) | undefined;
    const rootExited = new Promise<void>((resolve) => {
      resolveRootExit = resolve;
    });
    let now = 0;

    await teardownProviderProcessTree(
      {
        rootPid: 701,
        rootExited,
        termGraceMs: 1_000,
        forceExitMs: 1_000,
        pollMs: 25,
        inspectIntervalMs: 250,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => {
            inspectCalls += 1;
            return { verified: true, survivors: tree.descendants };
          },
          signal: ({ signal }) => {
            if (signal === "SIGTERM") resolveRootExit?.();
          },
        },
        now: () => now,
        sleep: async (milliseconds: number) => {
          sleepCalls += 1;
          now += milliseconds;
        },
      },
    ).catch(() => undefined);

    expect(sleepCalls).toBeGreaterThan(60);
    expect(inspectCalls).toBeLessThanOrEqual(sleepCalls / 4);
  });

  it("rechecks descendants after the final wait before reporting failure", async () => {
    const descendant = { pid: 902, command: "provider-worker" };
    const tree: CapturedProcessTree = {
      descendants: [descendant],
      captureComplete: true,
    };
    let descendantRunning = true;
    const signals: TerminalKillSignal[] = [];
    const inspectionTimeouts: number[] = [];
    let now = 0;

    await expect(
      teardownProviderProcessTree(
        {
          rootPid: 901,
          rootExited: Promise.resolve(),
          termGraceMs: 5,
          forceExitMs: 5,
          pollMs: 5,
        },
        {
          processTreeKiller: {
            capture: () => tree,
            signal: ({ signal }) => signals.push(signal),
          },
          inspectProcessTree: async (_tree, timeoutMs) => {
            inspectionTimeouts.push(timeoutMs);
            return {
              verified: true,
              survivors: descendantRunning ? [descendant] : [],
            };
          },
          now: () => now,
          sleep: async (milliseconds) => {
            descendantRunning = false;
            now += milliseconds;
          },
        },
      ),
    ).resolves.toEqual({ escalated: false, signalErrors: [], capturedBeforeRootExit: false });
    expect(signals).toEqual(["SIGTERM"]);
    expect(inspectionTimeouts).toEqual([5, 2_000]);
  });

  it("preserves the last verified survivors when the final recheck is unverified", async () => {
    const descendant = { pid: 912, command: "provider-worker" };
    const tree: CapturedProcessTree = {
      descendants: [descendant],
      captureComplete: true,
    };
    let inspectCalls = 0;
    let now = 0;

    const failure = await teardownProviderProcessTree(
      {
        rootPid: 911,
        rootExited: Promise.resolve(),
        termGraceMs: 5,
        forceExitMs: 5,
        pollMs: 5,
      },
      {
        processTreeKiller: {
          capture: () => tree,
          inspect: () => {
            inspectCalls += 1;
            return inspectCalls % 2 === 1
              ? { verified: true, survivors: [descendant] }
              : { verified: false, survivors: [] };
          },
          signal: () => undefined,
        },
        now: () => now,
        sleep: async (milliseconds) => {
          now += milliseconds;
        },
      },
    ).catch((error: unknown) => error);

    expect(failure).toMatchObject({ remainingDescendantPids: [912] });
  });
});
