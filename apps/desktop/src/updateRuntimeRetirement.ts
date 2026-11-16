interface UpdateRuntime {
  readonly stop: () => Promise<void>;
  readonly recover: () => Promise<void>;
}

export function retireUpdateRuntimes(runtimes: readonly UpdateRuntime[]): {
  readonly stopped: Promise<void>;
  readonly recover: () => Promise<void>;
} {
  const stopping = Promise.allSettled(
    runtimes.map((runtime) => Promise.resolve().then(runtime.stop)),
  );
  const stopped = stopping.then((results) => {
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  });
  let recovery: Promise<void> | undefined;
  return {
    stopped,
    recover: () =>
      (recovery ??= stopping.then(async () => {
        const results = await Promise.allSettled(runtimes.map((runtime) => runtime.recover()));
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      })),
  };
}
