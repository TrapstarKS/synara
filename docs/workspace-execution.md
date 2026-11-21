# Batched workspace reads

`synara_execute` lets an agent search, read and filter project text within one MCP
call. It works through the ordinary Synara gateway, including Claude Agent SDK
sessions. It is independent of Anthropic's interactive-only Code Mode.

In local full-access threads the host instructs agents to use this tool first for
related searches or reads. The catalog marks this tool to load upfront for Claude,
with a runnable example on the `code` field. Single operations and other permission
modes can use native tools. A project-specific instruction is optional.

```js
const found = await tools.search({ query: "cache", limit: 20 });
const paths = [...new Set(found.matches.map((match) => match.path))].slice(0, 3);
return await Promise.all(
  paths.map(async (path) => {
    const file = await tools.read({ path, startLine: 1, endLine: 60 });
    return { path, ...file };
  }),
);
```

Each helper takes one argument. `tools.read("src/app.ts")` and `tools.search("cache")`
use the defaults. Put a line range, byte cap or result limit in the same object as
`path` or `query`, as shown above. If the response lists a failed operation, the
outer `{code}` was accepted. Correct the helper call inside the script.

`tools.search` performs literal, case-insensitive search over the existing workspace
index. It accepts `query` (2–256 characters) and `limit` (1–100, default 50). Results
contain `matches` (`path`, `lineNumber`, `lineText`) and `truncated`.

`tools.read` accepts a relative `path`, optional 1-based `startLine`/`endLine`, and
`maxBytes` (default 64 KiB, maximum 256 KiB). It returns `path`, `contents`, line
bounds and `truncated`. A selected range or byte-limited read is marked truncated;
the agent must not treat it as the whole file.

## Scope and safeguards

- Only local provider sessions in **full-access** threads can execute or retrieve
  results. Other permission modes keep using the provider's native read tools;
  this MCP tool cannot bypass their Read approvals. Claude file contents come
  through the live SDK `Query.readFile` control, which applies that session's
  native read-permission rules. Denied or unsupported reads never fall back to
  direct filesystem access. Search candidates are re-read through this boundary
  and only matches in the returned text are exposed; omissions set `truncated`.
  Native read failures remain visible as operation warnings even when the script
  returns its own summary.
- The root comes from the authenticated thread's current execution workspace,
  including its worktree. Code cannot choose another project, machine or root.
  Turn authority and the current root are checked before and after each operation.
- Paths must stay inside the canonical workspace. `.synara` (including opening
  conversations), `.git`, `.claude`, `.ssh`, `.aws`, `.gnupg`, `.env*`, and common
  private-key extensions are excluded, including symlinks to them. This is not a
  general secret scanner: ordinary project files can still contain sensitive text.
- Every call creates an isolated QuickJS WebAssembly VM. It exposes only
  `tools.search` and `tools.read`; no Node, imports, filesystem, network, terminal,
  timers, or mutation tools. Limits: 16 KiB code, 32 operations, 4 concurrent,
  32 MiB VM memory, 15 seconds wall time and bounded CPU work. At most four
  executions may run at once per server; additional calls return a busy error.
- Cancellation stops admission of new work and aborts queued/in-flight operations.
  Native bounded filesystem reads already submitted to the OS may finish; their
  data is not returned to a cancelled script. Search stops scheduling file scans.
- The thread activity records the execution ID, status, operation count and duration,
  without script text or file contents. Caught operation errors remain visible.

## Results and token use

Return only the evidence needed for the next decision. Original operation results
are retained privately in memory for up to one hour, bounded by 32 executions and
32 MiB per server. Eviction and server restart remove them. Use
`synara_read_execution({executionId, operationId, offset, limit})` to retrieve
chunks; omit `operationId` to retrieve the script return value. The original is
still subject to its read/search limits, not a hidden unlimited copy.

Large script returns have a 12,000-character preview and an explicit truncation
flag. Retrieval does not repeat the search or invoke a model. Batching can reduce
round trips and prevent intermediate outputs from entering model context. It does
not extend prompt-cache TTL or recover an expired cache. Savings depend on the
workload and are not a measured percentage guarantee.

The packaged runtime smoke has a `SYNARA_RUNTIME_SMOKE=workspace-execute` mode to
verify that the shipped server resolves its QuickJS WASM dependency and executes
an isolated expression without starting a provider session.

On macOS, Claude Code 2.1.326 with Agent SDK 0.3.296 was also checked directly:
the native control read an allowed fixture, returned `null` for a denied fixture,
and respected `maxBytes`, without sending a model prompt. A separate live MCP
probe called those same controls while its tool call was pending and completed
successfully. These checks do not measure token savings or Windows runtime behavior.
