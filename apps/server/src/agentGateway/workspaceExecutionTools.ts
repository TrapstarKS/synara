import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import * as Path from "node:path";
import { Cause, Effect } from "effect";
import type { WorkspaceEntriesShape } from "../workspace/Services/WorkspaceEntries";
import type { WorkspaceFileSystemShape } from "../workspace/Services/WorkspaceFileSystem";
import { resolveRealPathWithinRoot } from "../workspace/realPathContainment";
import { runReadOnlyScript, workspaceArgumentHints } from "./executeScript";
import { mcpToolResultJson } from "./protocol";
import { errorText } from "./toolInput";
import {
  GatewayToolError,
  gatewayToolErrorResult,
  READ_ONLY_TOOL_ANNOTATIONS,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime";

const RETENTION_MS = 60 * 60 * 1_000;
const STORE_MAX_BYTES = 32 * 1024 * 1024;
const STORE_MAX_ENTRIES = 32;
const INLINE_MAX_CHARS = 12_000;
const READ_MAX_BYTES = 256 * 1024;

interface Operation {
  id: number;
  tool: "search" | "read";
  result?: unknown;
  error?: string;
  warning?: string;
}

interface ExecutionRecord {
  executionId: string;
  threadId: string;
  root: string;
  expiresAt: number;
  result?: unknown;
  error?: string;
  operations: Operation[];
}

/** A bounded, private cache. Nothing is written to the project's files or transcript. */
export class WorkspaceExecutionResults {
  private readonly entries = new Map<string, { record: ExecutionRecord; bytes: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  private prune() {
    for (const [id, entry] of this.entries) {
      if (entry.record.expiresAt <= this.now()) this.entries.delete(id);
    }
    let bytes = [...this.entries.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    while (this.entries.size > STORE_MAX_ENTRIES || bytes > STORE_MAX_BYTES) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      bytes -= oldest[1].bytes;
      this.entries.delete(oldest[0]);
    }
  }

  put(record: ExecutionRecord) {
    const serialized = JSON.stringify(record);
    this.entries.set(record.executionId, {
      record: JSON.parse(serialized) as ExecutionRecord,
      bytes: Buffer.byteLength(serialized),
    });
    this.prune();
  }

  get(id: string, threadId: string, root: string): ExecutionRecord | undefined {
    this.prune();
    const record = this.entries.get(id)?.record;
    return record?.threadId === threadId && record.root === root ? record : undefined;
  }
}

/** Also applied to canonical targets, so an ordinary-looking symlink cannot bypass it. */
export function isExecutionPathAllowed(value: string): boolean {
  const parts = value.replaceAll("\\", "/").toLowerCase().split("/");
  return (
    !Path.isAbsolute(value) &&
    !/^[a-z]:/i.test(value) &&
    !value.includes(":") &&
    !value.includes("\0") &&
    !parts.some(
      (part) =>
        part === ".." ||
        [".git", ".synara", ".claude", ".ssh", ".aws", ".gnupg"].includes(part) ||
        part === ".env" ||
        part.startsWith(".env.") ||
        /\.(pem|key|p12|pfx)$/.test(part),
    )
  );
}

function operationArgs(tool: Operation["tool"], value: unknown): Record<string, unknown> {
  if (typeof value === "string") return tool === "read" ? { path: value } : { query: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(workspaceArgumentHints[tool]);
  }
  return value as Record<string, unknown>;
}

function integer(args: Record<string, unknown>, key: string, fallback: number, max: number) {
  const value = args[key] ?? fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${key} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function onlyKeys(args: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(args).some((key) => !allowed.includes(key))) {
    throw new Error(`Only these arguments are supported: ${allowed.join(", ")}.`);
  }
}

export interface WorkspaceExecutionToolsInput {
  readonly entries: Pick<WorkspaceEntriesShape, "searchContent">;
  readonly files: Pick<WorkspaceFileSystemShape, "readFile">;
  /** Rechecks the live thread's mode and resolves its own execution workspace. */
  readonly resolveWorkspace: (context: ToolContext) => Effect.Effect<string, unknown>;
  /** Claude's live read-policy boundary. Missing/denied never falls back to host reads. */
  readonly nativeRead?: (
    context: ToolContext,
    path: string,
    maxBytes: number,
  ) => Effect.Effect<
    {
      readonly contents: string;
      readonly absPath: string;
      readonly truncated?: boolean;
    } | null,
    unknown
  >;
  readonly audit: (
    context: ToolContext,
    detail: { executionId: string; status: string; operations: number; elapsedMs: number },
  ) => Effect.Effect<void>;
  readonly results?: WorkspaceExecutionResults;
}

export function makeWorkspaceExecutionTools(input: WorkspaceExecutionToolsInput): ToolEntry[] {
  const results = input.results ?? new WorkspaceExecutionResults();
  let activeExecutions = 0;
  const resolve = (context: ToolContext) =>
    Effect.gen(function* () {
      if (context.remoteCaller) {
        return yield* Effect.fail(
          new Error("Workspace execution is local to the provider's host."),
        );
      }
      yield* context.assertCallerTurnActive();
      const root = yield* input.resolveWorkspace(context);
      return yield* Effect.tryPromise({ try: () => realpath(root), catch: (cause) => cause });
    });

  const execute: ToolEntry = {
    requiredCapability: "workspace:read",
    requiresActiveTurn: true,
    definition: {
      name: "synara_execute",
      description: [
        "Code mode for workspace reads: one call runs a JS body that does many searches and reads, and only its return value reaches your context. Prefer it over sequential Read/Grep when you need 3+ related reads or searches, a search whose matches you would filter before reading, or several independent reads (Promise.all).",
        "Return just the findings (matching lines, counts, short excerpts), never whole files you will not use.",
        "tools.search(query or {query,limit?}) finds literal text (2–256 chars, up to 100 matches): {matches:[{path,lineNumber,lineText}],truncated}.",
        "tools.read(path or {path,startLine?,endLine?,maxBytes?}) reads workspace-relative text: {path,contents,startLine,endLine,truncated}. Lines start at 1; default 64 KiB, max 256 KiB.",
        "Each helper takes one argument. Isolated JS, 32 operations, 15s. Check truncated; retrieve bounded originals with synara_read_execution.",
      ].join("\n"),
      inputSchema: {
        type: "object",
        properties: {
          code: {
            type: "string",
            minLength: 1,
            maxLength: 16_384,
            description:
              "Async JS body; its return value is the tool result. Example: const {matches} = await tools.search('TODO'); const files = [...new Set(matches.map(m => m.path))].filter(p => !p.endsWith('.test.ts')).sort(); return await Promise.all(files.map(async path => ({path, head: (await tools.read({path,startLine:1,endLine:20})).contents})))",
          },
        },
        required: ["code"],
        additionalProperties: false,
      },
      annotations: { ...READ_ONLY_TOOL_ANNOTATIONS, title: "Batch workspace reads" },
      _meta: { "anthropic/alwaysLoad": true },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        onlyKeys(args, ["code"]);
        if (typeof args.code !== "string" || args.code.length === 0 || args.code.length > 16_384) {
          throw new Error("code must contain 1–16384 characters.");
        }
        const root = yield* resolve(context);
        const startedAt = Date.now();
        const record: ExecutionRecord = {
          executionId: randomUUID(),
          threadId: context.callerThreadId,
          root,
          expiresAt: startedAt + RETENTION_MS,
          operations: [],
        };
        const check = () =>
          resolve(context).pipe(
            Effect.flatMap((current) =>
              current === root
                ? Effect.void
                : Effect.fail(new Error("Thread workspace changed during execution.")),
            ),
          );
        const readText = async (path: string, maxBytes: number, signal: AbortSignal) => {
          signal.throwIfAborted();
          await Effect.runPromise(check(), { signal });
          if (!isExecutionPathAllowed(path))
            throw new Error("File is outside the workspace or protected.");
          const canonical = await resolveRealPathWithinRoot(root, Path.resolve(root, path));
          if (!canonical || !isExecutionPathAllowed(Path.relative(root, canonical))) {
            throw new Error("File is outside the workspace or protected.");
          }
          if (context.callerProvider === "claudeAgent") {
            const native = input.nativeRead
              ? await Effect.runPromise(input.nativeRead(context, canonical, maxBytes), { signal })
              : null;
            if (!native)
              throw new Error(
                "Claude's native read denied this file or is unavailable. Use native tools.",
              );
            const actual = await resolveRealPathWithinRoot(root, native.absPath);
            if (actual !== canonical) throw new Error("Native read returned a different file.");
            return { contents: native.contents, truncated: native.truncated === true };
          }
          const file = await Effect.runPromise(
            input.files.readFile({
              cwd: root,
              relativePath: Path.relative(root, canonical),
              maxBytes,
            }),
            { signal },
          );
          const after = await resolveRealPathWithinRoot(root, canonical);
          if (after !== canonical) throw new Error("File target changed during reading.");
          return file;
        };
        let status = "cancelled";
        let drainage: Promise<void> = Promise.resolve();
        const run = Effect.tryPromise({
          try: (signal) => {
            const execution = runReadOnlyScript({
              code: args.code as string,
              signal,
              call: async (name, value, callSignal) => {
                const operation: Operation = { id: record.operations.length + 1, tool: name };
                record.operations.push(operation);
                try {
                  callSignal.throwIfAborted();
                  await Effect.runPromise(check(), { signal: callSignal });
                  const params = operationArgs(name, value);
                  if (name === "search") {
                    onlyKeys(params, ["query", "limit"]);
                    if (
                      typeof params.query !== "string" ||
                      params.query.trim().length < 2 ||
                      params.query.length > 256
                    ) {
                      throw new Error("query must contain 2–256 characters.");
                    }
                    const found = await Effect.runPromise(
                      input.entries.searchContent(
                        {
                          cwd: root,
                          query: params.query.trim(),
                          limit: integer(params, "limit", 50, 100),
                        },
                        { signal: callSignal, allowFile: isExecutionPathAllowed },
                      ),
                      { signal: callSignal },
                    );
                    if (context.callerProvider !== "claudeAgent") {
                      operation.result = found;
                    } else {
                      const matches: Array<(typeof found.matches)[number]> = [];
                      let truncated = found.truncated;
                      let currentPath = "";
                      let lines: string[] = [];
                      for (const match of found.matches) {
                        if (match.path !== currentPath) {
                          currentPath = match.path;
                          lines = [];
                          try {
                            const native = await readText(match.path, READ_MAX_BYTES, callSignal);
                            lines = native.contents.split(/\r\n|\n|\r/);
                            truncated ||= native.truncated;
                          } catch {
                            callSignal.throwIfAborted();
                            truncated = true;
                            operation.warning =
                              "Some search candidates were denied or unavailable through Claude's native read policy.";
                          }
                        }
                        const line = lines[match.lineNumber - 1];
                        if (line?.toLowerCase().includes(params.query.trim().toLowerCase())) {
                          matches.push({ ...match, lineText: line.trimEnd().slice(0, 1024) });
                        } else truncated = true;
                      }
                      operation.result = { matches, truncated };
                    }
                  } else {
                    onlyKeys(params, ["path", "startLine", "endLine", "maxBytes"]);
                    if (
                      typeof params.path !== "string" ||
                      !params.path.trim() ||
                      !isExecutionPathAllowed(params.path)
                    ) {
                      throw new Error("path must be an allowed workspace-relative file.");
                    }
                    const startLine = integer(params, "startLine", 1, 10_000_000);
                    const endLine = integer(params, "endLine", 10_000_000, 10_000_000);
                    if (endLine < startLine) throw new Error("endLine must be >= startLine.");
                    const file = await readText(
                      params.path,
                      integer(params, "maxBytes", 65_536, READ_MAX_BYTES),
                      callSignal,
                    );
                    const lines = file.contents.split(/\r\n|\n|\r/);
                    operation.result = {
                      path: params.path,
                      contents: lines.slice(startLine - 1, endLine).join("\n"),
                      startLine,
                      endLine: Math.min(endLine, lines.length),
                      truncated: file.truncated || startLine > 1 || endLine < lines.length,
                    };
                  }
                  callSignal.throwIfAborted();
                  await Effect.runPromise(check(), { signal: callSignal });
                  return operation.result;
                } catch (cause) {
                  operation.error = errorText(cause).slice(0, 1_000);
                  delete operation.result;
                  throw new Error(operation.error, { cause });
                }
              },
            });
            drainage = execution.then(
              () => undefined,
              () => undefined,
            );
            return execution;
          },
          catch: (cause) => cause,
        }).pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              record.result = value;
              status = record.operations.some((operation) => operation.error || operation.warning)
                ? "partial"
                : "completed";
            }),
          ),
          Effect.catch((cause) =>
            Effect.sync(() => {
              record.error = errorText(cause).slice(0, 1_000);
              status = "failed";
            }),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => drainage);
              if (status === "cancelled") record.error = "Execution cancelled.";
              results.put(record);
              yield* input.audit(context, {
                executionId: record.executionId,
                status,
                operations: record.operations.length,
                elapsedMs: Date.now() - startedAt,
              });
            }),
          ),
        );
        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            if (activeExecutions >= 4) {
              throw new Error(
                "Workspace execution is busy. Wait for a pending execution to finish before retrying.",
              );
            }
            activeExecutions++;
          }),
          () => run,
          () =>
            Effect.sync(() => {
              activeExecutions--;
            }),
        );
        yield* check();
        const serialized = JSON.stringify(record.result ?? null);
        const truncated = serialized.length > INLINE_MAX_CHARS;
        return {
          ...mcpToolResultJson({
            executionId: record.executionId,
            ...(record.error
              ? { error: record.error }
              : { result: truncated ? serialized.slice(0, INLINE_MAX_CHARS) : record.result }),
            truncated,
            operations: record.operations.map(({ id, tool, error, warning }) => ({
              id,
              tool,
              ...(error ? { error } : {}),
              ...(warning ? { warning } : {}),
            })),
            retainedUntil: new Date(record.expiresAt).toISOString(),
          }),
          ...(record.error || record.operations.some((operation) => operation.error)
            ? { isError: true }
            : {}),
        };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.succeed(
                gatewayToolErrorResult(
                  new GatewayToolError("workspace_execution_failed", errorText(cause)),
                ),
              ),
        ),
      ),
  };

  const read: ToolEntry = {
    requiredCapability: "workspace:read",
    requiresActiveTurn: true,
    definition: {
      name: "synara_read_execution",
      description:
        "Retrieve an original result from synara_execute in this thread/workspace. Omit operationId for the script's returned value, or choose an operation ID for that search/read's original result/error. Returns JSON text in character chunks, totalChars and nextOffset (null when done). Retained at most 1 hour; eviction/restart can remove it. No rerun or model call.",
      inputSchema: {
        type: "object",
        properties: {
          executionId: { type: "string" },
          operationId: { type: "integer", minimum: 1, maximum: 32 },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 32_000 },
        },
        required: ["executionId"],
        additionalProperties: false,
      },
      annotations: { ...READ_ONLY_TOOL_ANNOTATIONS, title: "Read batch result" },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        onlyKeys(args, ["executionId", "operationId", "offset", "limit"]);
        const root = yield* resolve(context);
        const record =
          typeof args.executionId === "string"
            ? results.get(args.executionId, context.callerThreadId, root)
            : undefined;
        if (!record)
          throw new Error(
            "Execution is unavailable, expired, or belongs to another thread/workspace.",
          );
        const operationId =
          args.operationId === undefined ? undefined : integer(args, "operationId", 1, 32);
        const operation =
          operationId === undefined
            ? undefined
            : record.operations.find((entry) => entry.id === operationId);
        if (operationId !== undefined && !operation) throw new Error("Operation not found.");
        const text = JSON.stringify(operation ?? { result: record.result, error: record.error });
        const offset = args.offset ?? 0;
        if (
          typeof offset !== "number" ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset > text.length
        )
          throw new Error("offset is outside the result.");
        const limit = integer(args, "limit", 8_000, 32_000);
        return mcpToolResultJson({
          executionId: record.executionId,
          text: text.slice(offset, offset + limit),
          totalChars: text.length,
          nextOffset: offset + limit < text.length ? offset + limit : null,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.succeed(
                gatewayToolErrorResult(
                  new GatewayToolError("workspace_execution_unavailable", errorText(cause)),
                ),
              ),
        ),
      ),
  };
  return [execute, read];
}
