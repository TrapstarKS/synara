import { describe, expect, it } from "vitest";

import {
  deriveToolFailureSummary,
  deriveWorkLogToolDetails,
  mergeWorkLogToolDetails,
} from "./toolCallDetails";

describe("deriveToolFailureSummary", () => {
  it("reads Claude's leading exit code and skips it for the excerpt", () => {
    expect(
      deriveToolFailureSummary({
        kind: "command",
        title: "Command run",
        output: {
          output:
            "Exit code 2\nugrep: warning: missing.txt: No such file or directory\n1:def add(a, b):",
        },
      }),
    ).toEqual({
      exitCode: 2,
      excerpt: "ugrep: warning: missing.txt: No such file or directory",
    });
  });

  it("prefers a structured exit code and stderr", () => {
    expect(
      deriveToolFailureSummary({
        kind: "command",
        title: "Command run",
        output: { stdout: "partial", stderr: "\nzsh: command not found: rg\n", exitCode: 127 },
      }),
    ).toEqual({ exitCode: 127, excerpt: "zsh: command not found: rg" });
  });

  it("reports nothing when the call carried no output", () => {
    expect(deriveToolFailureSummary(undefined)).toEqual({ exitCode: null, excerpt: null });
  });
});

describe("tool output exit-code suffixes", () => {
  it("preserves a large whitespace run inside raw output", () => {
    const stdout = `start${" ".repeat(23_980)}end`;
    const details = deriveWorkLogToolDetails({
      label: "Command",
      command: "run",
      payload: { data: { rawOutput: { stdout } } },
    });
    expect(details?.output).toEqual({ stdout });
  });

  it.each([
    ["  output\n", "  output\n", undefined],
    ["  output\n <exited with exit code 2>\n", "  output", 2],
    ["\toutput\r\n<EXITED WITH EXIT CODE 000>\t", "\toutput", 0],
    ["<exited with exit code 1>", undefined, 1],
    ["<exited with exit code -1>", "<exited with exit code -1>", undefined],
    ["<exited with exit code 1> later", "<exited with exit code 1> later", undefined],
    ["<exited with exit code 1>\n<exited with exit code 2>", "<exited with exit code 1>", 2],
    ["\n\t", undefined, undefined],
  ])("preserves raw stdout and parses only the final suffix: %j", (stdout, output, exitCode) => {
    const details = deriveWorkLogToolDetails({
      label: "Command",
      command: "run",
      detail: stdout,
      payload: { data: { rawOutput: { stdout } } },
    });
    expect(details?.output?.stdout).toBe(output);
    expect(details?.output?.exitCode).toBe(exitCode);
  });
});

describe("native Codex v2 tool details", () => {
  it("renders command cwd, authoritative aggregated output, exit code, and duration", () => {
    const details = deriveWorkLogToolDetails({
      label: "Ran command",
      itemType: "command_execution",
      payload: {
        data: {
          item: {
            type: "commandExecution",
            command: "bun run test",
            cwd: "/repo",
            aggregatedOutput: "2 tests passed\n",
            exitCode: 0,
            durationMs: 1_234,
          },
        },
      },
      command: "bun run test",
    });
    expect(details).toMatchObject({
      kind: "command",
      command: "bun run test",
      cwd: "/repo",
      durationMs: 1_234,
      output: { output: "2 tests passed\n", exitCode: 0 },
    });
  });

  it("keeps MCP identity, arguments, app metadata, result, error, and duration inspectable", () => {
    const details = deriveWorkLogToolDetails({
      label: "MCP tool call",
      itemType: "mcp_tool_call",
      payload: {
        data: {
          item: {
            type: "mcpToolCall",
            server: "computer-use",
            tool: "get_app_state",
            arguments: { app: "Safari", includeDom: false },
            appContext: { appName: "Computer", actionName: "Get app state" },
            result: {
              content: [{ type: "text", text: "Safari is focused" }],
              structuredContent: { focused: true },
            },
            error: { message: "partial metadata unavailable" },
            durationMs: 2_500,
          },
        },
      },
    });
    expect(details).toMatchObject({
      kind: "tool-call",
      server: "computer-use",
      tool: "get_app_state",
      appName: "Computer",
      actionName: "Get app state",
      arguments: '{\n  "app": "Safari",\n  "includeDom": false\n}',
      result: "Safari is focused",
      structuredResult: '{\n  "focused": true\n}',
      error: "partial metadata unavailable",
      durationMs: 2_500,
    });
  });

  it("renders dynamic-tool namespace, arguments, returned content, and success", () => {
    const details = deriveWorkLogToolDetails({
      label: "Tool call",
      itemType: "dynamic_tool_call",
      payload: {
        data: {
          item: {
            type: "dynamicToolCall",
            namespace: "workspace",
            tool: "lookup_symbol",
            arguments: { symbol: "renderTool" },
            contentItems: [{ type: "text", text: "src/render.ts:42" }],
            success: true,
            durationMs: 37,
          },
        },
      },
    });
    expect(details).toMatchObject({
      kind: "tool-call",
      namespace: "workspace",
      tool: "lookup_symbol",
      arguments: '{\n  "symbol": "renderTool"\n}',
      result: "src/render.ts:42",
      success: true,
      durationMs: 37,
    });
  });
});

describe("Antigravity edit rows", () => {
  const path = "/work/app/bench.ts";
  const patch = `--- ${path}\n+++ ${path}\n@@ -27,7 +27,7 @@\n line 27\n-line 30\n+line 30 changed`;
  const agyEdit = (data: Record<string, unknown>) =>
    deriveWorkLogToolDetails({
      label: "Edited",
      itemType: "file_change",
      changedFiles: [path],
      payload: {
        data: {
          toolCallId: "call-edit",
          kind: "edit",
          rawInput: { _toolName: "edit_file", Path: path, Target: "a", Replacement: "b" },
          rawOutput: {},
          content: [{ type: "diff", path }],
          locations: [{ path }],
          ...data,
        },
      },
    });

  it("shows nothing for the whole-file ACP texts agy sends today", () => {
    expect(
      agyEdit({ content: [{ type: "diff", path, oldText: "x\n", newText: "y\n" }] }),
    ).toBeUndefined();
  });

  it("renders the server patch as the row diff", () => {
    expect(agyEdit({ unifiedDiff: patch })).toEqual({
      kind: "file-change",
      title: "Edited",
      diff: patch,
      files: [path],
    });
  });

  it("reports an unplaceable edit as diff unavailable", () => {
    expect(agyEdit({ diffUnavailable: true })).toEqual({
      kind: "file-change",
      title: "Edited",
      diffUnavailable: true,
      files: [path],
    });
  });

  it("lets a later unavailable verdict replace an earlier diff", () => {
    const merged = mergeWorkLogToolDetails(
      agyEdit({ unifiedDiff: patch }),
      agyEdit({ diffUnavailable: true }),
    );
    expect(merged?.diff).toBeUndefined();
    expect(merged?.diffUnavailable).toBe(true);
    expect(
      mergeWorkLogToolDetails(agyEdit({ diffUnavailable: true }), agyEdit({ unifiedDiff: patch })),
    ).toMatchObject({ diff: patch });
    expect(
      mergeWorkLogToolDetails(agyEdit({ diffUnavailable: true }), agyEdit({ unifiedDiff: patch }))
        ?.diffUnavailable,
    ).toBeUndefined();
  });
});
