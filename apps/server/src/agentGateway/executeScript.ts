import { readFile } from "node:fs/promises";

import { JSException, QuickJS, type Deferred, type JSValueHandle } from "quickjs-wasi";

const MAX_CODE_BYTES = 16 * 1024;
const MAX_CALLS = 32;
const MAX_ACTIVE_CALLS = 4;
const MAX_MEMORY_BYTES = 32 * 1024 * 1024;
const MAX_WALL_TIME_MS = 15_000;
const MAX_CPU_SLICE_MS = 100;
const MAX_GUEST_RESULT_BYTES = 1024 * 1024;
const MAX_TOOL_ARGUMENT_BYTES = 8 * 1024;
const MAX_BRIDGE_BYTES = 4 * 1024 * 1024;
const MAX_UNHANDLED_REJECTIONS = 64;
const MAX_ERROR_MESSAGE_CHARS = 1024;

type ReadToolName = "search" | "read";

export const workspaceArgumentHints = {
  read: 'Inside code, pass one argument: tools.read("src/file.ts") or tools.read({path:"src/file.ts", startLine:1, endLine:20}).',
  search:
    'Inside code, pass one argument: tools.search("text") or tools.search({query:"text", limit:10}).',
} as const;

export class ReadOnlyScriptError extends Error {
  override readonly name = "ReadOnlyScriptError";
}

export interface RunReadOnlyScriptInput {
  readonly code: string;
  readonly signal: AbortSignal;
  readonly call: (name: ReadToolName, args: unknown, signal: AbortSignal) => Promise<unknown>;
}

interface PendingCall {
  readonly name: ReadToolName;
  args: unknown;
  readonly deferred: Deferred;
  settled: boolean;
}

let wasmModulePromise: Promise<WebAssembly.Module> | undefined;

function loadWasmModule(): Promise<WebAssembly.Module> {
  wasmModulePromise ??= readFile(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).then(
    (bytes) => WebAssembly.compile(bytes),
  );
  return wasmModulePromise;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error)
    return (error.message || error.name).slice(0, MAX_ERROR_MESSAGE_CHARS);
  if (typeof error === "string") return error.slice(0, MAX_ERROR_MESSAGE_CHARS);
  return "Unknown error";
}

function asScriptError(error: unknown): ReadOnlyScriptError {
  if (error instanceof ReadOnlyScriptError) return error;
  if (error instanceof JSException) {
    const result = new ReadOnlyScriptError(
      (error.message || error.name).slice(0, MAX_ERROR_MESSAGE_CHARS),
      {
        cause: error,
      },
    );
    error.dispose();
    return result;
  }
  return new ReadOnlyScriptError(errorMessage(error), { cause: error });
}

