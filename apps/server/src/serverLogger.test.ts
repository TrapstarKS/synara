import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Exit, Layer, Logger, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerConfig } from "./config";
import {
  guardConsoleOutput,
  makeOnDemandFileLogger,
  makeSafeLogger,
  ServerLoggerLive,
} from "./serverLogger";

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const tempRoots: string[] = [];

function makeHome(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "synara-server-logger-"));
  tempRoots.push(root);
  return root;
}

function runLogger(home: string, effect: Effect.Effect<void>): Promise<void> {
  const configLayer = ServerConfig.layerTest(process.cwd(), home).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Effect.runPromise(
    effect.pipe(Effect.provide(ServerLoggerLive), Effect.provide(configLayer)),
  );
}

beforeEach(() => {
  vi.spyOn(Logger.defaultLogger, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("ServerLoggerLive", () => {
  it("keeps simple formatting, console logging and flushes pending records on close", async () => {
    const home = makeHome();
    await runLogger(
      home,
      Effect.logInfo("server lifecycle message").pipe(
        Effect.annotateLogs({ scope: "server-logger-test" }),
      ),
    );

    const logPath = path.join(home, "userdata", "logs", "server.log");
    const contents = fs.readFileSync(logPath, "utf8");
    expect(contents).toMatch(/^timestamp=\S+ level=Info fiber=#\d+ /);
    expect(contents).toContain('message="\\"server lifecycle message\\""');
    expect(contents).toContain('scope="\\"server-logger-test\\""\n');
    expect(Logger.defaultLogger.log).toHaveBeenCalledTimes(1);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.dirname(logPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
    }
  });

  it("rotates a full file, retains three backups and leaves other logs untouched", async () => {
    const home = makeHome();
    const logsDir = path.join(home, "userdata", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const logPath = path.join(logsDir, "server.log");
    fs.writeFileSync(logPath, Buffer.alloc(MAX_LOG_BYTES, "a"));
    fs.writeFileSync(`${logPath}.1`, "recent");
    fs.writeFileSync(`${logPath}.2`, "older");
    fs.writeFileSync(`${logPath}.3`, "oldest");
    fs.writeFileSync(`${logPath}.4`, "stale");
    fs.writeFileSync(path.join(logsDir, "provider.log"), "provider");
    fs.writeFileSync(`${logPath}.notes`, "notes");

    await runLogger(home, Effect.logInfo("new record"));

    expect(fs.readFileSync(logPath, "utf8")).toContain('message="\\"new record\\""');
    expect(fs.statSync(`${logPath}.1`).size).toBe(MAX_LOG_BYTES);
    expect(fs.readFileSync(`${logPath}.2`, "utf8")).toBe("recent");
    expect(fs.readFileSync(`${logPath}.3`, "utf8")).toBe("older");
    expect(fs.existsSync(`${logPath}.4`)).toBe(false);
    expect(fs.readFileSync(path.join(logsDir, "provider.log"), "utf8")).toBe("provider");
    expect(fs.readFileSync(`${logPath}.notes`, "utf8")).toBe("notes");

    for (const suffix of ["", ".1", ".2", ".3"]) {
      const stat = fs.statSync(`${logPath}${suffix}`);
      expect(stat.size).toBeLessThanOrEqual(MAX_LOG_BYTES);
      if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o600);
    }
  });

  it("bounds new oversized records without dropping their bytes", async () => {
    const home = makeHome();
    const message = `oversized ${"x".repeat(MAX_LOG_BYTES)}`;
    await runLogger(home, Effect.logInfo(message));

    const logPath = path.join(home, "userdata", "logs", "server.log");
    expect(fs.statSync(`${logPath}.1`).size).toBe(MAX_LOG_BYTES);
    expect(fs.statSync(logPath).size).toBeLessThanOrEqual(MAX_LOG_BYTES);
    const contents = fs.readFileSync(`${logPath}.1`, "utf8") + fs.readFileSync(logPath, "utf8");
    expect(contents.includes(`message=${JSON.stringify(JSON.stringify(message))}`)).toBe(true);
    expect(contents.endsWith("\n")).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);
      expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
    }
  });

  it("preserves an existing oversized legacy log when it rotates", async () => {
    const home = makeHome();
    const logsDir = path.join(home, "userdata", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const logPath = path.join(logsDir, "server.log");
    fs.writeFileSync(logPath, Buffer.alloc(MAX_LOG_BYTES + 1, "a"));

    await runLogger(home, Effect.logInfo("new record"));

    expect(fs.statSync(`${logPath}.1`).size).toBe(MAX_LOG_BYTES + 1);
    expect(fs.readFileSync(logPath, "utf8")).toContain('message="\\"new record\\""');
  });
});

describe("makeOnDemandFileLogger", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arms no timer while idle and disarms after flushing a batch", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "synara-server-logger-"));
    tempDirs.push(tempDir);
    const logPath = path.join(tempDir, "server.log");

    const scope = await Effect.runPromise(Scope.make());
    const fileLogger = await Effect.runPromise(
      makeOnDemandFileLogger(logPath, { batchWindowMs: 1_000 }).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provide(NodeFileSystem.layer),
      ),
    );
    const loggerLayer = Logger.layer([fileLogger], { mergeWithExisting: false });

    // Idle: no timer is armed at startup or across extended idle windows.
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(setTimeoutSpy).not.toHaveBeenCalled();

    // Writing multiple log lines arms a single one-shot flush timer.
    await Effect.runPromise(
      Effect.logInfo("first line").pipe(
        Effect.andThen(Effect.logWarning("second line")),
        Effect.provide(loggerLayer),
      ),
    );
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    // Once flushed, no further timer is scheduled while idle.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    // Buffered lines flush synchronously on scope close even before the batch window elapses.
    await Effect.runPromise(Effect.logError("final line").pipe(Effect.provide(loggerLayer)));
    expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
    await Effect.runPromise(Scope.close(scope, Exit.void));

    const content = fs.readFileSync(logPath, "utf8");
    expect(content).toContain("first line");
    expect(content).toContain("second line");
    expect(content).toContain("final line");
  });

  it("keeps logging when a sink throws a RangeError while formatting a deep cause", () => {
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const throwing = Logger.make<unknown, void>(() => {
        throw new RangeError("Maximum call stack size exceeded");
      });
      const safe = makeSafeLogger(throwing);
      const cyclic: Record<string, unknown> = { message: "cause" };
      cyclic.self = cyclic;
      const logOptions = {
        logLevel: "Warn",
        message: ["provider failed", cyclic],
        date: new Date(),
        annotations: {},
        spans: {},
        fiberId: undefined,
      } as unknown as Parameters<typeof throwing.log>[0];
      expect(() => safe.log(logOptions)).not.toThrow();
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(writes[0]).toContain("provider failed");
    } finally {
      stderr.mockRestore();
    }
  });

  it("truncates an oversized fallback record instead of writing it whole", () => {
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const safe = makeSafeLogger(
        Logger.make<unknown, void>(() => {
          throw new RangeError("Maximum call stack size exceeded");
        }),
      );
      const huge = "y".repeat(50_000);
      expect(() =>
        safe.log({
          logLevel: "Warn",
          message: [huge],
          date: new Date(),
          annotations: {},
          spans: {},
          fiberId: undefined,
        } as unknown as Parameters<typeof safe.log>[0]),
      ).not.toThrow();
      expect(writes[0]!.length).toBeLessThan(10_000);
      expect(writes[0]).toContain("[unformattable log record] yyy");
      expect(writes[0]).toContain("...[truncated]");
      // The caller's frames name the call site that produced the record.
      expect(writes[0]).toContain("caller: ");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("guardConsoleOutput", () => {
  it("turns a console call whose formatting throws into a plain stderr record", () => {
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    const printed: unknown[][] = [];
    const target = {
      log: (...args: unknown[]) => {
        if (args.some((arg) => typeof arg === "object")) {
          throw new RangeError("Maximum call stack size exceeded");
        }
        printed.push(args);
      },
      error: () => {
        throw new RangeError("Maximum call stack size exceeded");
      },
    } as unknown as Console;
    try {
      guardConsoleOutput(target);
      guardConsoleOutput(target);
      target.log("plain line");
      expect(() =>
        target.log("[12:00:00] WARN (#1): usage-limit recovery", { deep: {} }),
      ).not.toThrow();
      expect(() => target.error("fiber failure")).not.toThrow();
      expect(printed).toEqual([["plain line"]]);
      expect(writes).toHaveLength(2);
      expect(writes[0]).toContain(
        "LOG [unformattable log record] [12:00:00] WARN (#1): usage-limit recovery",
      );
      expect(writes[0]).toContain("caller: ");
      expect(writes[1]).toContain("ERROR [unformattable log record] fiber failure");
    } finally {
      stderr.mockRestore();
    }
  });
});
