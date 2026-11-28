import { mkdtemp, mkdir, writeFile, symlink, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Effect, Fiber, Exit } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceLayerLive } from "../workspace/runtimeLayer";
import { WorkspaceEntries } from "../workspace/Services/WorkspaceEntries";
import { WorkspaceFileSystem } from "../workspace/Services/WorkspaceFileSystem";
import { GatewayToolError, type ToolContext } from "./toolRuntime";
import {
  makeWorkspaceExecutionTools,
  WorkspaceExecutionResults,
  type WorkspaceExecutionToolsInput,
} from "./workspaceExecutionTools";
import type { McpToolCallResult } from "./protocol";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const context = (overrides: Partial<ToolContext> = {}): ToolContext => ({
  principal: {
    kind: "provider-session",
    provider: "claudeAgent",
    threadId: "one",
    sessionKey: "session",
    turnId: "turn",
  },
  callerThreadId: "one",
  callerThreadLabel: "Test",
  callerSessionKey: "session",
  callerProvider: "claudeAgent",
  callerCapabilities: new Set(["workspace:read"]),
  callerTurnId: "turn",
  assertCallerTurnActive: () => Effect.void,
  jsonRpcRequestId: 1,
  ...overrides,
});

function json(result: McpToolCallResult): Record<string, any> {
  const content = result.content[0];
  if (content?.type !== "text") throw new Error("Expected text result");
  return JSON.parse(content.text);
}

async function fixture(overrides: Partial<WorkspaceExecutionToolsInput> = {}) {
  const root = await mkdtemp(join(tmpdir(), "synara-execute-")).then((path) => realpath(path));
  dirs.push(root);
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/cache.ts"), "export const cache = 1;\nexport const other = 2;\n");
  const services = await Effect.runPromise(
    Effect.gen(function* () {
      return { entries: yield* WorkspaceEntries, files: yield* WorkspaceFileSystem };
    }).pipe(Effect.provide(WorkspaceLayerLive), Effect.provide(NodeServices.layer)),
  );
  const audit: unknown[] = [];
  const tools = makeWorkspaceExecutionTools({
    ...services,
    nativeRead: (_context, path, maxBytes) =>
      services.files.readFile({ cwd: root, relativePath: relative(root, path), maxBytes }).pipe(
        Effect.map((file) => ({
          contents: file.contents,
          absPath: path,
          truncated: file.truncated,
        })),
      ),
    resolveWorkspace: () => Effect.succeed(root),
    audit: (_context, record) =>
      Effect.sync(() => {
        audit.push(record);
      }),
    ...overrides,
  });
  return {
    root,
    audit,
    services,
    execute: (code: string, ctx = context()) => Effect.runPromise(tools[0]!.handler({ code }, ctx)),
    read: (args: Record<string, unknown>, ctx = context()) =>
      Effect.runPromise(tools[1]!.handler(args, ctx)),
    tools,
  };
}