function abortError(reason: unknown): ReadOnlyScriptError {
  const message = errorMessage(reason);
  return new ReadOnlyScriptError(
    message === "Unknown error"
      ? "Script execution was cancelled"
      : `Script execution was cancelled: ${message}`,
    { cause: reason },
  );
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function formatGuestRejection(value: JSValueHandle): string {
  if (value.isString) {
    return value.length > MAX_ERROR_MESSAGE_CHARS
      ? "Script rejected with an oversized error message"
      : value.toString();
  }
  if (value.isError) {
    const message = value.getProp("message");
    try {
      if (!message.isString) return "Script rejected with an error";
      return message.length > MAX_ERROR_MESSAGE_CHARS
        ? "Script rejected with an oversized error message"
        : message.toString();
    } finally {
      message.dispose();
    }
  }
  return "Script rejected with a non-error value";
}

export async function runReadOnlyScript({
  code,
  signal,
  call,
}: RunReadOnlyScriptInput): Promise<unknown> {
  if (typeof code !== "string") throw new ReadOnlyScriptError("Script code must be a string");
  if (byteLength(code) > MAX_CODE_BYTES) {
    throw new ReadOnlyScriptError(`Script code exceeds the ${MAX_CODE_BYTES}-byte limit`);
  }
  if (signal.aborted) throw abortError(signal.reason);

  const controller = new AbortController();
  let terminalError: ReadOnlyScriptError | undefined;
  let resolveAbort!: (error: ReadOnlyScriptError) => void;
  const abortPromise = new Promise<ReadOnlyScriptError>((resolve) => {
    resolveAbort = resolve;
  });
  const requestAbort = (error: ReadOnlyScriptError) => {
    if (terminalError) return;
    terminalError = error;
    if (!controller.signal.aborted) {
      controller.abort(error);
      resolveAbort(error);
    }
  };
  const forwardAbort = () => requestAbort(abortError(signal.reason));
  signal.addEventListener("abort", forwardAbort, { once: true });
  const timeout = setTimeout(
    () =>
      requestAbort(
        new ReadOnlyScriptError(`Script exceeded the ${MAX_WALL_TIME_MS / 1000}-second time limit`),
      ),
    MAX_WALL_TIME_MS,
  );

  let vm: QuickJS | undefined;
  let vmUsable = false;
  let pumpStartedAt: number | undefined;
  let cpuSliceExceeded = false;
  let jsonObject: JSValueHandle | undefined;
  let jsonStringify: JSValueHandle | undefined;
  let jsonParse: JSValueHandle | undefined;
  let errorConstructor: JSValueHandle | undefined;
  let evaluated: JSValueHandle | undefined;
  let scriptValue: JSValueHandle | undefined;
  const toolFunctionHandles: JSValueHandle[] = [];
  const queue: PendingCall[] = [];
  const pendingCalls = new Set<PendingCall>();
  const operationTasks = new Set<Promise<void>>();
  const unhandledRejections = new Map<number, string>();
  let callCount = 0;
  let activeCalls = 0;
  let bridgeBytes = 0;
  let unhandledRejectionCount = 0;

  const waitOrAbort = async <T>(promise: Promise<T>): Promise<T> => {
    const result = await Promise.race([
      promise.then(
        (value) => ({ kind: "value" as const, value }),
        (error: unknown) => ({ kind: "error" as const, error }),
      ),
      abortPromise.then((error) => ({ kind: "abort" as const, error })),
    ]);
    if (result.kind === "abort") throw result.error;
    if (result.kind === "error") throw result.error;
    if (terminalError) throw terminalError;
    return result.value;
  };

  const inCpuSlice = <T>(run: () => T): T => {
    if (pumpStartedAt !== undefined) return run();
    pumpStartedAt = performance.now();
    cpuSliceExceeded = false;
    try {
      const value = run();
      if (cpuSliceExceeded) {
        const cpuError = new ReadOnlyScriptError(
          `JavaScript exceeded the ${MAX_CPU_SLICE_MS} ms CPU limit for one execution slice`,
        );
        requestAbort(cpuError);
        throw cpuError;
      }
      return value;
    } catch (error) {
      if (cpuSliceExceeded && !(error instanceof ReadOnlyScriptError)) {
        const cpuError = new ReadOnlyScriptError(
          `JavaScript exceeded the ${MAX_CPU_SLICE_MS} ms CPU limit for one execution slice`,
          { cause: error },
        );
        requestAbort(cpuError);
        throw cpuError;
      }
      throw error;
    } finally {
      pumpStartedAt = undefined;
    }
  };

  const pumpJobs = (): number => {
    if (!vmUsable || !vm) return 0;
    try {
      return inCpuSlice(() => vm!.executePendingJobs());
    } catch (error) {
      const readable = asScriptError(error);
      requestAbort(readable);
      throw readable;
    }
  };

  const makeGuestError = (message: string): JSValueHandle => {
    if (!vm || !errorConstructor) throw new ReadOnlyScriptError("The script VM is unavailable");
    return vm.withScope((scope) => {
      const messageHandle = vm!.newString(message);
      return scope.escape(
        inCpuSlice(() => vm!.callFunction(errorConstructor!, vm!.undefined, messageHandle)),
      );
    });
  };

  const parseGuestJson = (json: string): JSValueHandle => {
    if (!vm || !jsonObject || !jsonParse)
      throw new ReadOnlyScriptError("The script VM is unavailable");
    return vm.withScope((scope) => {
      const jsonHandle = vm!.newString(json);
      return scope.escape(inCpuSlice(() => vm!.callFunction(jsonParse!, jsonObject!, jsonHandle)));
    });
  };

  const serializeGuestJson = (
    value: JSValueHandle,
    maxBytes: number,
    limitMessage: string,
    invalidMessage: string,
  ): string => {
    if (!vm || !jsonObject || !jsonStringify)
      throw new ReadOnlyScriptError("The script VM is unavailable");
    return vm.withScope(() => {
      const result = inCpuSlice(() => vm!.callFunction(jsonStringify!, jsonObject!, value));
      if (result.isUndefined || !result.isString) {
        result.dispose();
        throw new ReadOnlyScriptError(invalidMessage);
      }
      try {
        if (result.length > maxBytes) throw new ReadOnlyScriptError(limitMessage);
        const json = result.toString();
        if (byteLength(json) > maxBytes) throw new ReadOnlyScriptError(limitMessage);
        return json;
      } finally {
        result.dispose();
      }
    });
  };

  const serializeHostJson = (value: unknown): string => {
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch (error) {
      throw new ReadOnlyScriptError(
        `Tool response is not JSON-serializable: ${errorMessage(error)}`,
        {
          cause: error,
        },
      );
    }
    if (json === undefined) throw new ReadOnlyScriptError("Tool response is not JSON-serializable");
    return json;
  };

  const settleCall = (entry: PendingCall, succeeded: boolean, value: string) => {
    if (entry.settled || !vmUsable || !vm) return;
    entry.settled = true;
    let guestValue: JSValueHandle | undefined;
    try {
      guestValue = succeeded ? parseGuestJson(value) : makeGuestError(value);
      inCpuSlice(() => {
        if (succeeded) entry.deferred.resolve(guestValue!);
        else entry.deferred.reject(guestValue!);
      });
    } catch (error) {
      requestAbort(asScriptError(error));
    } finally {
      guestValue?.dispose();
      pendingCalls.delete(entry);
    }
    if (vmUsable && !terminalError) {
      try {
        pumpJobs();
      } catch {
        // pumpJobs records the fatal VM error and aborts outstanding tool work.
      }
    }
  };

  const startQueuedCalls = () => {
    while (activeCalls < MAX_ACTIVE_CALLS && queue.length > 0) {
      if (terminalError) break;
      const entry = queue.shift()!;
      if (entry.settled) continue;
      activeCalls++;
      const operation = runCall(entry);
      operationTasks.add(operation);
      void operation.then(() => operationTasks.delete(operation));
    }
  };

  const runCall = async (entry: PendingCall): Promise<void> => {
    try {
      let result: unknown;
      try {
        if (terminalError) throw terminalError;
        result = await waitOrAbort(
          Promise.resolve().then(() => {
            if (terminalError) throw terminalError;
            return call(entry.name, entry.args, controller.signal);
          }),
        );
      } catch (error) {
        const readable = asScriptError(error);
        settleCall(entry, false, readable.message);
        return;
      }

      try {
        if (terminalError) throw terminalError;
        const resultJson = serializeHostJson(result);
        const resultBytes = byteLength(resultJson);
        if (bridgeBytes + resultBytes > MAX_BRIDGE_BYTES) {
          throw new ReadOnlyScriptError(
            `Tool bridge data exceeds the ${MAX_BRIDGE_BYTES}-byte limit`,
          );
        }
        bridgeBytes += resultBytes;
        settleCall(entry, true, resultJson);
      } catch (error) {
        const readable = asScriptError(error);
        requestAbort(readable);
        settleCall(entry, false, readable.message);
      }
    } finally {
      activeCalls--;
      if (!terminalError) startQueuedCalls();
    }
  };

  const createToolFunction = (name: ReadToolName): JSValueHandle =>
    vm!.newFunction(`tools_${name}`, (arg, extra) => {
      const deferred = vm!.newPromise();
      const entry: PendingCall = { name, args: null, deferred, settled: false };
      pendingCalls.add(entry);
      callCount++;

      if (terminalError) return deferred.handle;
      if (callCount > MAX_CALLS) {
        requestAbort(new ReadOnlyScriptError(`Script exceeded the ${MAX_CALLS}-call tool limit`));
        return deferred.handle;
      }

      try {
        // A discarded positional option could otherwise widen a requested range or limit.
        if (!arg || (arg.isString && extra !== undefined)) {
          throw new ReadOnlyScriptError(workspaceArgumentHints[name]);
        }
        const argsJson = serializeGuestJson(
          arg,
          MAX_TOOL_ARGUMENT_BYTES,
          `Tool arguments exceed the ${MAX_TOOL_ARGUMENT_BYTES}-byte limit`,
          workspaceArgumentHints[name],
        );
        const argsBytes = byteLength(argsJson);
        if (bridgeBytes + argsBytes > MAX_BRIDGE_BYTES) {
          requestAbort(
            new ReadOnlyScriptError(`Tool bridge data exceeds the ${MAX_BRIDGE_BYTES}-byte limit`),
          );
          return deferred.handle;
        }
        bridgeBytes += argsBytes;
        const args = JSON.parse(argsJson) as unknown;
        entry.args = args;
        queue.push(entry);
        startQueuedCalls();
      } catch (error) {
        requestAbort(
          cpuSliceExceeded
            ? new ReadOnlyScriptError(
                `JavaScript exceeded the ${MAX_CPU_SLICE_MS} ms CPU limit for one execution slice`,
                { cause: error },
              )
            : asScriptError(error),
        );
      }

      return deferred.handle;
    });

  try {
    const wasm = await waitOrAbort(loadWasmModule());
    if (terminalError) throw terminalError;
    vm = await QuickJS.create({
      wasm,
      memoryLimit: MAX_MEMORY_BYTES,
      interruptHandler: () => {
        if (controller.signal.aborted) return true;
        if (pumpStartedAt !== undefined && performance.now() - pumpStartedAt >= MAX_CPU_SLICE_MS) {
          cpuSliceExceeded = true;
          return true;
        }
        return false;
      },
      moduleLoader: {
        normalize: (_baseName: string, specifier: string): string => {
          throw `Module imports are disabled: ${specifier}`;
        },
        load: (moduleName: string): string => {
          throw `Module imports are disabled: ${moduleName}`;
        },
      },
      onUnhandledRejection: (promise: JSValueHandle, reason: JSValueHandle, isHandled: boolean) => {
        const identity = promise.identity;
        if (isHandled) {
          unhandledRejections.delete(identity);
        } else {
          unhandledRejectionCount++;
          if (
            unhandledRejectionCount > MAX_UNHANDLED_REJECTIONS ||
            (!unhandledRejections.has(identity) &&
              unhandledRejections.size >= MAX_UNHANDLED_REJECTIONS)
          ) {
            requestAbort(
              new ReadOnlyScriptError(
                `Script exceeded the ${MAX_UNHANDLED_REJECTIONS}-unhandled-rejection limit`,
              ),
            );
            return;
          }
          unhandledRejections.set(identity, formatGuestRejection(reason));
        }
      },
    });
    vmUsable = true;
    if (terminalError) throw terminalError;

    vm.withScope((scope) => {
      const global = vm!.global;
      jsonObject = scope.escape(global.getProp("JSON"));
      jsonStringify = scope.escape(jsonObject.getProp("stringify"));
      jsonParse = scope.escape(jsonObject.getProp("parse"));
      errorConstructor = scope.escape(global.getProp("Error"));

      const tools = vm!.newObject();
      const search = createToolFunction("search");
      const read = createToolFunction("read");
      toolFunctionHandles.push(scope.escape(search), scope.escape(read));
      vm!.setProp(tools, "search", search);
      vm!.setProp(tools, "read", read);
      vm!.setProp(global, "tools", tools);
    });

    if (terminalError) throw terminalError;
    const source = `(async function () {\n${code}\n})()`;
    evaluated = inCpuSlice(() => vm!.evalCode(source, "<read-only-script>"));
    const scriptPromise = vm.resolvePromise(evaluated);
    pumpJobs();
    const outcome = await waitOrAbort(scriptPromise);
    if ("error" in outcome) {
      const message = inCpuSlice(() => formatGuestRejection(outcome.error));
      outcome.error.dispose();
      throw new ReadOnlyScriptError(message);
    }
    scriptValue = outcome.value;

    while (true) {
      if (terminalError) throw terminalError;
      const jobs = pumpJobs();
      if (operationTasks.size > 0) {
        await waitOrAbort(Promise.all(operationTasks));
        continue;
      }
      if (queue.length > 0 || pendingCalls.size > 0) {
        throw new ReadOnlyScriptError("Script tool calls did not settle");
      }
      if (jobs === 0) break;
    }

    if (unhandledRejections.size > 0) {
      const first = unhandledRejections.values().next().value as string | undefined;
      throw new ReadOnlyScriptError(
        first
          ? `Unhandled script promise rejection: ${first}`
          : "Unhandled script promise rejection",
      );
    }

    if (!scriptValue) throw new ReadOnlyScriptError("Script did not return a result");
    const resultJson = serializeGuestJson(
      scriptValue,
      MAX_GUEST_RESULT_BYTES,
      `Script result exceeds the ${MAX_GUEST_RESULT_BYTES}-byte limit`,
      "Script result must be JSON-serializable",
    );
    return JSON.parse(resultJson) as unknown;
  } catch (error) {
    const readable = terminalError ?? asScriptError(error);
    requestAbort(readable);

    if (vmUsable && vm) {
      for (const entry of pendingCalls) settleCall(entry, false, readable.message);
      try {
        pumpJobs();
      } catch {
        // The original execution failure is more useful to the caller.
      }
    }
    await Promise.allSettled(operationTasks);
    throw readable;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", forwardAbort);
    evaluated?.dispose();
    scriptValue?.dispose();
    for (const handle of toolFunctionHandles) handle.dispose();
    errorConstructor?.dispose();
    jsonParse?.dispose();
    jsonStringify?.dispose();
    jsonObject?.dispose();
    if (vm) vm.dispose();
  }
}
