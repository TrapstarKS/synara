import { inspect } from "node:util";

import { RotatingFileSink } from "@synara/shared/logging";
import { Effect, Logger } from "effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "./config";
import {
  ensurePrivateDirectorySync,
  ensurePrivateFileSync,
  PRIVATE_FILE_MODE,
} from "./privatePathPermissions";

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_LOG_FILES = 3;
const DEFAULT_SERVER_LOG_BATCH_WINDOW_MS = 1_000;

/**
 * File logger that matches `Logger.toFile` formatting and batching semantics
 * without keeping a perpetual timer/fiber awake while no logs are arriving.
 * Writes go through one open rotating sink: on Windows every reopen is
 * rescanned by Defender, and the file never grows past its rotation limit.
 */
export const makeOnDemandFileLogger = (
  filePath: string,
  options?: {
    readonly batchWindowMs?: number;
    readonly maxBytes?: number;
    readonly maxFiles?: number;
    readonly mode?: number;
  },
) =>
  Effect.gen(function* () {
    const maxBytes = options?.maxBytes ?? MAX_LOG_BYTES;
    const sink = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new RotatingFileSink({
            filePath,
            maxBytes,
            maxFiles: options?.maxFiles ?? MAX_LOG_FILES,
            ...(options?.mode !== undefined ? { mode: options.mode } : {}),
            keepFileOpen: true,
          }),
      ),
      (sink) => Effect.sync(() => sink.close()),
    );
    const batchWindowMs = Math.max(0, options?.batchWindowMs ?? DEFAULT_SERVER_LOG_BATCH_WINDOW_MS);

    let pending: string[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const flush = () => {
      if (pending.length === 0) return;
      const batch = pending;
      pending = [];
      for (const message of batch) {
        const buffer = Buffer.from(`${message}\n`);
        // Split oversized records so they cannot bypass the per-file limit.
        for (let offset = 0; offset < buffer.length; offset += maxBytes) {
          sink.write(buffer.subarray(offset, offset + maxBytes));
        }
      }
    };

    // Registered after the sink, so pending records flush before it closes.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        if (flushTimer !== undefined) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        flush();
      }),
    );

    return Logger.make<unknown, void>((logOptions) => {
      if (closed) return;
      pending.push(Logger.formatSimple.log(logOptions));
      if (batchWindowMs === 0) {
        flush();
        return;
      }
      if (flushTimer === undefined) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          flush();
        }, batchWindowMs);
        flushTimer.unref?.();
      }
    });
  });

const MAX_FALLBACK_LOG_CHARS = 2_000;
const MAX_FALLBACK_STACK_CHARS = 6_000;

// Only the record's own strings: formatting its objects is what failed, and the strings
// still name the call site.
const summarizeLogMessage = (message: unknown): string => {
  const parts = Array.isArray(message) ? message : [message];
  const strings = parts.filter((part): part is string => typeof part === "string");
  if (strings.length > 0) return strings.join(" ");
  try {
    return inspect(message, { depth: 1, maxArrayLength: 5, maxStringLength: 500 });
  } catch {
    return "(no text)";
  }
};

const CALLER_STACK_FRAMES = 80;

// Where the failing record came from. A stack overflow while formatting means the caller's
// stack was already nearly exhausted, so the frames above this one name the recursion that
// exhausted it. Repeated frames are collapsed so the record stays short.
const callerStackSummary = (): string => {
  const previousLimit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = CALLER_STACK_FRAMES;
    const frames = (new Error().stack ?? "").split("\n").slice(2);
    const collapsed: string[] = [];
    for (const frame of frames) {
      const line = frame.trim();
      const last = collapsed.at(-1);
      if (last !== undefined && last.replace(/ \(x\d+\)$/, "") === line) {
        const count = Number(/ \(x(\d+)\)$/.exec(last)?.[1] ?? "1") + 1;
        collapsed[collapsed.length - 1] = `${line} (x${count})`;
      } else {
        collapsed.push(line);
      }
    }
    return collapsed.length > 0 ? `\n  caller: ${collapsed.join("\n  caller: ")}` : "";
  } catch {
    return "";
  } finally {
    Error.stackTraceLimit = previousLimit;
  }
};

// Writes one plain-text record for a log call whose formatting threw. Never throws.
const writeUnformattableRecord = (level: string, message: unknown): void => {
  try {
    const summary = summarizeLogMessage(message);
    const text = `${new Date().toISOString()} ${level} [unformattable log record] ${
      summary.length > MAX_FALLBACK_LOG_CHARS
        ? `${summary.slice(0, MAX_FALLBACK_LOG_CHARS)}...[truncated]`
        : summary
    }`;
    const stack = callerStackSummary();
    const truncated = `${text}${stack.length > MAX_FALLBACK_STACK_CHARS ? `${stack.slice(0, MAX_FALLBACK_STACK_CHARS)}...[truncated]` : stack}`;
    process.stderr.write(`${truncated}\n`);
  } catch {
    // Logging must never take the process down; drop the record.
  }
};

/**
 * Logger.defaultLogger writes through console.log, which formats the whole
 * message tree synchronously. A deep or cyclic Cause (for example a SchemaError
 * whose issue tree nests) then throws RangeError, and that throw escapes the
 * logger and kills the server process. Each logger is guarded so a formatting
 * failure degrades to a truncated plain-text record instead.
 */
export const makeSafeLogger = (
  logger: Logger.Logger<unknown, void>,
): Logger.Logger<unknown, void> =>
  Logger.make<unknown, void>((logOptions) => {
    try {
      logger.log(logOptions);
    } catch {
      writeUnformattableRecord(String(logOptions.logLevel), logOptions.message);
    }
  });

const GUARDED_CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;
const consoleGuarded = Symbol.for("synara.server.consoleGuarded");

/**
 * The same guard for the process console. A fiber started with `Effect.runFork` /
 * `runPromise` outside the server runtime logs through Effect's unguarded default logger,
 * straight into console.log, and so does any direct console call. When the caller's stack
 * is nearly exhausted, formatting the record throws RangeError and the throw escaped and
 * ended the server (seen on macOS and Windows, 1.0.62–1.0.64). Installed once at startup.
 */
export const guardConsoleOutput = (target: Console = console): void => {
  const marked = target as Console & { [consoleGuarded]?: true };
  if (marked[consoleGuarded]) return;
  for (const method of GUARDED_CONSOLE_METHODS) {
    const original = target[method];
    if (typeof original !== "function") continue;
    target[method] = function guardedConsoleMethod(this: unknown, ...args: unknown[]) {
      try {
        Reflect.apply(original, target, args);
      } catch {
        writeUnformattableRecord(method.toUpperCase(), args);
      }
    };
  }
  marked[consoleGuarded] = true;
};

export const ServerLoggerLive = Effect.gen(function* () {
  const { logsDir, serverLogPath } = yield* ServerConfig;

  yield* Effect.sync(() => {
    ensurePrivateDirectorySync(logsDir);
    ensurePrivateFileSync(serverLogPath);
  });

  const fileLogger = yield* makeOnDemandFileLogger(serverLogPath, { mode: PRIVATE_FILE_MODE });

  return Logger.layer([makeSafeLogger(Logger.defaultLogger), makeSafeLogger(fileLogger)], {
    mergeWithExisting: false,
  });
}).pipe(Layer.unwrap);
