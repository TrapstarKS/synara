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

export const ServerLoggerLive = Effect.gen(function* () {
  const { logsDir, serverLogPath } = yield* ServerConfig;

  yield* Effect.sync(() => {
    ensurePrivateDirectorySync(logsDir);
    ensurePrivateFileSync(serverLogPath);
  });

  const fileLogger = yield* makeOnDemandFileLogger(serverLogPath, { mode: PRIVATE_FILE_MODE });

  return Logger.layer([Logger.defaultLogger, fileLogger], {
    mergeWithExisting: false,
  });
}).pipe(Layer.unwrap);