describe("workspace execution tools", () => {
  it("loads the batch helper and a working example upfront for Claude", async () => {
    const f = await fixture();
    const [execute, retrieve] = f.tools;
    expect(execute!.definition._meta?.["anthropic/alwaysLoad"]).toBe(true);
    expect(retrieve!.definition._meta?.["anthropic/alwaysLoad"]).toBeUndefined();
    const schema = execute!.definition.inputSchema.properties as { code: { description: string } };
    const example = schema.code.description.split("Example: ")[1]!;
    await writeFile(join(f.root, "b.ts"), "TODO second");
    await writeFile(join(f.root, "a.ts"), "TODO first");
    await writeFile(join(f.root, "a.test.ts"), "TODO skipped");
    expect(json(await f.execute(example)).result).toEqual([
      { path: "a.ts", head: "TODO first" },
      { path: "b.ts", head: "TODO second" },
    ]);
  });

  it("accepts string paths and queries through the same bounded operations", async () => {
    const f = await fixture();
    const reply = await f.execute(`
      const found = await tools.search("cache");
      const file = await tools.read(found.matches[0].path);
      return file.contents;
    `);
    expect(reply.isError).toBeUndefined();
    expect(json(reply).result).toContain("export const cache = 1;");
    expect(json(reply).operations).toEqual([
      { id: 1, tool: "search" },
      { id: 2, tool: "read" },
    ]);
    expect((await f.execute("return tools.read('../outside.ts')")).isError).toBe(true);
  });

  it("identifies the inner helper and shows how to correct invalid arguments", async () => {
    const f = await fixture();
    for (const [name, example] of [
      ["read", "tools.read({path:"],
      ["search", "tools.search({query:"],
    ] as const) {
      const output = json(await f.execute(`return tools.${name}([])`));
      expect(output.operations[0].error).toContain(example);
      expect(output.error).toBe(output.operations[0].error);
    }
    const extra = await f.execute("return tools.read('src/cache.ts', {startLine: 2})");
    expect(extra.isError).toBe(true);
    expect(json(extra).error).toContain("tools.read({path:");
  });

  it("honors Claude native denial and never falls back to the filesystem", async () => {
    const f = await fixture({ nativeRead: () => Effect.succeed(null) });
    expect((await f.execute("return await tools.read({path:'src/cache.ts'});")).isError).toBe(true);
    expect((await f.execute("return await tools.read('src/cache.ts');")).isError).toBe(true);
    const search = json(await f.execute("return await tools.search({query:'cache'});"));
    expect(search.result).toEqual({ matches: [], truncated: true });
    expect(search.operations[0].warning).toContain("native read policy");
  });

  it("uses native returned text when it differs from the indexed file", async () => {
    const f = await fixture({
      nativeRead: (_context, path) => Effect.succeed({ absPath: path, contents: "masked content" }),
    });
    const search = json(await f.execute("return await tools.search({query:'cache'});"));
    expect(search.result.matches).toEqual([]);
    expect(
      json(await f.execute("return await tools.read({path:'src/cache.ts'});")).result.contents,
    ).toBe("masked content");
  });

  it("chains real search/read operations and retains originals outside the compact response", async () => {
    const f = await fixture();
    const result = await f.execute(
      "const found = await tools.search({query:'cache'}); const files = await Promise.all(found.matches.map(m=>tools.read({path:m.path,startLine:1,endLine:1}))); return files.map(f=>f.contents);",
    );
    expect(result.isError).toBeUndefined();
    const output = json(result);
    expect(output.result).toEqual(["export const cache = 1;"]);
    expect(output.operations).toEqual([
      { id: 1, tool: "search" },
      { id: 2, tool: "read" },
    ]);
    expect(f.audit).toEqual([expect.objectContaining({ status: "completed", operations: 2 })]);
    const original = json(await f.read({ executionId: output.executionId, operationId: 2 }));
    expect(JSON.parse(original.text).result.truncated).toBe(true);
  });

  it("excludes protected files and their symlinks from both search and read", async () => {
    const f = await fixture();
    await mkdir(join(f.root, ".synara"));
    await writeFile(join(f.root, ".synara/seed-conversation.json"), "classified-codeword");
    await writeFile(join(f.root, ".env"), "classified-codeword");
    await symlink(join(f.root, ".synara/seed-conversation.json"), join(f.root, "innocent.txt"));
    const search = json(
      await f.execute("return await tools.search({query:'classified-codeword'});"),
    );
    expect(search.result.matches).toEqual([]);
    for (const path of [
      ".synara/seed-conversation.json",
      ".env",
      "innocent.txt",
      "../outside.txt",
      "/etc/passwd",
    ]) {
      const result = await f.execute(`return await tools.read({path:${JSON.stringify(path)}});`);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(json(result))).not.toContain("classified-codeword");
    }
  });

  it("does not read outside the workspace through a symlink", async () => {
    const f = await fixture();
    const other = await fixture();
    await symlink(join(other.root, "src/cache.ts"), join(f.root, "outside.txt"));
    expect((await f.execute("return await tools.read({path:'outside.txt'});")).isError).toBe(true);
  });

  it("keeps caught operation failures visible and rejects unsupported input", async () => {
    const f = await fixture();
    const result = await f.execute(
      "try { await tools.read({path:'missing.ts'}); } catch {} return 'continued';",
    );
    expect(result.isError).toBe(true);
    expect(json(result).result).toBe("continued");
    expect(json(result).operations[0].error).toBeTruthy();
    const forbidden = await f.execute("return await tools.search({query:'cache',cwd:'/'});");
    expect(forbidden.isError).toBe(true);
  });

  it("scopes retained results to the thread/workspace and expires them", async () => {
    let now = Date.now();
    let changed = false;
    const f = await fixture({
      results: new WorkspaceExecutionResults(() => now),
      resolveWorkspace: () => Effect.succeed(changed ? "/different" : f.root),
    });
    const output = json(await f.execute("return 'kept';"));
    expect(
      (await f.read({ executionId: output.executionId }, context({ callerThreadId: "two" })))
        .isError,
    ).toBe(true);
    changed = true;
    expect((await f.read({ executionId: output.executionId })).isError).toBe(true);
    changed = false;
    expect(JSON.parse(json(await f.read({ executionId: output.executionId })).text).result).toBe(
      "kept",
    );
    now += 2 * 60 * 60 * 1_000;
    expect((await f.read({ executionId: output.executionId })).isError).toBe(true);
  });

  it("bounds inline output and allows lossless chunk retrieval", async () => {
    const f = await fixture();
    const output = json(await f.execute("return 'x'.repeat(20000);"));
    expect(output.truncated).toBe(true);
    expect(output.result).toHaveLength(12_000);
    let offset: number | null = 0;
    let full = "";
    while (offset !== null) {
      const page = json(await f.read({ executionId: output.executionId, offset, limit: 7000 }));
      full += page.text;
      offset = page.nextOffset;
    }
    expect(JSON.parse(full).result).toBe("x".repeat(20000));
  });

  it("revalidates turn authority before every operation", async () => {
    let checks = 0;
    const f = await fixture();
    const result = await f.execute(
      "await tools.read({path:'src/cache.ts'}); return await tools.read({path:'src/cache.ts'});",
      context({
        assertCallerTurnActive: () =>
          ++checks >= 4
            ? Effect.fail(new GatewayToolError("stale_turn", "Turn ended"))
            : Effect.void,
      }),
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(json(result))).toContain("Turn ended");
  });

  it("refuses peer-forwarded requests and workspace policy denials", async () => {
    const f = await fixture({
      resolveWorkspace: () => Effect.fail(new Error("Full access required")),
    });
    expect((await f.execute("return 1;")).isError).toBe(true);
    expect(f.audit).toEqual([]);
    const forwarded = await f.execute(
      "return 1;",
      context({ remoteCaller: {} as NonNullable<ToolContext["remoteCaller"]> }),
    );
    expect(forwarded.isError).toBe(true);
  });

  it("interrupts a running batch without losing the cancellation audit", async () => {
    const f = await fixture({ entries: { searchContent: () => Effect.never } });
    const fiber = Effect.runFork(
      f.tools[0]!.handler({ code: "return await tools.search({query:'cache'});" }, context()),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(f.audit).toEqual([expect.objectContaining({ status: "cancelled" })]);
  });

  it("bounds concurrent VMs and releases their slots after cancellation", async () => {
    let started = 0;
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const f = await fixture({
      entries: {
        searchContent: () =>
          Effect.sync(() => {
            if (++started === 4) markReady();
          }).pipe(Effect.andThen(Effect.never)),
      },
    });
    const fibers = Array.from({ length: 4 }, () =>
      Effect.runFork(
        f.tools[0]!.handler({ code: "return await tools.search({query:'cache'});" }, context()),
      ),
    );
    try {
      await ready;
      const rejected = await f.execute("return 1;");
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(json(rejected))).toContain("busy");
    } finally {
      await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
    }
    expect(json(await f.execute("return 42;")).result).toBe(42);
  });
});
