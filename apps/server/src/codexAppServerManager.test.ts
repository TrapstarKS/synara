import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, ServiceMap } from "effect";
import { classifyCodexStderr } from "@synara/shared/codexStderr";
import { ServerSettingsService } from "./serverSettings";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  ApprovalRequestId,
  BROWSER_TOOL_NAMES,
  DEFAULT_MODEL_BY_PROVIDER,
  ThreadId,
  TurnId,
  type ProviderEvent,
  type RuntimeMode,
} from "@synara/contracts";

import {
  buildCodexProcessEnv,
  serializeCodexConfigAccess,
  waitForCodexConfigAccess,
  prepareCodexAuthTracking,
  readCodexPreparedAuthTrackingFingerprint,
} from "./codexProcessEnv";
import {
  buildCodexCollaborationMode,
  buildCodexThreadOpenRequest,
  resolveCodexThreadOpenMinimumVersion,
  shouldWarnCodexFreshStartWithoutResume,
  codexDefaultModeDeveloperInstructions,
  codexPlanModeDeveloperInstructions,
  __codexCliVersionGateTesting,
  CodexAppServerManager,
  classifyCodexStderrLine,
  formatCodexThreadResumeError,
  isRecoverableThreadResumeError,
  isUnsupportedCodexMethodError,
  normalizeCodexModelSlug,
  readCodexAccountSnapshot,
  resolveCodexAppServerRequestTimeoutMs,
  resolveCodexModelForAccount,
} from "./codexAppServerManager";
import { formatMissingCodexWorkingDirectoryError } from "./codexWorkingDirectory";
import {
  TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK,
  TRAPFAST_MAIN_WITH_WAKE_BLOCK,
} from "./provider/trapFastMode.ts";
import {
  CodexAppServerTransportError,
  CodexJsonlFramer,
  CodexJsonlWriter,
} from "./codexAppServerTransport";
import {
  SYNARA_GATEWAY_HARNESS_POLICY,
  SYNARA_HARNESS_POLICY_MARKER,
} from "./agentGateway/harnessPolicy.ts";
import {
  AGENT_GATEWAY_NO_CAPABILITIES,
  AGENT_GATEWAY_TURN_AUTHORITY_RETIRED,
  acquireAgentGatewaySessionLease,
} from "./agentGateway/sessionLease.ts";
import {
  MINIMUM_CODEX_AUTO_REVIEW_CLI_VERSION,
  MINIMUM_CODEX_EXCLUDE_TURNS_CLI_VERSION,
  CODEX_CLI_UNPARSEABLE_VERSION_MESSAGE,
} from "./provider/codexCliVersion.ts";
import { teardownProviderProcessTree } from "./platform/supervisedProcessTeardown.ts";
import { REPEATED_FAILURE_NOTE_BLOCK } from "./provider/repeatedFailureGuard.ts";

let testCodexRoot: string;
beforeEach(() => {
  testCodexRoot = mkdtempSync(path.join(os.tmpdir(), "synara-codex-manager-"));
  const home = path.join(testCodexRoot, ".codex");
  mkdirSync(home);
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("SYNARA_HOME", path.join(testCodexRoot, ".synara"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(testCodexRoot, { recursive: true, force: true });
});

const asThreadId = (value: string): ThreadId => ThreadId.makeUnsafe(value);

type SyntheticCodexRequest = {
  readonly id?: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
};

function createSyntheticCodexAppServer(options?: {
  readonly mcpServers?: Record<string, unknown>;
  readonly projectMcpServers?: Record<string, unknown>;
  readonly forceFullHistoryResponse?: boolean;
  readonly pluginListFrameBytes?: number;
  readonly gatewayRenewal?:
    | "supported"
    | "unsupported"
    | "stays-loaded"
    | "wrong-thread"
    | "loaded-child";
}) {
  const historySentinel = "SYNTHETIC_PRIVATE_HISTORY_SENTINEL";
  const persistedTranscript = Object.freeze([
    Object.freeze({ role: "user", text: historySentinel }),
    Object.freeze({ role: "assistant", text: "synthetic reply" }),
  ]);
  const historyFingerprint = () =>
    createHash("sha256").update(JSON.stringify(persistedTranscript)).digest("hex");
  const requests: SyntheticCodexRequest[] = [];
  const historicalResponses: Array<{ readonly thread: { readonly id: string } }> = [];
  const children: ChildProcessWithoutNullStreams[] = [];
  let oversizedResponseCount = 0;
  let nextPid = 50_000;
  let nextTurn = 1;

  const buildFullHistoryFrame = (id: string | number, providerThreadId: string): Buffer => {
    const targetFrameBytes = 16_842_743;
    const prefix = Buffer.from(
      `{"id":${JSON.stringify(id)},"result":{"thread":{"id":${JSON.stringify(providerThreadId)},"turns":[{"payload":"${historySentinel}`,
      "utf8",
    );
    const suffix = Buffer.from('"}]}}}', "utf8");
    const fillerBytes = targetFrameBytes - prefix.length - suffix.length;
    if (fillerBytes < 0) throw new Error("Synthetic Codex frame prefix exceeds target size");
    return Buffer.concat(
      [prefix, Buffer.alloc(fillerBytes, 0x78), suffix, Buffer.from("\n")],
      targetFrameBytes + 1,
    );
  };

  const spawnAppServer = (): ChildProcessWithoutNullStreams => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: nextPid++,
      exitCode: null,
      signalCode: null,
      killed: false,
    }) as unknown as ChildProcessWithoutNullStreams;
    children.push(child);

    let bufferedInput = "";
    let nativeThreadLoaded = true;
    stdin.on("data", (chunk: Buffer) => {
      bufferedInput += chunk.toString("utf8");
      for (;;) {
        const newline = bufferedInput.indexOf("\n");
        if (newline < 0) break;
        const line = bufferedInput.slice(0, newline);
        bufferedInput = bufferedInput.slice(newline + 1);
        if (!line) continue;
        const request = JSON.parse(line) as SyntheticCodexRequest;
        requests.push(request);
        if (request.id === undefined) continue;

        const respond = (result: unknown) => {
          queueMicrotask(() => stdout.write(`${JSON.stringify({ id: request.id, result })}\n`));
        };
        if (request.method === "initialize") {
          respond({});
        } else if (request.method === "account/read") {
          respond({ account: { type: "apiKey" } });
        } else if (request.method === "thread/unsubscribe") {
          if (options?.gatewayRenewal === "unsupported") {
            queueMicrotask(() =>
              stdout.write(
                `${JSON.stringify({
                  id: request.id,
                  error: { code: -32601, message: "Method not found" },
                })}\n`,
              ),
            );
          } else {
            nativeThreadLoaded = false;
            respond({ status: "unsubscribed" });
          }
        } else if (request.method === "thread/loaded/list") {
          respond({
            data:
              options?.gatewayRenewal === "loaded-child"
                ? ["fresh-provider-thread", "native-child"]
                : nativeThreadLoaded || options?.gatewayRenewal === "stays-loaded"
                  ? ["fresh-provider-thread"]
                  : [],
            nextCursor: null,
          });
        } else if (request.method === "thread/turns/list") {
          const offset = Number(request.params?.cursor ?? 0);
          const turn = 11 - offset;
          if (request.params?.itemsView === "full") {
            queueMicrotask(() =>
              stdout.write(buildFullHistoryFrame(request.id!, "provider-thread")),
            );
          } else {
            respond({
              data:
                turn < 0
                  ? []
                  : [
                      {
                        id: `turn-${turn}`,
                        status: "completed",
                        itemsView: request.params?.itemsView,
                        items:
                          request.params?.itemsView === "notLoaded"
                            ? []
                            : [
                                {
                                  id: `reply-${turn}`,
                                  type: "agentMessage",
                                  text: `Reply ${turn}`,
                                },
                              ],
                      },
                    ],
              nextCursor: turn > 0 ? String(offset + 1) : null,
            });
          }
        } else if (request.method === "thread/read") {
          queueMicrotask(() => stdout.write(buildFullHistoryFrame(request.id!, "provider-thread")));
        } else if (request.method === "thread/resume" || request.method === "thread/fork") {
          const providerThreadId = String(request.params?.threadId ?? "provider-thread");
          if (options?.forceFullHistoryResponse === true || request.params?.excludeTurns !== true) {
            oversizedResponseCount += 1;
            queueMicrotask(() =>
              stdout.write(buildFullHistoryFrame(request.id!, providerThreadId)),
            );
          } else {
            const result = {
              thread: {
                id:
                  request.method === "thread/fork"
                    ? `${providerThreadId}-forked`
                    : options?.gatewayRenewal === "wrong-thread"
                      ? "unexpected-thread"
                      : providerThreadId,
              },
            };
            historicalResponses.push(result);
            respond(result);
          }
        } else if (request.method === "config/read") {
          respond({
            config: {
              mcp_servers: {
                ...options?.mcpServers,
                ...(typeof request.params?.cwd === "string" ? options?.projectMcpServers : {}),
              },
            },
          });
        } else if (request.method === "thread/start") {
          respond({ thread: { id: "fresh-provider-thread" } });
        } else if (request.method === "turn/start") {
          respond({ turn: { id: `synthetic-turn-${nextTurn++}` } });
        } else if (request.method === "plugin/list" && options?.pluginListFrameBytes) {
          const prefix = Buffer.from(
            `{"id":${JSON.stringify(request.id)},"result":{"marketplaces":[{"name":"Synthetic catalog","path":"/synthetic/catalog","plugins":[]}],"padding":"`,
          );
          const suffix = Buffer.from('"}}\n');
          const frame = Buffer.concat([
            prefix,
            Buffer.alloc(options.pluginListFrameBytes + 1 - prefix.length - suffix.length, 0x78),
            suffix,
          ]);
          queueMicrotask(() => {
            for (let offset = 0; offset < frame.length; offset += 64 * 1024) {
              stdout.write(frame.subarray(offset, offset + 64 * 1024));
            }
          });
        } else {
          respond({});
        }
      }
    });

    return child;
  };

  return {
    buildFullHistoryFrame,
    children,
    historyFingerprint,
    historySentinel,
    historicalResponses,
    transcriptSnapshot: () => structuredClone(persistedTranscript),
    requests,
    spawnAppServer,
    get oversizedResponseCount() {
      return oversizedResponseCount;
    },
  };
}

const SYNTHETIC_CONTINUATION_GENERATION = "00000000-0000-4000-8000-000000000001";

it("reads recent and older Codex summaries through bounded JSONL frames without full-history reads", async () => {
  const fake = createSyntheticCodexAppServer();
  const { manager } = createSyntheticCodexManager(fake);
  const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-history-pages-"));
  const authTracking = prepareCodexAuthTracking({ env: { ...process.env }, homePath: cwd });
  vi.spyOn(
    manager as unknown as { buildSessionProcess: () => Promise<unknown> },
    "buildSessionProcess",
  ).mockResolvedValue({
    env: {},
    configOverrides: [],
    authTracking,
    authFingerprint: readCodexPreparedAuthTrackingFingerprint(authTracking),
  });
  const original = fake.historyFingerprint();
  try {
    const recent = await manager.readExternalThreadPage({
      externalThreadId: "provider-thread",
      cwd,
      codexOptions: { homePath: cwd },
    });
    expect(recent.turns.map((turn) => turn.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `turn-${index + 2}`),
    );
    expect(recent.nextCursor).toBe("10");
    const older = await manager.readExternalThreadPage({
      externalThreadId: "provider-thread",
      cwd,
      codexOptions: { homePath: cwd },
      cursor: recent.nextCursor!,
    });
    expect(older.turns.map((turn) => turn.id)).toEqual(["turn-0", "turn-1"]);
    expect(older.nextCursor).toBeNull();
    expect(fake.historyFingerprint()).toBe(original);
    expect(
      fake.requests.some(
        (request) => request.method === "thread/read" || request.method === "turn/start",
      ),
    ).toBe(false);
  } finally {
    await manager.stopAll();
    rmSync(cwd, { recursive: true, force: true });
  }
});

function createSyntheticCodexManager(
  fake: ReturnType<typeof createSyntheticCodexAppServer>,
  services?: ConstructorParameters<typeof CodexAppServerManager>[0],
  gateway?: NonNullable<ConstructorParameters<typeof CodexAppServerManager>[1]>["agentGatewayMcp"],
) {
  const teardownProcessTree = vi.fn(async () => ({ escalated: false, signalErrors: [] }));
  const manager = new CodexAppServerManager(services, {
    spawnAppServer: fake.spawnAppServer,
    teardownProcessTree,
    ...(gateway ? { agentGatewayMcp: gateway } : {}),
  });
  const internals = manager as unknown as {
    assertSupportedCodexCliVersion: () => Promise<void>;
    buildSessionProcess: () => Promise<{
      env: NodeJS.ProcessEnv;
      configOverrides: string[];
      authTracking: undefined;
      authFingerprint: undefined;
    }>;
  };
  vi.spyOn(internals, "assertSupportedCodexCliVersion").mockResolvedValue(undefined);
  vi.spyOn(internals, "buildSessionProcess").mockResolvedValue({
    env: {},
    configOverrides: [],
    authTracking: undefined,
    authFingerprint: undefined,
  });
  return { manager, teardownProcessTree };
}

describe("Codex startup admission", () => {
  const startInput = (index: number) => ({
    threadId: asThreadId(`startup-load-${index}`),
    provider: "codex" as const,
    runtimeMode: "full-access" as const,
    cwd: process.cwd(),
    agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
  });

  it("limits a 20-thread startup burst across manager instances", async () => {
    const fake = createSyntheticCodexAppServer();
    const managers = [createSyntheticCodexManager(fake), createSyntheticCodexManager(fake)];
    let active = 0;
    let peak = 0;
    for (const { manager } of managers) {
      const build = manager as unknown as {
        buildSessionProcess: () => Promise<{ env: NodeJS.ProcessEnv; configOverrides: string[] }>;
      };
      vi.spyOn(build, "buildSessionProcess").mockImplementation(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return { env: {}, configOverrides: [] };
      });
    }
    try {
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          managers[index % 2]!.manager.startSession(startInput(index)),
        ),
      );
      expect(peak).toBeLessThanOrEqual(4);
      expect(fake.children).toHaveLength(20);
    } finally {
      await Promise.all(managers.map(({ manager }) => manager.stopAll()));
    }
  });

  it("keeps a failed Windows launch blocked until its detached child has actually exited", async () => {
    const fake = createSyntheticCodexAppServer();
    const { manager } = createSyntheticCodexManager(fake);
    const input = startInput(1);
    const internals = manager as unknown as {
      sendThreadOpenRequest: () => Promise<unknown>;
      teardownProcessTree: typeof teardownProviderProcessTree;
    };
    const open = vi
      .spyOn(internals, "sendThreadOpenRequest")
      .mockRejectedValueOnce(new Error("startup failed"));
    const child = { pid: 51_000, command: "helper", startedAt: "100" };
    let detached = false;
    let running = true;
    let now = 0;
    internals.teardownProcessTree = async (request) => {
      if (request.rootPid !== fake.children[0]?.pid) return { escalated: false, signalErrors: [] };
      return teardownProviderProcessTree(request, {
        platform: "win32",
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        isRootRunning: async () => !detached,
        processTreeKiller: {
          capture: () => ({ descendants: detached ? [] : [child], captureComplete: true }),
          inspect: (tree) => ({ verified: true, survivors: running ? tree.descendants : [] }),
          signal: ({ includeRootTree }) => {
            if (!includeRootTree) return;
            detached = true;
            fake.children[0]!.emit("exit", 0, null);
          },
        },
      });
    };
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(manager.startSession(input)).rejects.toThrow(
          "descendants still running: 51000",
        );
        expect(manager.hasSession(input.threadId)).toBe(false);
        expect(fake.children).toHaveLength(1);
      }
      running = false;
      await manager.startSession(input);
      expect(fake.children).toHaveLength(2);
      expect(manager.hasSession(input.threadId)).toBe(true);
      expect(fake.requests.filter((request) => request.method === "turn/start")).toHaveLength(0);
    } finally {
      open.mockRestore();
      running = false;
      await manager.stopAll();
    }
  });

  it("serializes replacement starts for the same thread without losing a process", async () => {
    const fake = createSyntheticCodexAppServer();
    const { manager, teardownProcessTree } = createSyntheticCodexManager(fake);
    try {
      await Promise.all([manager.startSession(startInput(1)), manager.startSession(startInput(1))]);
      expect(fake.children).toHaveLength(2);
      expect(teardownProcessTree).toHaveBeenCalledTimes(1);
      expect(manager.listSessions()).toHaveLength(1);
    } finally {
      await manager.stopAll();
    }
    expect(teardownProcessTree).toHaveBeenCalledTimes(2);
  });

  it.each(["stopAll", "stopSession", "abort"] as const)(
    "prevents late spawn after %s during pre-spawn preparation",
    async (stop) => {
      const fake = createSyntheticCodexAppServer();
      const { manager } = createSyntheticCodexManager(fake);
      let release!: () => void;
      const preparation = new Promise<void>((resolve) => {
        release = resolve;
      });
      const build = manager as unknown as {
        buildSessionProcess: () => Promise<{ env: NodeJS.ProcessEnv; configOverrides: string[] }>;
      };
      const buildSpy = vi.spyOn(build, "buildSessionProcess").mockImplementation(async () => {
        await preparation;
        return { env: {}, configOverrides: [] };
      });
      const controller = new AbortController();
      const started = manager.startSession(startInput(1), controller.signal);
      const rejected = expect(started).rejects.toThrow();
      await vi.waitFor(() => expect(buildSpy).toHaveBeenCalled());
      const stopped =
        stop === "stopAll"
          ? manager.stopAll()
          : stop === "stopSession"
            ? manager.stopSession(startInput(1).threadId)
            : Promise.resolve(controller.abort(new Error("cancelled")));
      release();
      await Promise.all([rejected, stopped]);
      expect(fake.children).toHaveLength(0);
      expect(manager.listSessions()).toHaveLength(0);
      await manager.stopAll();
    },
  );

  it("cancels a queued startup without spawning and reuses its capacity", async () => {
    const fake = createSyntheticCodexAppServer();
    const { manager } = createSyntheticCodexManager(fake);
    let release!: () => void;
    const preparation = new Promise<void>((resolve) => {
      release = resolve;
    });
    const build = manager as unknown as {
      buildSessionProcess: () => Promise<{ env: NodeJS.ProcessEnv; configOverrides: string[] }>;
    };
    const buildSpy = vi.spyOn(build, "buildSessionProcess").mockImplementation(async () => {
      await preparation;
      return { env: {}, configOverrides: [] };
    });
    const running = Array.from({ length: 4 }, (_, index) =>
      manager.startSession(startInput(index)),
    );
    await vi.waitFor(() => expect(buildSpy).toHaveBeenCalledTimes(4));
    const queued = manager.startSession(startInput(4));
    const rejected = expect(queued).rejects.toThrow("stopped");
    await manager.stopSession(startInput(4).threadId);
    release();
    try {
      await Promise.all([...running, rejected]);
      expect(fake.children).toHaveLength(4);
      await manager.startSession(startInput(4));
      expect(fake.children).toHaveLength(5);
    } finally {
      await manager.stopAll();
    }
  });

  it.each(["start", "fork"] as const)(
    "releases an asynchronously acquired gateway lease after %s startup is cancelled",
    async (operation) => {
      const fake = createSyntheticCodexAppServer();
      const releaseLease = vi.fn();
      let resolveLease!: () => void;
      const pendingLease = new Promise<void>((resolve) => {
        resolveLease = resolve;
      });
      const acquireSessionLease = vi.fn(async () => {
        await pendingLease;
        return {
          connection: { url: "http://localhost/mcp", bearerToken: "late-lease" },
          cancelTurn: async () => {},
          retireTurn: async () => {},
          release: releaseLease,
        };
      });
      const { manager } = createSyntheticCodexManager(fake, undefined, {
        endpointUrl: () => "http://localhost/mcp",
        acquireSessionLease,
      });
      const build = vi.spyOn(
        manager as unknown as { buildSessionProcess: () => Promise<unknown> },
        "buildSessionProcess",
      );
      const controller = new AbortController();
      const started =
        operation === "start"
          ? manager.startSession(startInput(1), controller.signal)
          : manager.forkThread(
              {
                sourceThreadId: asThreadId("source-thread"),
                sourceResumeCursor: { threadId: "provider-source-thread" },
                threadId: startInput(1).threadId,
                runtimeMode: "full-access",
              },
              controller.signal,
            );
      const rejected = expect(started).rejects.toThrow();
      await vi.waitFor(() => expect(acquireSessionLease).toHaveBeenCalled());
      controller.abort(new Error("cancelled"));
      resolveLease();
      try {
        await rejected;
        expect(releaseLease).toHaveBeenCalledOnce();
        expect(build).not.toHaveBeenCalled();
        expect(fake.children).toHaveLength(0);
      } finally {
        await manager.stopAll();
      }
    },
  );

  it("fences discovery calls waiting for stale-session cleanup during stopAll", async () => {
    const fake = createSyntheticCodexAppServer();
    const { manager } = createSyntheticCodexManager(fake);
    const internals = manager as unknown as {
      discoverySessions: Map<string, unknown>;
      isContextAuthCurrent: () => boolean;
      stopDiscoverySession: (key: string) => Promise<void>;
      getOrCreateDiscoverySession: (cwd: string) => Promise<unknown>;
    };
    internals.discoverySessions.set("stale", {});
    vi.spyOn(internals, "isContextAuthCurrent").mockReturnValue(false);
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stop = vi.spyOn(internals, "stopDiscoverySession").mockImplementation(async (key) => {
      await cleanup;
      internals.discoverySessions.delete(key);
    });
    const discovery = internals.getOrCreateDiscoverySession(process.cwd());
    const rejected = expect(discovery).rejects.toThrow("stopped during discovery");
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    const stopped = manager.stopAll();
    expect(manager.stopAll()).toBe(stopped);
    release();
    await Promise.all([rejected, stopped]);
    expect(fake.children).toHaveLength(0);
  });
});

const fullAccessTurnOverrides = {
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandboxPolicy: { type: "dangerFullAccess" },
} as const;

it("keeps the authenticated gateway in the thread MCP table under its process namespace", async () => {
  const manager = new CodexAppServerManager();
  const configure = manager as unknown as {
    gatewayThreadConfig: (
      context: unknown,
      connection: { url: string; bearerToken: string },
    ) => Promise<{ mcp_servers: Record<string, unknown> }>;
  };
  const config = await configure.gatewayThreadConfig(
    { gatewayMcpServerName: "synara_session1" },
    { url: "http://127.0.0.1:3773/mcp", bearerToken: "session-token" },
  );
  expect(config.mcp_servers).toEqual({
    synara_session1: {
      url: "http://127.0.0.1:3773/mcp",
      http_headers: { Authorization: "Bearer session-token" },
      // Upstream 9ed10d36a: Codex waits up to an hour for Synara tools (secret requests).
      tool_timeout_sec: 3_700,
    },
  });
});

it("dispatches eager Codex desktop tools only for the exact active gateway turn", async () => {
  const fake = createSyntheticCodexAppServer();
  const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-eager-desktop-"));
  const endpoint = "http://127.0.0.1:48123/mcp";
  const { manager } = createSyntheticCodexManager(fake, undefined, {
    endpointUrl: () => endpoint,
    acquireSessionLease: () => ({
      connection: { url: endpoint, bearerToken: "test-lease" },
      cancelTurn: () => Promise.resolve(),
      retireTurn: () => Promise.resolve(),
      release: () => undefined,
    }),
  });
  vi.spyOn(
    manager as unknown as { assertSupportedCodexCliVersion: () => Promise<string> },
    "assertSupportedCodexCliVersion",
  ).mockResolvedValue("0.172.0");
  const forwarded: unknown[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(url).toBe(endpoint);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-lease");
    const call = JSON.parse(String(init?.body));
    if (call.method === "tools/list") {
      const tools = ["get_state", "launch_app", "run", "scroll", "type_text", "kill_app"].map(
        (name) => ({
          name: `computer_${name}`,
          description: name,
          inputSchema: { type: "object" },
        }),
      );
      return Response.json({ jsonrpc: "2.0", id: call.id, result: { tools } });
    }
    forwarded.push(call.params);
    return Response.json({
      jsonrpc: "2.0",
      id: call.id,
      result: { isError: true, content: [{ type: "text", text: "Gateway refused" }] },
    });
  });
  const threadId = asThreadId("eager-desktop");
  function toolRequest(id: number, turnId: string, tool: string) {
    fake.children[0]!.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          id,
          method: "item/tool/call",
          params: {
            namespace: "synara",
            threadId: "fresh-provider-thread",
            turnId,
            tool,
            callId: `call-${id}`,
            arguments: { bundle_id: "owned.fixture" },
          },
        }) + "\n",
      ),
    );
  }
  try {
    await manager.startSession({
      threadId,
      provider: "codex",
      cwd,
      runtimeMode: "approval-required",
      agentGatewayCapabilityInput: { enableComputerControl: true },
    });
    const start = fake.requests.find((request) => request.method === "thread/start");
    expect(start?.params?.dynamicTools).toEqual([
      expect.objectContaining({
        name: "synara",
        tools: ["get_state", "launch_app", "run", "scroll", "type_text"].map((name) =>
          expect.objectContaining({ name: `computer_${name}`, deferLoading: false }),
        ),
      }),
    ]);
    const turn = await manager.sendTurn({ threadId, input: "Read the fixture" });
    toolRequest(100, "stale-turn", "computer_get_state");
    toolRequest(101, turn.turnId!, "computer_kill_app");
    toolRequest(102, turn.turnId!, "computer_get_state");
    await vi.waitFor(() => {
      expect(fake.requests.find((request) => request.id === 100)).toMatchObject({
        result: { success: false },
      });
      expect(fake.requests.find((request) => request.id === 101)).toMatchObject({
        result: { success: false },
      });
      expect(fake.requests.find((request) => request.id === 102)).toMatchObject({
        result: { success: false, contentItems: [{ type: "inputText", text: "Gateway refused" }] },
      });
    });
    expect(forwarded).toEqual([
      { name: "computer_get_state", arguments: { bundle_id: "owned.fixture" } },
    ]);
  } finally {
    fetch.mockRestore();
    await manager.stopAll();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each(["global", "project"] as const)(
  "does not overlay a connector onto the user's same-named Codex MCP server (%s)",
  async (layer) => {
    const servers = { supabase_connector: { command: "user-mcp", args: ["serve"] } };
    const fake = createSyntheticCodexAppServer({
      ...(layer === "global" ? { mcpServers: servers } : { projectMcpServers: servers }),
    });
    const endpoint = "http://127.0.0.1:48123/mcp";
    const { manager } = createSyntheticCodexManager(fake, undefined, {
      endpointUrl: () => endpoint,
      acquireSessionLease: (threadId, input) =>
        acquireAgentGatewaySessionLease(
          {
            connectionForThread: () => ({
              url: endpoint,
              bearerToken: "lease",
              connectors: [
                { name: "supabase_connector", url: `${endpoint}/connectors/supabase` },
                { name: "linear_connector", url: `${endpoint}/connectors/linear` },
              ],
            }),
            revokeSessionToken: () => {},
          },
          threadId,
          "codex",
          input ?? AGENT_GATEWAY_NO_CAPABILITIES,
        )!,
    });
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-connector-collision-"));
    try {
      await manager.startSession({
        threadId: asThreadId("connector-collision"),
        provider: "codex",
        cwd,
        runtimeMode: "full-access",
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
      });
      const start = fake.requests.find((request) => request.method === "thread/start");
      const config = start?.params?.config as { mcp_servers: Record<string, unknown> };
      expect(config.mcp_servers.supabase_connector).toBeUndefined();
      expect(config.mcp_servers.linear_connector).toMatchObject({
        url: `${endpoint}/connectors/linear`,
      });
      expect(config.mcp_servers.synara).toBeDefined();
    } finally {
      await manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.each([
  "supported",
  "unsupported",
  "stays-loaded",
  "wrong-thread",
  "loaded-child",
  "interrupt",
] as const)(
  "renews a completed turn's tool credential only after verified native unloading (%s)",
  async (scenario) => {
    const gatewayRenewal = scenario === "interrupt" ? "supported" : scenario;
    const canReuse = scenario === "supported";
    const fake = createSyntheticCodexAppServer({ gatewayRenewal });
    const endpoint = "http://127.0.0.1:48123/mcp";
    let tokenSequence = 0;
    const revokeSessionToken = vi.fn();
    const retireSessionTurn = vi.fn(() => Promise.resolve());
    const acquiredInputs: unknown[] = [];
    const { manager, teardownProcessTree } = createSyntheticCodexManager(fake, undefined, {
      endpointUrl: () => endpoint,
      acquireSessionLease: (threadId, input) => {
        acquiredInputs.push(input);
        return acquireAgentGatewaySessionLease(
          {
            connectionForThread: () => ({ url: endpoint, bearerToken: `lease-${++tokenSequence}` }),
            revokeSessionToken,
            retireSessionTurn,
          },
          threadId,
          "codex",
          input ?? AGENT_GATEWAY_NO_CAPABILITIES,
        )!;
      },
    });
    const threadId = asThreadId("renew-gateway-thread");
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-renew-"));
    try {
      await manager.startSession({
        threadId,
        provider: "codex",
        cwd,
        runtimeMode: "full-access",
        model: "gpt-5.3-codex",
        serviceTier: "fast",
        agentGatewayCapabilityInput: { enableComputerControl: true },
      });
      const first = await manager.sendTurn({ threadId, input: "first turn", model: "gpt-5.5" });
      expect(await manager.renewAgentGatewayCredential(threadId)).toBe(false);
      fake.children[0]!.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({
            method: "turn/completed",
            params: {
              threadId: "fresh-provider-thread",
              turn: { id: first.turnId, status: "completed" },
            },
          })}\n`,
        ),
      );
      expect(retireSessionTurn).toHaveBeenCalledWith("lease-1", first.turnId);
      await expect(manager.sendTurn({ threadId, input: "too early" })).rejects.toThrow(
        "authority is retired",
      );
      if (scenario === "interrupt") await manager.interruptTurn(threadId, first.turnId);
      const renewed = await manager.renewAgentGatewayCredential(threadId);
      expect(renewed).toBe(canReuse);
      expect(revokeSessionToken).toHaveBeenCalledWith("lease-1");
      expect(fake.children).toHaveLength(1);
      expect(teardownProcessTree).not.toHaveBeenCalled();
      if (renewed) {
        await manager.sendTurn({ threadId, input: "second turn" });
        expect(fake.requests.filter((r) => r.method === "initialize")).toHaveLength(1);
        expect(fake.requests.filter((r) => r.method === "turn/start")).toHaveLength(2);
        const resume = fake.requests.find((r) => r.method === "thread/resume");
        expect(resume?.params).toMatchObject({
          threadId: "fresh-provider-thread",
          excludeTurns: true,
          model: "gpt-5.5",
          serviceTier: "fast",
          config: {
            mcp_servers: { synara: { http_headers: { Authorization: "Bearer lease-2" } } },
          },
        });
        expect(revokeSessionToken).not.toHaveBeenCalledWith("lease-2");
        expect(acquiredInputs).toEqual([
          { enableComputerControl: true },
          { enableComputerControl: true },
        ]);
      } else {
        await expect(manager.sendTurn({ threadId, input: "must recover first" })).rejects.toThrow(
          "authority is retired",
        );
        if (gatewayRenewal === "wrong-thread")
          expect(revokeSessionToken).toHaveBeenCalledWith("lease-2");
      }
    } finally {
      await manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
    if (canReuse) expect(revokeSessionToken).toHaveBeenCalledWith("lease-2");
  },
);
const approvalRequiredTurnOverrides = {
  approvalPolicy: "untrusted",
  approvalsReviewer: "user",
  sandboxPolicy: { type: "readOnly" },
} as const;
const autoTurnOverrides = {
  approvalPolicy: "on-request",
  approvalsReviewer: "auto_review",
  sandboxPolicy: { type: "workspaceWrite" },
} as const;

function codexAuth(accountId: string, tokenVersion: string): string {
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      account_id: accountId,
      access_token: `access-${tokenVersion}`,
      refresh_token: `refresh-${tokenVersion}`,
    },
  });
}

function readFakeCodexMethods(messagesPath: string): string[] {
  if (!existsSync(messagesPath)) return [];
  return readFileSync(messagesPath, "utf8").trim().split("\n").filter(Boolean);
}

function writeAuthMutationFakeCodexExecutable(root: string): string {
  const binaryPath = path.join(root, "fake-codex.mjs");
  writeFileSync(
    binaryPath,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex 0.105.0\\n");
  process.exit(0);
}
if (args[0] !== "app-server") process.exit(2);
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (process.env.SYNARA_FAKE_CODEX_MESSAGES_PATH && message.method) {
    fs.appendFileSync(process.env.SYNARA_FAKE_CODEX_MESSAGES_PATH, message.method + "\\n", "utf8");
  }
  if (message.id === undefined) return;
  if (message.method === "initialize" && process.env.SYNARA_FAKE_CODEX_EXIT_ON_INITIALIZE) {
    process.exit(Number(process.env.SYNARA_FAKE_CODEX_EXIT_ON_INITIALIZE));
  }
  if (
    message.method === "initialize" &&
    process.env.SYNARA_FAKE_CODEX_MUTATE_AUTH_PATH &&
    process.env.SYNARA_FAKE_CODEX_MUTATE_AUTH_CONTENT
  ) {
    fs.writeFileSync(
      process.env.SYNARA_FAKE_CODEX_MUTATE_AUTH_PATH,
      process.env.SYNARA_FAKE_CODEX_MUTATE_AUTH_CONTENT,
      "utf8",
    );
  }
  let result = {};
  if (message.method === "thread/start") result = { thread: { id: "fake-provider-thread" } };
  if (message.method === "thread/fork") result = { thread: { id: "fake-forked-thread" } };
  const respond = () => process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
  if (message.method === "initialize" && process.env.SYNARA_FAKE_CODEX_HOLD_INITIALIZE_PATH) {
    const timer = setInterval(() => {
      if (!fs.existsSync(process.env.SYNARA_FAKE_CODEX_HOLD_INITIALIZE_PATH)) return;
      clearInterval(timer);
      respond();
    }, 5);
    return;
  }
  respond();
});
`,
    "utf8",
  );
  chmodSync(binaryPath, 0o755);
  return binaryPath;
}

function makeAuthMutationFixture(prefix: string, accountId: string, nextAccountId: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  const sourceHome = path.join(root, "codex-home");
  const projectPath = path.join(root, "project");
  const runtimeHome = path.join(root, "runtime");
  const authPath = path.join(sourceHome, "auth.json");
  const messagesPath = path.join(root, "messages.txt");
  mkdirSync(sourceHome, { recursive: true });
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(path.join(sourceHome, "config.toml"), "", "utf8");
  writeFileSync(authPath, codexAuth(accountId, "1"), "utf8");
  const binaryPath = writeAuthMutationFakeCodexExecutable(root);
  const environment = {
    HOME: root,
    SYNARA_HOME: runtimeHome,
    SYNARA_FAKE_CODEX_MESSAGES_PATH: messagesPath,
    SYNARA_FAKE_CODEX_MUTATE_AUTH_PATH: authPath,
    SYNARA_FAKE_CODEX_MUTATE_AUTH_CONTENT: codexAuth(nextAccountId, "2"),
  };
  return {
    root,
    sourceHome,
    projectPath,
    runtimeHome,
    authPath,
    messagesPath,
    binaryPath,
    environment,
  };
}

describe("Codex Synara harness policy", () => {
  it("keeps Computer desktop guidance out of base and disabled default/plan instructions", () => {
    const disabledInstructions = [SYNARA_GATEWAY_HARNESS_POLICY];
    for (const interactionMode of ["default", "plan"] as const) {
      const baseline =
        interactionMode === "default"
          ? codexDefaultModeDeveloperInstructions(true)
          : codexPlanModeDeveloperInstructions(true);
      const disabled = buildCodexCollaborationMode({
        interactionMode,
        enableComputerControl: false,
        gatewayControlAvailable: true,
      })?.settings.developer_instructions;
      expect(disabled).toBe(baseline);
      disabledInstructions.push(baseline, disabled!);
      const enabled = buildCodexCollaborationMode({
        interactionMode,
        enableComputerControl: true,
        gatewayControlAvailable: true,
      })?.settings.developer_instructions;
      expect(enabled).toContain("## Synara computer use");
      expect(enabled).toContain("The computer_* tools are live on this session");
      expect(enabled).toContain("tools.mcp__synara__computer_get_state");
    }
    for (const instructions of disabledInstructions) {
      expect(instructions).not.toContain("Use `Computer Use`");
      expect(instructions).not.toContain("desktop apps, OS settings");
      expect(instructions).not.toContain("## Synara computer use");
      expect(instructions).not.toContain("computer_");
    }
  });

  it("omits gateway routing when gateway is unavailable", () => {
    for (const interactionMode of ["default", "plan"] as const) {
      for (const enableComputerControl of [false, true]) {
        const instructions = buildCodexCollaborationMode({
          interactionMode,
          enableComputerControl,
          gatewayControlAvailable: false,
        })?.settings.developer_instructions;
        expect(instructions).toContain(SYNARA_HARNESS_POLICY_MARKER);
        expect(instructions).toContain("Synara MCP control is unavailable");
        expect(instructions).not.toContain("synara_");
        expect(instructions).not.toContain("browser_");
        expect(instructions).not.toContain("computer_");
      }
    }
  });

  it("appends the TrapFast block after the host policy only when the mode is on", () => {
    for (const gatewayControlAvailable of [false, true]) {
      for (const interactionMode of ["default", "plan"] as const) {
        const base = {
          interactionMode,
          gatewayControlAvailable,
          gatewayMcpServerName: "synara",
          model: "gpt-5.4",
          effort: "high",
        };
        const off = buildCodexCollaborationMode(base);
        const on = buildCodexCollaborationMode({ ...base, trapFastMode: true });
        const block = gatewayControlAvailable
          ? TRAPFAST_MAIN_WITH_WAKE_BLOCK
          : TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK;
        expect(on?.settings.developer_instructions).toBe(
          `${off?.settings.developer_instructions}\n\n${block}`,
        );
        expect(on?.mode).toBe(off?.mode);
        expect(on?.settings.model).toBe(off?.settings.model);
        expect(on?.settings.reasoning_effort).toBe(off?.settings.reasoning_effort);
      }
    }
  });

  it("does not build a collaboration mode from trapFastMode alone", () => {
    // A mode-only collaboration mode would inject a default model, effort and mode.
    expect(buildCodexCollaborationMode({})).toBeUndefined();
    expect(buildCodexCollaborationMode({ trapFastMode: true })).toBeUndefined();
    expect(
      buildCodexCollaborationMode({ enableComputerControl: true, trapFastMode: true })?.settings
        .developer_instructions,
    ).toContain(TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK);
  });

  it("keeps current text when gateway is available", () => {
    for (const [interactionMode, collaborationEnd] of [
      [
        "default",
        "Never write a multiple choice question as a textual assistant message.\n</collaboration_mode>",
      ],
      ["plan", "only when you are presenting a complete spec.\n</collaboration_mode>"],
    ] as const) {
      const instructions = buildCodexCollaborationMode({
        interactionMode,
        gatewayControlAvailable: true,
      })?.settings.developer_instructions;
      const routingStart = `${collaborationEnd}\n\n## Browser tool routing\n\n`;
      expect(instructions).toContain(routingStart);
      expect(instructions!.endsWith(`.\n\n${SYNARA_GATEWAY_HARNESS_POLICY}`)).toBe(true);
      expect(instructions).toContain("tools.mcp__synara__browser_open");
    }
  });

  it.each(["default", "plan"] as const)(
    "keeps enabled %s routing scoped to the requested target",
    (interactionMode) => {
      const instructions = buildCodexCollaborationMode({
        interactionMode,
        enableComputerControl: true,
        gatewayControlAvailable: true,
      })!.settings.developer_instructions;
      const start = instructions.indexOf("## Browser tool routing");
      expect(start).toBeGreaterThan(0);
      const routing = instructions.slice(start, instructions.indexOf(SYNARA_HARNESS_POLICY_MARKER));
      expect(routing).toContain(
        "plain HTTP(S) open in the integrated browser with no explicit target",
      );
      expect(routing).toContain("tools.mcp__synara__browser_open");
      expect(routing).toContain("browser_navigate({tabId,url})");
      expect(routing).toContain("browser_navigate({annotationId})");
      expect(routing).toContain("with its tabId when available");
      expect(routing).toContain("requested desktop browser or iOS device and its permissions");
      expect(routing).toContain("If unavailable, report it");
      expect(Buffer.byteLength(routing)).toBeLessThanOrEqual(2_300);
    },
  );

  it("keeps the same host policy exactly once in default and plan instructions", () => {
    for (const instructions of [
      codexDefaultModeDeveloperInstructions(true),
      codexPlanModeDeveloperInstructions(true),
    ]) {
      expect(instructions).toContain(SYNARA_HARNESS_POLICY_MARKER);
      expect(instructions.split(SYNARA_HARNESS_POLICY_MARKER)).toHaveLength(2);
      expect(instructions).toContain("Synara is the host and harness");
      expect(instructions).toContain("Final responses must restate every needed scope");
      expect(instructions).toContain("include all decision context");
      expect(instructions).toContain("Use synara_create_threads for each exact batch");
      expect(instructions).toContain("tools.mcp__synara__browser_open");
      for (const name of BROWSER_TOOL_NAMES) {
        expect(instructions, name).toContain(`\`${name.slice("browser_".length)}\``);
      }
      expect(instructions).toContain("Do not search or filter \`ALL_TOOLS\`");
      expect(instructions).not.toContain("Use separate tool calls for browser steps");
      expect(instructions).toContain("Independent tool calls may run concurrently");
      expect(instructions).toContain("Batch related reads/actions in one browser_run script");
      expect(instructions).toContain("Split when new state needs inspection or a human decision");
      expect(instructions).not.toContain("no multi-action scripts");
      expect(instructions).toContain("your first tool call is");
      expect(instructions).toContain("text(r.structuredContent ?? r)");
      expect(instructions).toContain("errors may only have");
      expect(instructions).toContain("not a fresh whole-page snapshot by default");
      expect(instructions).toContain("Do not rediscover tools after a model switch");
      expect(instructions).toContain("print no unrelated catalogue");
      expect(instructions).toContain("Snapshot diffs and aria refs do not persist between calls");
      expect(instructions).toContain(
        'human.click(page.getByRole("button",{name:"Log In",exact:true}))',
      );
      expect(instructions).toContain("never bare document/window/location");
      expect(instructions).toContain("Script errors do not mean sign-in buttons are blocked");
    }
  });

  it("resolves the gateway endpoint when each session environment is built", async () => {
    const homePath = mkdtempSync(path.join(os.tmpdir(), "synara-codex-gateway-endpoint-"));
    const previousSynaraHome = process.env.SYNARA_HOME;
    process.env.SYNARA_HOME = path.join(homePath, "synara-home");
    let endpointUrl = "http://127.0.0.1:0/mcp";
    try {
      const manager = new CodexAppServerManager(undefined, {
        agentGatewayMcp: {
          endpointUrl: () => endpointUrl,
          acquireSessionLease: () => ({
            connection: { url: endpointUrl, bearerToken: "token" },
            cancelTurn: () => Promise.resolve(),
            retireTurn: () => Promise.resolve(),
            release: () => undefined,
          }),
        },
      });
      endpointUrl = "http://127.0.0.1:48123/mcp";
      const launch = await (
        manager as unknown as {
          buildSessionProcess: (
            options: { homePath: string } | undefined,
            token: string | undefined,
          ) => Promise<{ env: NodeJS.ProcessEnv; configOverrides: string[] }>;
        }
      ).buildSessionProcess({ homePath }, "token");
      expect(launch.env.CODEX_HOME).toBe(homePath);
      expect(launch.env.SYNARA_AGENT_GATEWAY_TOKEN).toBe("token");
      expect(launch.configOverrides.join("\n")).toContain('url="http://127.0.0.1:48123/mcp"');
    } finally {
      if (previousSynaraHome === undefined) {
        delete process.env.SYNARA_HOME;
      } else {
        process.env.SYNARA_HOME = previousSynaraHome;
      }
      rmSync(homePath, { recursive: true, force: true });
    }
  });

  it("launches and tracks account-only sessions using their own login", async () => {
    const manager = new CodexAppServerManager();
    const launcher = manager as unknown as {
      buildSessionProcess: (
        options: { accountId: string },
        token: undefined,
      ) => Promise<{
        env: NodeJS.ProcessEnv;
        authTracking: ReturnType<typeof prepareCodexAuthTracking>;
        authFingerprint: string;
      }>;
    };
    const personal = await launcher.buildSessionProcess({ accountId: "codex_personal" }, undefined);
    const work = await launcher.buildSessionProcess({ accountId: "codex_work" }, undefined);
    expect(personal.env.CODEX_HOME).not.toBe(process.env.CODEX_HOME);
    expect(personal.env.CODEX_HOME).not.toBe(work.env.CODEX_HOME);
    expect(personal.authTracking.authoritativeAuthFilePath).toBe(
      path.join(personal.env.CODEX_HOME!, "auth.json"),
    );
    mkdirSync(personal.env.CODEX_HOME!, { recursive: true });
    writeFileSync(personal.authTracking.authoritativeAuthFilePath, codexAuth("personal", "1"));
    const signedIn = await launcher.buildSessionProcess({ accountId: "codex_personal" }, undefined);
    expect(signedIn.authFingerprint).not.toBe(personal.authFingerprint);
    expect(
      readCodexPreparedAuthTrackingFingerprint(
        prepareCodexAuthTracking({ accountId: "codex_personal" }),
      ),
    ).toBe(signedIn.authFingerprint);
    expect(
      (await launcher.buildSessionProcess({ accountId: "codex_work" }, undefined)).authFingerprint,
    ).toBe(work.authFingerprint);
  });
});

function createSendTurnHarness(runtimeMode: RuntimeMode = "full-access") {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode,
      model: "gpt-5.3-codex",
      activeTurnId: undefined as string | undefined,
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    account: {
      type: "unknown",
      planType: null,
      sparkEnabled: true,
    },
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    collabReceiverTurns: new Map(),
    collabReceiverParents: new Map(),
    reviewTurnIds: new Set<string>(),
    recentParentTurns: new Map<string, string | null>(),
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const sendRequest = vi
    .spyOn(
      manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
      "sendRequest",
    )
    .mockResolvedValue({
      turn: {
        id: "turn_1",
      },
    });
  const updateSession = vi
    .spyOn(manager as unknown as { updateSession: (...args: unknown[]) => void }, "updateSession")
    .mockImplementation(() => {});

  return { manager, context, requireSession, sendRequest, updateSession };
}

function createThreadControlHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    nextRequestId: 27,
    lifecycleGeneration: "generation-request-a",
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      activeTurnId: undefined as string | undefined,
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    collabReceiverTurns: new Map(),
    collabReceiverParents: new Map(),
    reviewTurnIds: new Set<string>(),
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const sendRequest = vi.spyOn(
    manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
    "sendRequest",
  );
  const updateSession = vi
    .spyOn(manager as unknown as { updateSession: (...args: unknown[]) => void }, "updateSession")
    .mockImplementation(() => {});
  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});

  return { manager, context, requireSession, sendRequest, updateSession, emitEvent };
}

function createPendingUserInputHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      activeTurnId: undefined as string | undefined,
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    pendingApprovals: new Map(),
    pendingUserInputs: new Map([
      [
        ApprovalRequestId.makeUnsafe("req-user-input-1"),
        {
          requestId: ApprovalRequestId.makeUnsafe("req-user-input-1"),
          jsonRpcId: 42,
          threadId: asThreadId("thread_1"),
        },
      ],
    ]),
    collabReceiverTurns: new Map(),
    collabReceiverParents: new Map(),
    reviewTurnIds: new Set<string>(),
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const writeMessage = vi
    .spyOn(
      manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
      "writeMessage",
    )
    .mockResolvedValue(undefined);
  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});

  return { manager, context, requireSession, writeMessage, emitEvent };
}

function createPendingApprovalHarness(runtimeMode: RuntimeMode = "approval-required") {
  const manager = new CodexAppServerManager();
  const context = {
    lifecycleGeneration: "generation-request-a",
    session: {
      provider: "codex",
      status: "ready",
      threadId: "thread_1",
      runtimeMode,
      model: "gpt-5.3-codex",
      activeTurnId: undefined as string | undefined,
      resumeCursor: { threadId: "thread_1" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    account: {
      type: "unknown",
      planType: null,
      sparkEnabled: true,
    },
    pendingApprovals: new Map([
      [
        ApprovalRequestId.makeUnsafe("req-approval-1"),
        {
          requestId: ApprovalRequestId.makeUnsafe("req-approval-1"),
          jsonRpcId: 42,
          method: "item/commandExecution/requestApproval" as const,
          requestKind: "command" as const,
          threadId: asThreadId("thread_1"),
        },
      ],
    ]),
    pendingUserInputs: new Map(),
    sessionApprovalOverride: undefined as
      | undefined
      | {
          approvalPolicy: "never";
          approvalsReviewer: "user";
          sandboxPolicy: { type: "dangerFullAccess" };
        },
    collabReceiverTurns: new Map(),
    collabReceiverParents: new Map(),
    reviewTurnIds: new Set<string>(),
  };

  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (sessionId: string) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const writeMessage = vi
    .spyOn(
      manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
      "writeMessage",
    )
    .mockResolvedValue(undefined);
  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});
  const sendRequest = vi
    .spyOn(
      manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
      "sendRequest",
    )
    .mockResolvedValue({
      turn: {
        id: "turn_1",
      },
    });
  const updateSession = vi
    .spyOn(manager as unknown as { updateSession: (...args: unknown[]) => void }, "updateSession")
    .mockImplementation(() => {});

  return {
    manager,
    context,
    requireSession,
    writeMessage,
    emitEvent,
    sendRequest,
    updateSession,
  };
}

function createCollabNotificationHarness() {
  const manager = new CodexAppServerManager();
  const recoverChildMetadata = vi
    .spyOn(
      manager as unknown as { recoverChildMetadata: (...args: unknown[]) => void },
      "recoverChildMetadata",
    )
    .mockImplementation(() => {});
  const context = {
    session: {
      provider: "codex",
      status: "running",
      threadId: asThreadId("thread_1"),
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      activeTurnId: "turn_parent",
      resumeCursor: { threadId: "provider_parent" },
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    account: {
      type: "unknown",
      planType: null,
      sparkEnabled: true,
    },
    pending: new Map(),
    pendingApprovals: new Map(),
    pendingUserInputs: new Map(),
    sessionApprovalOverride: undefined as
      | undefined
      | {
          approvalPolicy: "never";
          approvalsReviewer: "user";
          sandboxPolicy: { type: "dangerFullAccess" };
        },
    collabReceiverTurns: new Map<string, string>(),
    collabReceiverParents: new Map<string, string>(),
    reviewTurnIds: new Set<string>(),
    gatewayCredentialRetired: false,
    nextRequestId: 1,
    stopping: false,
  };

  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});
  const updateSession = vi
    .spyOn(manager as unknown as { updateSession: (...args: unknown[]) => void }, "updateSession")
    .mockImplementation(() => {});
  const requireSession = vi
    .spyOn(
      manager as unknown as { requireSession: (threadId: ThreadId) => unknown },
      "requireSession",
    )
    .mockReturnValue(context);
  const writeMessage = vi
    .spyOn(
      manager as unknown as { writeMessage: (...args: unknown[]) => Promise<void> },
      "writeMessage",
    )
    .mockResolvedValue(undefined);

  return {
    manager,
    context,
    emitEvent,
    updateSession,
    requireSession,
    writeMessage,
    recoverChildMetadata,
  };
}

function handleServerNotificationForTest(
  manager: CodexAppServerManager,
  context: unknown,
  notification: Record<string, unknown>,
): void {
  (
    manager as unknown as {
      handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
    }
  ).handleServerNotification(context, notification);
}

async function handleServerRequestForTest(
  manager: CodexAppServerManager,
  context: unknown,
  request: Record<string, unknown>,
): Promise<void> {
  await (
    manager as unknown as {
      handleServerRequest: (context: unknown, request: Record<string, unknown>) => Promise<void>;
    }
  ).handleServerRequest(context, request);
}

function createProcessOutputHarness() {
  const manager = new CodexAppServerManager();
  const context = {
    session: {
      provider: "codex",
      status: "running",
      threadId: asThreadId("thread_1"),
      runtimeMode: "full-access",
      model: "gpt-5.3-codex",
      createdAt: "2026-02-10T00:00:00.000Z",
      updatedAt: "2026-02-10T00:00:00.000Z",
    },
    reviewTurnIds: new Set<string>(),
    stopping: false,
  };
  const emitEvent = vi
    .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
    .mockImplementation(() => {});

  return { manager, context, emitEvent };
}

describe("Codex app-server teardown", () => {
  it("does not re-enter teardown during synchronous session-closed inspection", async () => {
    class FakeCodexChild extends EventEmitter {
      readonly pid = 5040;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      killed = false;
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
    }
    const child = new FakeCodexChild();
    const teardownProcessTree = vi.fn(async () => ({
      escalated: false,
      signalErrors: [],
      capturedBeforeRootExit: true,
    }));
    const manager = new CodexAppServerManager(undefined, { teardownProcessTree });
    const threadId = asThreadId("thread-stop-listener-reentry");
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-07-11T00:00:00.000Z",
        updatedAt: "2026-07-11T00:00:00.000Z",
      },
      account: { type: "unknown", planType: null, sparkEnabled: true },
      child,
      stdoutFramer: new CodexJsonlFramer(),
      stdinWriter: new CodexJsonlWriter(child.stdin),
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 1,
      stopping: false,
    };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, context);
    const closedEvents: string[] = [];
    manager.on("event", (event) => {
      if (event.method !== "session/closed") return;
      closedEvents.push(event.method);
      void manager.stopSession(threadId);
      expect(manager.listSessions()).toEqual([]);
    });

    await manager.stopSession(threadId);

    expect(closedEvents).toEqual(["session/closed"]);
    expect(teardownProcessTree).toHaveBeenCalledTimes(1);
  });

  it("keeps a live process routable when only the last turn status is error", () => {
    class FakeCodexChild extends EventEmitter {
      readonly pid = 5050;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      killed = false;
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
    }
    const child = new FakeCodexChild();
    const manager = new CodexAppServerManager();
    const threadId = asThreadId("thread-codex-failed-turn");
    const context = {
      session: {
        provider: "codex",
        status: "error",
        threadId,
        runtimeMode: "full-access",
        lastError: "Turn failed",
        createdAt: "2026-07-14T00:00:00.000Z",
        updatedAt: "2026-07-14T00:00:00.000Z",
      },
      account: { type: "unknown", planType: null, sparkEnabled: true },
      child,
      stdoutFramer: new CodexJsonlFramer(),
      stdinWriter: new CodexJsonlWriter(child.stdin),
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 1,
      stopping: false,
    };
    const internals = manager as unknown as {
      sessions: Map<ThreadId, unknown>;
      requireSession: (threadId: ThreadId) => unknown;
    };
    internals.sessions.set(threadId, context);

    expect(manager.hasSession(threadId)).toBe(true);
    expect(manager.listSessions()).toEqual([
      expect.objectContaining({ threadId, status: "error" }),
    ]);
    expect(internals.requireSession(threadId)).toBe(context);

    child.stdin.end();

    expect(manager.hasSession(threadId)).toBe(false);
    expect(manager.listSessions()).toEqual([]);
    expect(() => internals.requireSession(threadId)).toThrow("Session is closed");
  });

  it("makes the session unroutable immediately while stop awaits exit proof", async () => {
    class FakeCodexChild extends EventEmitter {
      readonly pid = 5151;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
    }
    const child = new FakeCodexChild();
    let exitProven = false;
    const teardownProcessTree = vi.fn(
      async (input: { readonly rootPid: number; readonly rootExited: Promise<unknown> }) => {
        expect(input.rootPid).toBe(5151);
        await input.rootExited;
        exitProven = true;
        return { escalated: false as const, signalErrors: [] };
      },
    );
    const manager = new CodexAppServerManager(undefined, { teardownProcessTree });
    const threadId = asThreadId("thread-codex-exit-proof");
    const revokeSessionToken = vi.fn();
    const gatewaySessionLease = acquireAgentGatewaySessionLease(
      {
        connectionForThread: () => ({
          url: "http://127.0.0.1:48123/mcp",
          bearerToken: "gateway-token",
        }),
        revokeSessionToken,
      },
      threadId,
      "codex",
      AGENT_GATEWAY_NO_CAPABILITIES,
    );
    const context = {
      gatewaySessionLease,
      session: {
        provider: "codex",
        status: "ready",
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-07-14T00:00:00.000Z",
        updatedAt: "2026-07-14T00:00:00.000Z",
      },
      account: { type: "unknown", planType: null, sparkEnabled: true },
      child,
      stdoutFramer: new CodexJsonlFramer(),
      stdinWriter: new CodexJsonlWriter(child.stdin),
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 1,
      stopping: false,
    };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, context);

    const stopping = manager.stopSession(threadId);
    await Promise.resolve();
    expect(revokeSessionToken).toHaveBeenCalledOnce();
    expect(teardownProcessTree).toHaveBeenCalledTimes(1);
    expect(manager.hasSession(threadId)).toBe(false);
    expect(exitProven).toBe(false);

    child.exitCode = 0;
    child.emit("exit", 0, null);
    await stopping;
    expect(revokeSessionToken).toHaveBeenCalledOnce();
    expect(exitProven).toBe(true);
    expect(manager.hasSession(threadId)).toBe(false);
  });

  it("releases the session lease once when the app-server exits spontaneously", async () => {
    class FakeCodexChild extends EventEmitter {
      readonly pid = 5252;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
    }
    const child = new FakeCodexChild();
    const teardownProcessTree = vi.fn(async () => ({
      escalated: false,
      signalErrors: [],
      capturedBeforeRootExit: false,
    }));
    const manager = new CodexAppServerManager(undefined, { teardownProcessTree });
    const threadId = asThreadId("thread-codex-spontaneous-exit");
    const revokeSessionToken = vi.fn();
    const gatewaySessionLease = acquireAgentGatewaySessionLease(
      {
        connectionForThread: () => ({
          url: "http://127.0.0.1:48123/mcp",
          bearerToken: "gateway-token",
        }),
        revokeSessionToken,
      },
      threadId,
      "codex",
      AGENT_GATEWAY_NO_CAPABILITIES,
    );
    const context = {
      gatewaySessionLease,
      session: {
        provider: "codex",
        status: "ready",
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-07-14T00:00:00.000Z",
        updatedAt: "2026-07-14T00:00:00.000Z",
      },
      account: { type: "unknown", planType: null, sparkEnabled: true },
      child,
      stdoutFramer: new CodexJsonlFramer(),
      stdinWriter: new CodexJsonlWriter(child.stdin),
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 1,
      stopping: false,
    };
    const internals = manager as unknown as {
      sessions: Map<ThreadId, unknown>;
      attachProcessListeners: (context: unknown) => void;
    };
    internals.sessions.set(threadId, context);
    internals.attachProcessListeners(context);

    child.exitCode = 1;
    child.emit("exit", 1, null);
    child.emit("exit", 1, null);

    expect(revokeSessionToken).toHaveBeenCalledOnce();
    expect(manager.hasSession(threadId)).toBe(false);
    await vi.waitFor(() => expect(internals.sessions.has(threadId)).toBe(false));
    expect(teardownProcessTree).toHaveBeenCalledOnce();
  });
});

describe("classifyCodexStderrLine", () => {
  it("ignores empty lines", () => {
    expect(classifyCodexStderrLine("   ")).toBeNull();
  });

  it.each([
    "2026-02-08T04:24:19.241256Z  WARN codex_core::features: unknown feature key in config: skills",
    JSON.stringify({
      timestamp: "2026-10-15T20:05:38.509122Z",
      level: "WARN",
      fields: {
        message: "ignoring interface.icon_small: icon path must resolve under plugin assets/",
      },
      target: "codex_skills::interface",
    }),
  ])("ignores non-error structured codex logs: %s", (line) => {
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("ignores known benign rollout path errors", () => {
    const line =
      "\u001b[2m2026-02-08T04:24:20.085687Z\u001b[0m \u001b[31mERROR\u001b[0m \u001b[2mcodex_core::rollout::list\u001b[0m: state db missing rollout path for thread 019c3b6c-46b8-7b70-ad23-82f824d161fb";
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("ignores token usage footers emitted during shutdown", () => {
    const line =
      "^CToken usage: total=360,953 input=336,874 (+ 4,219,648 cached) output=24,079 (reasoning 7,982)";
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it("hides OAuth failures of MCP servers from the user's own Codex config", () => {
    for (const server of ["stripe", "polar"]) {
      const line = `\u001b[2m2026-10-14T10:40:19.340108Z\u001b[0m \u001b[31mERROR\u001b[0m \u001b[2mcodex_rmcp_client::oauth::refresh_transaction\u001b[0m: error=failed to refresh OAuth tokens for server ${server}: OAuth refresh token was rejected: Server returned error response: invalid_grant`;
      expect(classifyCodexStderrLine(line)).toBeNull();
      expect(
        classifyCodexStderrLine(
          JSON.stringify({
            timestamp: "2026-10-15T20:05:42.503791Z",
            level: "ERROR",
            fields: { error: `failed to refresh OAuth tokens for server ${server}: invalid_grant` },
            target: "codex_rmcp_client::oauth::refresh_transaction",
          }),
        ),
      ).toBeNull();
    }
  });

  it("keeps MCP OAuth failures that concern Synara's own servers", () => {
    for (const server of ["synara", "supabase_connector"]) {
      const line = `2026-10-14T10:40:19.340108Z ERROR codex_rmcp_client::oauth::refresh_transaction: error=failed to refresh OAuth tokens for server ${server}: invalid_grant`;
      expect(classifyCodexStderrLine(line)).toEqual({ message: line });
      const message = `failed to refresh OAuth tokens for server ${server}: invalid_grant`;
      expect(
        classifyCodexStderrLine(
          JSON.stringify({
            timestamp: "2026-10-15T20:05:42.503791Z",
            level: "ERROR",
            fields: { error: message },
            target: "codex_rmcp_client::oauth::refresh_transaction",
          }),
        ),
      ).toEqual({ message });
    }
  });

  it("keeps unknown structured errors", () => {
    const line = "2026-02-08T04:24:20.085687Z ERROR codex_core::runtime: unrecoverable failure";
    expect(classifyCodexStderrLine(line)).toEqual({
      message: line,
    });
    expect(
      classifyCodexStderrLine(
        JSON.stringify({
          timestamp: "2026-10-15T20:05:42.503791Z",
          level: "ERROR",
          fields: { message: "Permission denied opening the working directory" },
          target: "codex_core::runtime",
        }),
      ),
    ).toEqual({ message: "Permission denied opening the working directory" });
  });

  it("keeps plain stderr messages", () => {
    const line = "fatal: permission denied";
    expect(classifyCodexStderrLine(line)).toEqual({
      message: line,
    });
  });

  it.each([
    "Loading plugins from cache",
    "Connecting to MCP server stripe",
    JSON.stringify({ level: "WARN", message: "Check the project configuration" }),
  ])("keeps non-error plain stderr lines out of the transcript: %s", (line) => {
    expect(classifyCodexStderrLine(line)).toBeNull();
  });

  it.each([
    "thread/resume failed: no rollout found",
    "FATAL: cannot open sandbox",
    "thread 'main' panicked at src/lib.rs:10",
    "Unhandled exception in worker",
    "connection refused by upstream",
    "Access denied for the workspace",
  ])("keeps error-like plain stderr lines: %s", (line) => {
    expect(classifyCodexStderrLine(line)).toEqual({ message: line });
  });

  it("leaves the shared classifier permissive unless the stderr policy is requested", () => {
    expect(classifyCodexStderr("Falling back to the default model")).toEqual({
      kind: "notice",
      message: "Falling back to the default model",
    });
    expect(
      classifyCodexStderr("Falling back to the default model", undefined, {
        errorLikePlainLinesOnly: true,
      }),
    ).toBeNull();
  });

  it("normalizes duplicate tool argument parse failures", () => {
    const line =
      "2026-04-11T23:48:45.012578Z ERROR codex_core::tools::router: error=failed to parse function arguments: duplicate field `yield_time_ms` at line 1 column 114";
    expect(classifyCodexStderrLine(line)).toEqual({
      message: "Tool call failed because the same argument was sent twice (yield_time_ms).",
    });
  });
});

describe("codex CLI version gate", () => {
  it("memoizes the version probe per binary and shares concurrent probes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-version-"));
    const homePath = path.join(dir, "codex-home");
    mkdirSync(homePath, { recursive: true });
    vi.stubEnv("SYNARA_HOME", path.join(dir, "runtime"));

    const isWindows = process.platform === "win32";
    const counterPath = path.join(dir, "calls.log");
    const binaryPath = path.join(dir, isWindows ? "codex.cmd" : "codex.sh");
    writeFileSync(
      binaryPath,
      isWindows
        ? `@echo off\r\necho x>>"${counterPath}"\r\necho codex-cli 9.9.9\r\n`
        : `#!/bin/sh\necho x >> "${counterPath}"\necho "codex-cli 9.9.9"\n`,
      { mode: 0o755 },
    );
    const probeCount = () => {
      try {
        return readFileSync(counterPath, "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    };

    const { assertSupportedCodexCliVersion, reset } = __codexCliVersionGateTesting;
    reset();
    try {
      await Promise.all([
        assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath }),
        assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath }),
      ]);
      expect(probeCount()).toBe(1);

      await assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath });
      expect(probeCount()).toBe(1);

      await expect(
        assertSupportedCodexCliVersion({
          binaryPath,
          cwd: path.join(dir, "missing"),
          homePath,
        }),
      ).rejects.toThrow(formatMissingCodexWorkingDirectoryError(path.join(dir, "missing")));
      expect(probeCount()).toBe(1);

      // An expired verdict re-probes.
      reset();
      await assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath });
      expect(probeCount()).toBe(2);
    } finally {
      reset();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not reuse a general-version verdict for the stricter Auto floor", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-version-auto-floor-"));
    const homePath = path.join(dir, "codex-home");
    mkdirSync(homePath, { recursive: true });
    vi.stubEnv("SYNARA_HOME", path.join(dir, "runtime"));

    const isWindows = process.platform === "win32";
    const counterPath = path.join(dir, "calls.log");
    const binaryPath = path.join(dir, isWindows ? "codex.cmd" : "codex.sh");
    writeFileSync(
      binaryPath,
      isWindows
        ? `@echo off\r\necho x>>"${counterPath}"\r\necho codex-cli 0.105.0\r\n`
        : `#!/bin/sh\necho x >> "${counterPath}"\necho "codex-cli 0.105.0"\n`,
      { mode: 0o755 },
    );
    const probeCount = () => {
      try {
        return readFileSync(counterPath, "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    };

    const { assertSupportedCodexCliVersion, reset } = __codexCliVersionGateTesting;
    reset();
    try {
      await assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath });
      await expect(
        assertSupportedCodexCliVersion({
          binaryPath,
          cwd: dir,
          homePath,
          minimumVersion: MINIMUM_CODEX_AUTO_REVIEW_CLI_VERSION,
        }),
      ).rejects.toThrow(MINIMUM_CODEX_AUTO_REVIEW_CLI_VERSION);
      expect(probeCount()).toBe(2);
    } finally {
      reset();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the Codex CLI version cannot be parsed", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-version-auto-unknown-"));
    const homePath = path.join(dir, "codex-home");
    mkdirSync(homePath, { recursive: true });
    vi.stubEnv("SYNARA_HOME", path.join(dir, "runtime"));

    const isWindows = process.platform === "win32";
    const binaryPath = path.join(dir, isWindows ? "codex.cmd" : "codex.sh");
    writeFileSync(
      binaryPath,
      isWindows
        ? "@echo off\r\necho codex-cli development\r\n"
        : '#!/bin/sh\necho "codex-cli development"\n',
      { mode: 0o755 },
    );

    const { assertSupportedCodexCliVersion, reset } = __codexCliVersionGateTesting;
    reset();
    try {
      await expect(
        assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath }),
      ).rejects.toThrow(CODEX_CLI_UNPARSEABLE_VERSION_MESSAGE);
      await expect(
        assertSupportedCodexCliVersion({
          binaryPath,
          cwd: dir,
          homePath,
          minimumVersion: MINIMUM_CODEX_AUTO_REVIEW_CLI_VERSION,
        }),
      ).rejects.toThrow(`Auto mode requires v${MINIMUM_CODEX_AUTO_REVIEW_CLI_VERSION} or newer`);
      await expect(
        assertSupportedCodexCliVersion({
          binaryPath,
          cwd: dir,
          homePath,
          minimumVersion: MINIMUM_CODEX_EXCLUDE_TURNS_CLI_VERSION,
          minimumVersionRequirement: "Codex thread resume and fork",
        }),
      ).rejects.toThrow(
        `Codex thread resume and fork requires v${MINIMUM_CODEX_EXCLUDE_TURNS_CLI_VERSION} or newer`,
      );
    } finally {
      reset();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-probes when a PATH-resolved codex is replaced behind the same bare name", async () => {
    // The production default is the bare name `codex`, so the fingerprint is only useful if it
    // survives PATH resolution. It is taken from the same env object handed to the spawn a few
    // lines later, which is what keeps it pointed at the binary actually being probed even when
    // that env carries a login-shell PATH the process itself never had.
    const dir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-version-path-"));
    const homePath = path.join(dir, "codex-home");
    mkdirSync(homePath, { recursive: true });
    vi.stubEnv("SYNARA_HOME", path.join(dir, "runtime"));
    // This test owns PATH resolution. A Synara-launched test process may inherit
    // the managed Codex bin directory, which buildCodexProcessEnv deliberately
    // prepends and would make the real managed binary win over this fake one.

    const isWindows = process.platform === "win32";
    const binaryPath = path.join(dir, isWindows ? "codex.cmd" : "codex");
    const writeBinary = (version: string, filler: string) => {
      writeFileSync(
        binaryPath,
        isWindows
          ? `@echo off\r\nrem ${filler}\r\necho codex-cli ${version}\r\n`
          : `#!/bin/sh\n# ${filler}\necho "codex-cli ${version}"\n`,
        { mode: 0o755 },
      );
    };
    // Prepended, so this copy wins over any real codex on the machine.
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);

    const { assertSupportedCodexCliVersion, reset } = __codexCliVersionGateTesting;
    reset();
    try {
      writeBinary("9.9.9", "original");
      await assertSupportedCodexCliVersion({ binaryPath: "codex", cwd: dir, homePath });

      writeBinary("0.1.0", "replaced-in-place-by-a-downgrade");
      await expect(
        assertSupportedCodexCliVersion({ binaryPath: "codex", cwd: dir, homePath }),
      ).rejects.toThrow(/too old for Synara/);
    } finally {
      reset();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an unsupported codex version without caching the failure", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-version-old-"));
    const homePath = path.join(dir, "codex-home");
    mkdirSync(homePath, { recursive: true });
    vi.stubEnv("SYNARA_HOME", path.join(dir, "runtime"));

    const isWindows = process.platform === "win32";
    const counterPath = path.join(dir, "calls.log");
    const binaryPath = path.join(dir, isWindows ? "codex.cmd" : "codex.sh");
    writeFileSync(
      binaryPath,
      isWindows
        ? `@echo off\r\necho x>>"${counterPath}"\r\necho codex-cli 0.1.0\r\n`
        : `#!/bin/sh\necho x >> "${counterPath}"\necho "codex-cli 0.1.0"\n`,
      { mode: 0o755 },
    );
    const probeCount = () => {
      try {
        return readFileSync(counterPath, "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    };

    const { assertSupportedCodexCliVersion, reset } = __codexCliVersionGateTesting;
    reset();
    try {
      await expect(
        assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath }),
      ).rejects.toThrow(/too old for Synara/);
      await expect(
        assertSupportedCodexCliVersion({ binaryPath, cwd: dir, homePath }),
      ).rejects.toThrow(/too old for Synara/);
      expect(probeCount()).toBe(2);
    } finally {
      reset();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildCodexProcessEnv", () => {
  it("hydrates the active custom provider env_key from the effective CODEX_HOME", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-env-"));
    vi.stubEnv("SYNARA_HOME", path.join(tempDir, "runtime"));
    try {
      writeFileSync(
        path.join(tempDir, "config.toml"),
        [
          'model_provider = "my-company-proxy"',
          "",
          '[model_providers."my-company-proxy"]',
          'env_key = "MY_COMPANY_PROXY_KEY"',
        ].join("\n"),
        "utf8",
      );

      const readEnvironment = vi.fn(() => ({
        PATH: "/opt/homebrew/bin:/usr/bin",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        MY_COMPANY_PROXY_KEY: "proxy-secret",
      }));

      const env = await buildCodexProcessEnv({
        env: {
          SHELL: "/bin/zsh",
          PATH: "/usr/bin",
          SYNARA_HOME: process.env.SYNARA_HOME,
        },
        homePath: tempDir,
        platform: "darwin",
        readEnvironment,
      });

      expect(readEnvironment).toHaveBeenCalledWith("/bin/zsh", [
        "PATH",
        "SSH_AUTH_SOCK",
        "MY_COMPANY_PROXY_KEY",
      ]);
      expect(env.CODEX_HOME).toBe(tempDir);
      expect(env.MY_COMPANY_PROXY_KEY).toBe("proxy-secret");
      expect(env.PATH).toBe("/opt/homebrew/bin:/usr/bin");
    } finally {
      vi.unstubAllEnvs();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not read shell env when the provider key is already present", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-existing-key-"));
    const codexHome = path.join(tempDir, "home");
    mkdirSync(codexHome);
    writeFileSync(
      path.join(codexHome, "config.toml"),
      'model_provider = "proxy"\n[model_providers.proxy]\nenv_key = "AZURE_OPENAI_API_KEY"\n',
    );
    const readEnvironment = vi.fn();
    try {
      const env = await buildCodexProcessEnv({
        env: {
          SHELL: "/bin/zsh",
          PATH: "/usr/bin",
          CODEX_HOME: codexHome,
          SYNARA_HOME: path.join(tempDir, "runtime"),
          AZURE_OPENAI_API_KEY: "existing-secret",
        },
        platform: "darwin",
        readEnvironment,
      });

      expect(readEnvironment).not.toHaveBeenCalled();
      expect(env.AZURE_OPENAI_API_KEY).toBe("existing-secret");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps the private desktop browser host out of the Codex process", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "synara-codex-private-host-"));
    const codexHome = path.join(tempDir, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    try {
      const env = await buildCodexProcessEnv({
        env: {
          CODEX_HOME: codexHome,
          SYNARA_HOME: tempDir,
          SYNARA_BROWSER_HOST_PIPE_PATH: "/tmp/synara-browser-host.sock",
          SYNARA_BROWSER_USE_PIPE_PATH: "/tmp/legacy-browser-use.sock",
          SYNARA_BROWSER_HOST_CAPABILITY: "desktop-capability",
          SYNARA_BROWSER_HOST_CAPABILITY_FD: "3",
          NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS: "/tmp/existing.sock",
        },
        platform: "darwin",
      });

      expect(env.SYNARA_BROWSER_HOST_PIPE_PATH).toBeUndefined();
      expect(env.SYNARA_BROWSER_USE_PIPE_PATH).toBeUndefined();
      expect(env.SYNARA_BROWSER_HOST_CAPABILITY).toBeUndefined();
      expect(env.SYNARA_BROWSER_HOST_CAPABILITY_FD).toBeUndefined();
      expect(env.NODE_REPL_SANDBOX_ALLOWED_UNIX_SOCKETS).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("handleStdoutLine", () => {
  it("ignores multiline and standalone JSON leaked from command output", () => {
    const { manager, context, emitEvent } = createProcessOutputHarness();
    const handleStdoutLine = (
      manager as unknown as {
        handleStdoutLine: (context: unknown, line: string) => void;
      }
    ).handleStdoutLine.bind(manager);

    for (const line of ["{", "[", '{"scripts": {', "{}", "[]", '{"name":"synara"}']) {
      handleStdoutLine(context, line);
    }

    expect(emitEvent).not.toHaveBeenCalled();
  });
});

describe("normalizeCodexModelSlug", () => {
  it("prefers codex id when model differs", () => {
    expect(normalizeCodexModelSlug("gpt-5.3", "gpt-5.3-codex")).toBe("gpt-5.3-codex");
  });
});

describe("isRecoverableThreadResumeError", () => {
  it("matches not-found resume errors", () => {
    expect(
      isRecoverableThreadResumeError(new Error("thread/resume failed: thread not found")),
    ).toBe(true);
  });

  it("matches Codex rollout-missing resume errors", () => {
    expect(
      isRecoverableThreadResumeError(
        new Error("thread/resume failed: no rollout found for thread id 01a09c5e"),
      ),
    ).toBe(true);
  });

  it("ignores non-resume errors", () => {
    expect(
      isRecoverableThreadResumeError(new Error("thread/start failed: permission denied")),
    ).toBe(false);
  });

  it("ignores non-recoverable resume errors", () => {
    expect(
      isRecoverableThreadResumeError(
        new Error("thread/resume failed: timed out waiting for server"),
      ),
    ).toBe(false);
  });
});

describe("buildCodexThreadOpenRequest", () => {
  const sessionOverrides = {
    model: null,
    cwd: "/tmp/project",
    approvalPolicy: "never" as const,
    approvalsReviewer: "user" as const,
    sandbox: "danger-full-access" as const,
  };

  it("starts a fresh thread with raw events disabled", () => {
    const request = buildCodexThreadOpenRequest({ sessionOverrides });
    expect(request).toEqual({
      method: "thread/start",
      params: {
        ...sessionOverrides,
        experimentalRawEvents: false,
      },
    });
    expect(request.params).not.toHaveProperty("excludeTurns");
  });

  it("rejects conflicting resume and fork sources", () => {
    expect(() =>
      buildCodexThreadOpenRequest({
        forkSourceThreadId: "fork-source",
        resumeThreadId: "resume-source",
        sessionOverrides,
      }),
    ).toThrow("cannot resume and fork at the same time");
  });
});

describe("resolveCodexThreadOpenMinimumVersion", () => {
  it("keeps fresh starts on their existing floor and merges stricter capability floors", () => {
    expect(
      resolveCodexThreadOpenMinimumVersion({
        runtimeMode: "full-access",
        threadOpenMethod: "thread/start",
      }),
    ).toBeUndefined();
    expect(
      resolveCodexThreadOpenMinimumVersion({
        runtimeMode: "auto",
        threadOpenMethod: "thread/start",
      }),
    ).toBe(MINIMUM_CODEX_AUTO_REVIEW_CLI_VERSION);
    for (const threadOpenMethod of ["thread/resume", "thread/fork"] as const) {
      expect(
        resolveCodexThreadOpenMinimumVersion({
          runtimeMode: "full-access",
          threadOpenMethod,
        }),
      ).toBe(MINIMUM_CODEX_EXCLUDE_TURNS_CLI_VERSION);
      expect(resolveCodexThreadOpenMinimumVersion({ runtimeMode: "auto", threadOpenMethod })).toBe(
        MINIMUM_CODEX_EXCLUDE_TURNS_CLI_VERSION,
      );
    }
  });
});

describe("resolveCodexAppServerRequestTimeoutMs", () => {
  it("allows historical opens to outlive the ordinary request deadline", () => {
    expect(resolveCodexAppServerRequestTimeoutMs("thread/resume")).toBe(30_000);
    expect(resolveCodexAppServerRequestTimeoutMs("thread/fork")).toBe(30_000);
    expect(resolveCodexAppServerRequestTimeoutMs("thread/start")).toBe(20_000);
    expect(resolveCodexAppServerRequestTimeoutMs("account/read")).toBe(20_000);
  });
});

describe("shouldWarnCodexFreshStartWithoutResume", () => {
  it("warns only when a previously bound thread is opened with thread/start", () => {
    expect(
      shouldWarnCodexFreshStartWithoutResume({
        threadOpenMethod: "thread/start",
        previouslyBound: true,
      }),
    ).toBe(true);
    expect(
      shouldWarnCodexFreshStartWithoutResume({
        threadOpenMethod: "thread/start",
        previouslyBound: false,
      }),
    ).toBe(false);
    expect(
      shouldWarnCodexFreshStartWithoutResume({
        threadOpenMethod: "thread/resume",
        previouslyBound: true,
      }),
    ).toBe(false);
  });
});

describe("formatCodexThreadResumeError", () => {
  it("explains how to resolve an active writer conflict", () => {
    const formatted = formatCodexThreadResumeError(
      new Error("thread/resume failed: thread external-thread already has an active writer"),
      "external-thread",
    );

    expect(formatted.message).toBe(
      "Codex thread external-thread is open in another Codex client. Close that client before continuing the original thread, or import it as a copy instead.",
    );
  });

  it("preserves unrelated resume errors", () => {
    const original = new Error("thread/resume failed: permission denied");
    expect(formatCodexThreadResumeError(original, "external-thread")).toBe(original);
  });
});

describe("readCodexAccountSnapshot", () => {
  it("disables spark for chatgpt plus accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "chatgpt",
        email: "plus@example.com",
        planType: "plus",
      }),
    ).toEqual({
      type: "chatgpt",
      planType: "plus",
      sparkEnabled: false,
    });
  });

  it("keeps spark enabled for api key accounts", () => {
    expect(
      readCodexAccountSnapshot({
        type: "apiKey",
      }),
    ).toEqual({
      type: "apiKey",
      planType: null,
      sparkEnabled: true,
    });
  });
});

describe("resolveCodexModelForAccount", () => {
  it("falls back from spark to default for unsupported chatgpt plans", () => {
    expect(
      resolveCodexModelForAccount("gpt-5.3-codex-spark", {
        type: "chatgpt",
        planType: "plus",
        sparkEnabled: false,
      }),
    ).toBe(DEFAULT_MODEL_BY_PROVIDER.codex);
  });

  it("keeps spark for supported plans", () => {
    expect(
      resolveCodexModelForAccount("gpt-5.3-codex-spark", {
        type: "chatgpt",
        planType: "pro",
        sparkEnabled: true,
      }),
    ).toBe("gpt-5.3-codex-spark");
  });
});

describe("startSession", () => {
  it("keeps mirrored user-config notices out of stderr warnings while retaining real project warnings", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "synara-codex-config-notice-"));
    const configPath = path.join(root, "config.toml");
    writeFileSync(configPath, 'notify = ["echo"]\n');
    const authTracking = prepareCodexAuthTracking({ env: { ...process.env }, homePath: root });
    const fake = createSyntheticCodexAppServer();
    const { manager } = createSyntheticCodexManager(fake);
    vi.spyOn(
      manager as unknown as { buildSessionProcess: () => Promise<unknown> },
      "buildSessionProcess",
    ).mockResolvedValue({
      env: {},
      configOverrides: [],
      authTracking,
      authFingerprint: readCodexPreparedAuthTrackingFingerprint(authTracking),
    });
    try {
      await manager.startSession({
        threadId: asThreadId("config-notice-thread"),
        provider: "codex",
        providerOptions: { codex: { homePath: root } },
        cwd: root,
        runtimeMode: "full-access",
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
      });
      const warnings: string[] = [];
      manager.on("event", (event) => {
        if (event.method === "process/stderr" && event.message) warnings.push(event.message);
      });
      const notice = (file: string) =>
        `Ignored unsupported project-local config keys in ${file}: notify. If you want these settings to apply, manually set them in your user-level config.toml.`;
      const stderr = fake.children[0]!.stderr;
      const emit = (message: string) =>
        stderr.emit(
          "data",
          Buffer.from(
            `${JSON.stringify({
              timestamp: "2026-11-07T20:10:07.720750Z",
              level: "ERROR",
              target: "codex_app_server",
              fields: { message },
            })}\n`,
          ),
        );
      emit(notice(configPath));
      const projectWarning = notice(path.join(root, "project", ".codex", "config.toml"));
      emit(projectWarning);
      const invalidConfig = `Cannot parse ${configPath}: invalid TOML`;
      emit(invalidConfig);
      expect(warnings).toEqual([projectWarning, invalidConfig]);
      expect(readFileSync(configPath, "utf8")).toBe('notify = ["echo"]\n');
    } finally {
      await manager.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resumes a synthetic large-history thread across restart without replay or payload exposure", async () => {
    const fake = createSyntheticCodexAppServer();
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-large-resume-"));
    const beforeFingerprint = fake.historyFingerprint();
    const beforeTranscript = fake.transcriptSnapshot();
    const first = createSyntheticCodexManager(fake);
    const second = createSyntheticCodexManager(fake);
    const eventMessages: string[] = [];
    first.manager.on("event", (event) => {
      if (event.message) eventMessages.push(event.message);
    });
    second.manager.on("event", (event) => {
      if (event.message) eventMessages.push(event.message);
    });

    try {
      const fullHistoryFrame = fake.buildFullHistoryFrame(99, "provider-thread");
      expect(fullHistoryFrame).toHaveLength(16_842_744);
      expect(() => new CodexJsonlFramer().push(fullHistoryFrame)).toThrowError(
        expect.objectContaining({
          reason: "frame-too-large",
          observedBytes: 16_842_743,
          maxBytes: 16_777_216,
        }),
      );
      const firstSession = await first.manager.startSession({
        threadId: asThreadId("thread-synthetic-restart"),
        provider: "codex",
        runtimeMode: "full-access",
        cwd,
        resumeCursor: { threadId: "provider-thread" },
        expectedCodexContinuationGeneration: SYNTHETIC_CONTINUATION_GENERATION,
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
      });
      expect(firstSession).toMatchObject({
        status: "ready",
        resumeCursor: { threadId: "provider-thread" },
      });
      await first.manager.sendTurn({
        threadId: firstSession.threadId,
        input: "Unfinished original turn",
      });
      await first.manager.stopSession(firstSession.threadId);

      const resumedSession = await second.manager.startSession({
        threadId: asThreadId("thread-synthetic-restart"),
        provider: "codex",
        runtimeMode: "full-access",
        cwd,
        resumeCursor: firstSession.resumeCursor,
        expectedCodexContinuationGeneration: SYNTHETIC_CONTINUATION_GENERATION,
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
      });
      expect(resumedSession).toMatchObject({
        status: "ready",
        resumeCursor: { threadId: "provider-thread" },
      });
      expect(resumedSession.lastError).toBeUndefined();
      await second.manager.sendTurn({
        threadId: resumedSession.threadId,
        input: "Follow-up after restart",
      });

      const initializeRequests = fake.requests.filter((request) => request.method === "initialize");
      expect(initializeRequests).toHaveLength(2);
      for (const request of initializeRequests) {
        expect(request.params).toMatchObject({ capabilities: { experimentalApi: true } });
      }
      const historicalRequests = fake.requests.filter(
        (request) => request.method === "thread/resume",
      );
      expect(historicalRequests).toHaveLength(2);
      expect(historicalRequests.every((request) => request.params?.excludeTurns === true)).toBe(
        true,
      );
      expect(fake.requests.filter((request) => request.method === "thread/start")).toEqual([]);
      const turnRequests = fake.requests.filter((request) => request.method === "turn/start");
      expect(turnRequests).toHaveLength(2);
      const serializedTurns = JSON.stringify(turnRequests);
      expect(serializedTurns.match(/Unfinished original turn/g)).toHaveLength(1);
      expect(serializedTurns.match(/Follow-up after restart/g)).toHaveLength(1);
      expect(fake.oversizedResponseCount).toBe(0);
      expect(fake.historicalResponses).toHaveLength(2);
      expect(fake.historicalResponses.every((response) => !("turns" in response.thread))).toBe(
        true,
      );
      expect(
        Buffer.byteLength(JSON.stringify({ id: 1, result: fake.historicalResponses[0] }) + "\n"),
      ).toBeLessThan(16_777_216);
      expect(fake.historyFingerprint()).toBe(beforeFingerprint);
      expect(fake.transcriptSnapshot()).toEqual(beforeTranscript);
      expect(fake.transcriptSnapshot().map((entry) => entry.role)).toEqual(["user", "assistant"]);
      expect(eventMessages.join("\n")).not.toContain(fake.historySentinel);
      expect(JSON.stringify(fake.requests)).not.toContain(fake.historySentinel);
      expect(first.teardownProcessTree).toHaveBeenCalledTimes(1);
    } finally {
      await first.manager.stopAll();
      await second.manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("forks a synthetic large-history thread with a metadata-only response", async () => {
    const fake = createSyntheticCodexAppServer();
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-large-fork-"));
    const { manager } = createSyntheticCodexManager(fake);

    try {
      const session = await manager.startSession({
        threadId: asThreadId("thread-synthetic-fork"),
        provider: "codex",
        runtimeMode: "auto",
        cwd,
        forkSourceResumeCursor: { threadId: "provider-source-thread" },
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
      });

      expect(session).toMatchObject({
        status: "ready",
        resumeCursor: { threadId: "provider-source-thread-forked" },
      });
      expect(fake.requests.filter((request) => request.method === "thread/fork")).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({
            threadId: "provider-source-thread",
            excludeTurns: true,
          }),
        }),
      ]);
      expect(fake.oversizedResponseCount).toBe(0);
    } finally {
      await manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps the oversized resume error primary through start failure, exit, and repeated stop", async () => {
    const fake = createSyntheticCodexAppServer({ forceFullHistoryResponse: true });
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-root-cause-"));
    const { manager, teardownProcessTree } = createSyntheticCodexManager(fake);
    const events: Array<{ kind: string; method: string; message?: string }> = [];
    manager.on("event", (event) => {
      events.push({
        kind: event.kind,
        method: event.method,
        ...(event.message ? { message: event.message } : {}),
      });
    });
    const expectedMessage =
      "Codex app-server JSONL frame exceeded its byte limit (16842743/16777216). Operation: thread/resume.";

    try {
      const startError = await manager
        .startSession({
          threadId: asThreadId("thread-synthetic-root-cause"),
          provider: "codex",
          runtimeMode: "full-access",
          cwd,
          resumeCursor: { threadId: "provider-thread" },
          expectedCodexContinuationGeneration: SYNTHETIC_CONTINUATION_GENERATION,
          agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
        })
        .catch((error: unknown) => error);
      expect(startError).toBeInstanceOf(Error);
      expect(startError).toMatchObject({
        message: expectedMessage,
        cause: expect.objectContaining({
          message: "Codex app-server JSONL frame exceeded its byte limit (16842743/16777216).",
        }),
      });

      const errorSurface: string[] = [];
      const seenErrors = new Set<Error>();
      let currentError: unknown = startError;
      while (currentError instanceof Error && !seenErrors.has(currentError)) {
        seenErrors.add(currentError);
        errorSurface.push(currentError.message);
        currentError = currentError.cause;
      }
      expect(errorSurface.join("\n")).not.toContain(fake.historySentinel);

      expect(fake.oversizedResponseCount).toBe(1);
      expect(events.filter((event) => event.kind === "error")).toEqual([
        {
          kind: "error",
          method: "protocol/transportError",
          message: expectedMessage,
        },
      ]);
      expect(events.some((event) => event.message?.includes("Session stopped before"))).toBe(false);
      expect(events.map((event) => event.message).join("\n")).not.toContain(fake.historySentinel);
      expect(teardownProcessTree).toHaveBeenCalledTimes(1);
      expect(manager.hasSession(asThreadId("thread-synthetic-root-cause"))).toBe(false);

      fake.children[0]?.emit("exit", 1, null);
      await manager.stopSession(asThreadId("thread-synthetic-root-cause"));
      expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
      expect(teardownProcessTree).toHaveBeenCalledTimes(1);
    } finally {
      await manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps failed fork cleanup visible after an oversized historical response", async () => {
    const fake = createSyntheticCodexAppServer({ forceFullHistoryResponse: true });
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-fork-cleanup-"));
    const { manager, teardownProcessTree } = createSyntheticCodexManager(fake);
    const threadId = asThreadId("thread-synthetic-fork-cleanup");
    teardownProcessTree
      .mockRejectedValueOnce(new Error("rootExited=false; surviving fork process remains"))
      .mockResolvedValueOnce({
        escalated: true,
        signalErrors: [],
      });

    try {
      const error = await manager
        .forkThread({
          sourceThreadId: asThreadId("thread-synthetic-fork-source"),
          sourceResumeCursor: { threadId: "provider-source-thread" },
          threadId,
          runtimeMode: "full-access",
          cwd,
          expectedCodexContinuationGeneration: SYNTHETIC_CONTINUATION_GENERATION,
        })
        .catch((error: unknown) => error);

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        message: expect.stringContaining("Failed to prove Codex app-server process-tree exit"),
      });
      expect(fake.oversizedResponseCount).toBe(1);
      expect(manager.hasSession(threadId)).toBe(false);
      expect(
        (
          manager as unknown as {
            sessions: Map<ThreadId, { terminalFailure?: { message: string } }>;
          }
        ).sessions.get(threadId)?.terminalFailure?.message,
      ).toBe(
        "Codex app-server JSONL frame exceeded its byte limit (16842743/16777216). Operation: thread/fork.",
      );
    } finally {
      await manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
    expect(teardownProcessTree).toHaveBeenCalledTimes(2);
  });

  it("emits session/started after any successful thread open", () => {
    const manager = new CodexAppServerManager();
    const methods: string[] = [];
    manager.on("event", (event) => {
      methods.push(event.method);
    });
    const context = {
      session: {
        provider: "codex" as const,
        status: "connecting" as const,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        resumeCursor: undefined as unknown,
      },
    };

    for (const threadOpenMethod of ["thread/start", "thread/resume", "thread/fork"] as const) {
      methods.length = 0;
      (
        manager as unknown as {
          markSessionReadyAfterThreadOpen: (
            context: unknown,
            input: { threadOpenMethod: string; providerThreadId: string },
          ) => void;
        }
      ).markSessionReadyAfterThreadOpen(context, {
        threadOpenMethod,
        providerThreadId: "native-thread-1",
      });
      expect(methods).toEqual(["session/threadOpenResolved", "session/ready", "session/started"]);
      expect(context.session.status).toBe("ready");
      expect(context.session.resumeCursor).toEqual({ threadId: "native-thread-1" });
    }
  });

  it("inspects session options without invoking lifecycle listing", () => {
    const manager = new CodexAppServerManager();
    const threadId = asThreadId("thread-read-only-inspection");
    const session = {
      provider: "codex" as const,
      status: "ready" as const,
      threadId,
      runtimeMode: "full-access" as const,
      providerInstanceId: "codex_work",
      createdAt: "2026-07-11T00:00:00.000Z",
      updatedAt: "2026-07-11T00:00:00.000Z",
    };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, {
      session,
      codexOptions: { homePath: "/tmp/codex-work", accountId: "work" },
    });

    expect(manager.inspectSessions()).toEqual([
      {
        session,
        codexOptions: { homePath: "/tmp/codex-work", accountId: "work" },
      },
    ]);
  });

  it("omits stale-auth session homes from read-only inspection", () => {
    const authHome = mkdtempSync(path.join(os.tmpdir(), "synara-codex-auth-inspection-"));
    const authPath = path.join(authHome, "auth.json");
    writeFileSync(
      authPath,
      '{"auth_mode":"chatgpt","tokens":{"account_id":"workspace-first"}}',
      "utf8",
    );
    const codexOptions = { homePath: authHome, accountId: "work" };
    const authTracking = prepareCodexAuthTracking(codexOptions);
    const manager = new CodexAppServerManager();
    const threadId = asThreadId("thread-stale-auth-inspection");
    const session = {
      provider: "codex" as const,
      status: "ready" as const,
      threadId,
      runtimeMode: "full-access" as const,
      providerInstanceId: "codex_work",
      createdAt: "2026-07-11T00:00:00.000Z",
      updatedAt: "2026-07-11T00:00:00.000Z",
    };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, {
      session,
      codexOptions,
      authTracking,
      authFingerprint: readCodexPreparedAuthTrackingFingerprint(authTracking),
    });

    try {
      writeFileSync(
        authPath,
        '{"auth_mode":"chatgpt","tokens":{"account_id":"workspace-second"}}',
        "utf8",
      );
      expect(manager.inspectSessions()).toEqual([]);
    } finally {
      rmSync(authHome, { recursive: true, force: true });
    }
  });

  it("retains inspected session homes across same-account token rotation", () => {
    const authHome = mkdtempSync(path.join(os.tmpdir(), "synara-codex-auth-rotation-"));
    const authPath = path.join(authHome, "auth.json");
    const auth = (accessToken: string) =>
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { account_id: "workspace-stable", access_token: accessToken },
      });
    writeFileSync(authPath, auth("access-1"), "utf8");
    const codexOptions = { homePath: authHome, accountId: "work" };
    const authTracking = prepareCodexAuthTracking(codexOptions);
    const manager = new CodexAppServerManager();
    const threadId = asThreadId("thread-same-auth-inspection");
    const session = {
      provider: "codex" as const,
      status: "ready" as const,
      threadId,
      runtimeMode: "full-access" as const,
      createdAt: "2026-07-11T00:00:00.000Z",
      updatedAt: "2026-07-11T00:00:00.000Z",
    };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, {
      session,
      codexOptions,
      authTracking,
      authFingerprint: readCodexPreparedAuthTrackingFingerprint(authTracking),
    });

    try {
      writeFileSync(authPath, auth("access-2"), "utf8");
      expect(manager.inspectSessions()).toEqual([{ session, codexOptions }]);
    } finally {
      rmSync(authHome, { recursive: true, force: true });
    }
  });

  it("fails session start with missing-cwd guidance instead of missing Codex CLI", async () => {
    const manager = new CodexAppServerManager();
    const events: Array<{ method: string; kind: string; message?: string }> = [];
    manager.on("event", (event) => {
      events.push({
        method: event.method,
        kind: event.kind,
        ...(event.message ? { message: event.message } : {}),
      });
    });
    const missingCwd = path.join(
      os.tmpdir(),
      `synara-missing-session-cwd-${randomUUID()}`,
      "old-project",
    );

    try {
      await expect(
        manager.startSession({
          threadId: asThreadId("thread-missing-cwd"),
          provider: "codex",
          runtimeMode: "full-access",
          cwd: missingCwd,
          agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
          providerOptions: {
            codex: {
              binaryPath: process.execPath,
            },
          },
        }),
      ).rejects.toThrow(formatMissingCodexWorkingDirectoryError(missingCwd));
      expect(events).toEqual([
        {
          method: "session/startFailed",
          kind: "error",
          message: formatMissingCodexWorkingDirectoryError(missingCwd),
        },
      ]);
      expect(events[0]?.message).not.toMatch(/not installed|not executable/i);
    } finally {
      await manager.stopAll();
    }
  });

  it("requires a Codex CLI version with AI approval-review support for auto mode", async () => {
    const manager = new CodexAppServerManager();
    const versionCheck = vi
      .spyOn(
        manager as unknown as {
          assertSupportedCodexCliVersion: (input: {
            binaryPath: string;
            cwd: string;
            homePath?: string;
            minimumVersion?: string;
          }) => void;
        },
        "assertSupportedCodexCliVersion",
      )
      .mockImplementation((input) => {
        expect(input.minimumVersion).toBe(MINIMUM_CODEX_AUTO_REVIEW_CLI_VERSION);
        throw new Error("Codex Auto version gate");
      });

    try {
      await expect(
        manager.startSession({
          threadId: asThreadId("thread-auto-version"),
          provider: "codex",
          runtimeMode: "auto",
          cwd: process.cwd(),
          agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
        }),
      ).rejects.toThrow("Codex Auto version gate");
      expect(versionCheck).toHaveBeenCalledTimes(1);
    } finally {
      versionCheck.mockRestore();
      await manager.stopAll();
    }
  });

  it("requires excludeTurns support before spawning a resumed Codex session", async () => {
    const spawnAppServer = vi.fn(() => {
      throw new Error("Version gate must run before spawning Codex");
    });
    const manager = new CodexAppServerManager(undefined, { spawnAppServer });
    const versionCheck = vi
      .spyOn(
        manager as unknown as {
          assertSupportedCodexCliVersion: (input: {
            binaryPath: string;
            cwd: string;
            homePath?: string;
            minimumVersion?: string;
            minimumVersionRequirement?: string;
          }) => void;
        },
        "assertSupportedCodexCliVersion",
      )
      .mockImplementation((input) => {
        expect(input.minimumVersion).toBe(MINIMUM_CODEX_EXCLUDE_TURNS_CLI_VERSION);
        expect(input.minimumVersionRequirement).toMatch(/resume|fork/i);
        throw new Error("Codex excludeTurns version gate");
      });

    try {
      await expect(
        manager.startSession({
          threadId: asThreadId("thread-resume-version"),
          provider: "codex",
          runtimeMode: "full-access",
          resumeCursor: { threadId: "provider-thread" },
          expectedCodexContinuationGeneration: "00000000-0000-4000-8000-000000000000",
          agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
        }),
      ).rejects.toThrow("Codex excludeTurns version gate");
      expect(versionCheck).toHaveBeenCalledTimes(1);
      expect(spawnAppServer).not.toHaveBeenCalled();
    } finally {
      versionCheck.mockRestore();
      await manager.stopAll();
    }
  });

  it("requires excludeTurns support before spawning a forked Codex session", async () => {
    const spawnAppServer = vi.fn(() => {
      throw new Error("Version gate must run before spawning Codex");
    });
    const manager = new CodexAppServerManager(undefined, { spawnAppServer });
    const versionCheck = vi
      .spyOn(
        manager as unknown as {
          assertSupportedCodexCliVersion: (input: {
            binaryPath: string;
            cwd: string;
            homePath?: string;
            minimumVersion?: string;
            minimumVersionRequirement?: string;
          }) => void;
        },
        "assertSupportedCodexCliVersion",
      )
      .mockImplementation((input) => {
        expect(input.minimumVersion).toBe(MINIMUM_CODEX_EXCLUDE_TURNS_CLI_VERSION);
        expect(input.minimumVersionRequirement).toMatch(/resume|fork/i);
        throw new Error("Codex fork excludeTurns version gate");
      });

    try {
      await expect(
        manager.forkThread({
          sourceThreadId: asThreadId("source-thread"),
          sourceResumeCursor: { threadId: "provider-source-thread" },
          threadId: asThreadId("thread-fork-version"),
          runtimeMode: "full-access",
          expectedCodexContinuationGeneration: "00000000-0000-4000-8000-000000000000",
        }),
      ).rejects.toThrow("Codex fork excludeTurns version gate");
      expect(versionCheck).toHaveBeenCalledTimes(1);
      expect(spawnAppServer).not.toHaveBeenCalled();
    } finally {
      versionCheck.mockRestore();
      await manager.stopAll();
    }
  });
});

it("requires a Codex version with exact MCP call metadata before starting a gateway runtime", async () => {
  const manager = new CodexAppServerManager(undefined, {
    agentGatewayMcp: {
      endpointUrl: () => "http://localhost/mcp",
      acquireSessionLease: () => {
        throw new Error("must not acquire before the version gate");
      },
    },
  });
  const gate = vi
    .spyOn(
      manager as unknown as {
        assertSupportedCodexCliVersion: (input: { minimumVersion?: string }) => Promise<void>;
      },
      "assertSupportedCodexCliVersion",
    )
    .mockImplementation(async (input) => {
      expect(input.minimumVersion).toBe("0.153.0");
      throw new Error("native MCP metadata version gate");
    });
  await expect(
    manager.startSession({
      threadId: asThreadId("native-gateway-version"),
      runtimeMode: "full-access",
      agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
    }),
  ).rejects.toThrow("native MCP metadata version gate");
  expect(gate).toHaveBeenCalledOnce();
});

describe("turn response lifecycle ordering", () => {
  it.each(["sendTurn", "steerTurn"] as const)(
    "%s does not resurrect a turn completed in the response batch",
    async (operation) => {
      const { manager, context, updateSession, emitEvent, writeMessage } =
        createCollabNotificationHarness();
      updateSession.mockRestore();
      const cancelTurn = vi.fn(() => Promise.resolve());
      Object.assign(context, {
        gatewaySessionLease: {
          nativeMcpCalls: { startTurn: vi.fn(), start: vi.fn(), finish: vi.fn() },
          cancelTurn,
        },
      });
      const pending = manager[operation]({ threadId: context.session.threadId, input: "Continue" });
      const request = writeMessage.mock.calls[0]?.[1] as { id: number };
      const result =
        operation === "sendTurn" ? { turn: { id: "turn_parent" } } : { turnId: "turn_parent" };
      const internals = manager as unknown as {
        handleStdoutLine: (context: unknown, line: string) => void;
      };
      // A single stdout callback drains all complete frames before the request
      // promise continuation runs, even when the response precedes completion.
      for (const frame of [
        {
          method: "turn/started",
          params: { threadId: "provider_parent", turn: { id: "turn_parent" } },
        },
        { id: request.id, result },
        {
          method: "turn/completed",
          params: { threadId: "provider_parent", turn: { id: "turn_parent", status: "completed" } },
        },
      ])
        internals.handleStdoutLine(context, JSON.stringify(frame));

      await pending;
      expect(context.session.status).toBe("ready");
      expect(context.session.activeTurnId).toBeUndefined();
      expect(cancelTurn).toHaveBeenCalledExactlyOnceWith("turn_parent");
      expect(emitEvent).toHaveBeenCalledWith(
        expect.objectContaining({ method: "turn/completed", turnId: "turn_parent" }),
      );
    },
  );

  it.each(["turn/completed", "turn/aborted", "error"])(
    "keeps a newer parent turn active when a stale %s arrives",
    (method) => {
      const { manager, context, updateSession, emitEvent } = createCollabNotificationHarness();
      updateSession.mockRestore();
      const cancelTurn = vi.fn(() => Promise.resolve());
      Object.assign(context, {
        gatewaySessionLease: {
          nativeMcpCalls: { startTurn: vi.fn(), start: vi.fn(), finish: vi.fn() },
          cancelTurn,
        },
      });
      handleServerNotificationForTest(manager, context, {
        method: "turn/started",
        params: { threadId: "provider_parent", turn: { id: "new-parent-turn" } },
      });
      handleServerNotificationForTest(manager, context, {
        method,
        params: {
          threadId: "provider_parent",
          turn: { id: "turn_parent", status: "completed" },
          ...(method === "error"
            ? { error: { message: "Old turn failed" }, willRetry: false }
            : {}),
        },
      });
      expect(context.session.status).toBe("running");
      expect(context.session.activeTurnId).toBe("new-parent-turn");
      expect(cancelTurn).toHaveBeenCalledExactlyOnceWith("turn_parent");
      expect(emitEvent).toHaveBeenCalledWith(
        expect.objectContaining({ method, turnId: "turn_parent" }),
      );
    },
  );

  it("does not replace a newer native turn with an older delayed response", async () => {
    const { manager, context, updateSession } = createCollabNotificationHarness();
    updateSession.mockRestore();
    let resolveResponse!: (response: unknown) => void;
    vi.spyOn(
      manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
      "sendRequest",
    ).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveResponse = resolve;
        }),
    );
    const pending = manager.sendTurn({ threadId: context.session.threadId, input: "Continue" });
    handleServerNotificationForTest(manager, context, {
      method: "turn/started",
      params: { threadId: "provider_parent", turn: { id: "new-parent-turn" } },
    });
    resolveResponse({ turn: { id: "turn_parent" } });
    await pending;
    expect(context.session.activeTurnId).toBe("new-parent-turn");
  });

  it("does not retire the newer legacy bearer on an old parent completion", () => {
    const { manager, context, updateSession, emitEvent } = createCollabNotificationHarness();
    updateSession.mockRestore();
    const retireTurn = vi.fn(() => Promise.resolve());
    Object.assign(context, { gatewaySessionLease: { retireTurn } });
    handleServerNotificationForTest(manager, context, {
      method: "turn/started",
      params: { threadId: "provider_parent", turn: { id: "new-parent-turn" } },
    });
    handleServerNotificationForTest(manager, context, {
      method: "turn/completed",
      params: { threadId: "provider_parent", turn: { id: "turn_parent", status: "completed" } },
    });
    expect(context.session.activeTurnId).toBe("new-parent-turn");
    expect(retireTurn).not.toHaveBeenCalled();
    const terminal = emitEvent.mock.calls.at(-1)?.[0] as ProviderEvent;
    expect(terminal.method).toBe("turn/completed");
    expect(terminal.turnId).toBe("turn_parent");
    expect(terminal.payload).not.toHaveProperty(AGENT_GATEWAY_TURN_AUTHORITY_RETIRED);
  });
});

/** Drops developer_instructions so turn requests compare on everything else. */
function withoutInstructions<T extends { readonly instructions?: string | undefined }>(
  calls: ReadonlyArray<T>,
): Array<Omit<T, "instructions">> {
  return calls.map(({ instructions: _instructions, ...call }) => call);
}

describe("sendTurn", () => {
  it("does not reopen a turn that settled before its start response", async () => {
    const { manager, context, updateSession } = createSendTurnHarness();
    context.recentParentTurns.set("turn_1", "completion-digest");

    await manager.sendTurn({ threadId: asThreadId("thread_1"), input: "Ship it" });

    expect(updateSession).not.toHaveBeenCalledWith(
      context,
      expect.objectContaining({ status: "running" }),
    );
  });

  it("keeps collaboration receiver routing for live children across a new turn", async () => {
    const { manager, context } = createSendTurnHarness();
    context.collabReceiverTurns.set("live-child", "old-turn");
    context.collabReceiverParents.set("live-child", "thread_1");

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Start the next turn",
    });

    expect(context.collabReceiverTurns.get("live-child")).toBe("old-turn");
    expect(context.collabReceiverParents.get("live-child")).toBe("thread_1");
  });

  it("sends text and image user input items to turn/start", async () => {
    const { manager, context, requireSession, sendRequest, updateSession } =
      createSendTurnHarness();

    const result = await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Inspect this image",
      attachments: [
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.3",
      serviceTier: "fast",
      effort: "high",
    });

    expect(result).toEqual({
      threadId: "thread_1",
      turnId: "turn_1",
      resumeCursor: { threadId: "thread_1" },
    });
    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      ...fullAccessTurnOverrides,
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Inspect this image",
          text_elements: [],
        },
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.3-codex",
      serviceTier: "fast",
      effort: "high",
    });
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "running",
      activeTurnId: "turn_1",
      model: "gpt-5.3-codex",
      resumeCursor: { threadId: "thread_1" },
    });
  });

  it("uses approval-required Codex overrides on turn/start", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness("approval-required");

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Check this before changing files",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      ...approvalRequiredTurnOverrides,
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Check this before changing files",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
    });
  });

  it("routes Codex approvals through the AI reviewer in auto mode", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness("auto");

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Make the routine workspace changes",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      ...autoTurnOverrides,
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Make the routine workspace changes",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
    });
  });

  it("grants a multi-folder project's extra folders as workspace-write roots", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness("auto");
    Object.assign(context, { additionalDirectories: ["/repos/api", "/repos/shared"] });

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Update the API and its callers",
    });

    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "turn/start",
      expect.objectContaining({
        sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repos/api", "/repos/shared"] },
      }),
    );
  });

  it("sends gateway routing only when the session holds a gateway lease and MCP server", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    Object.assign(context, {
      gatewaySessionLease: { connection: { url: "http://127.0.0.1:0/mcp", bearerToken: "x" } },
      gatewayMcpServerName: "synara_test1",
    });

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Investigate the crash",
      interactionMode: "default",
    });

    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "turn/start",
      expect.objectContaining({
        collaborationMode: expect.objectContaining({
          settings: expect.objectContaining({
            developer_instructions: codexDefaultModeDeveloperInstructions(true).replaceAll(
              "mcp__synara__",
              "mcp__synara_test1__",
            ),
          }),
        }),
      }),
    );
  });

  it("omits synara tool instructions when the gateway server is not configured", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    // A lease without a configured MCP server (no gateway endpoint) exposes no synara_* tools.
    Object.assign(context, {
      enableComputerControl: true,
      gatewaySessionLease: { connection: { url: "http://127.0.0.1:0/mcp", bearerToken: "x" } },
    });

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Investigate the crash",
      interactionMode: "default",
    });

    const params = sendRequest.mock.calls.find(([, method]) => method === "turn/start")?.[2] as {
      collaborationMode: { settings: { developer_instructions: string } };
    };
    const instructions = params.collaborationMode.settings.developer_instructions;
    expect(instructions).toBe(codexDefaultModeDeveloperInstructions(false));
    expect(instructions).not.toContain("synara_");
    expect(instructions).not.toContain("computer_");
  });

  it("maps Debug to native default collaboration while preserving full-access overrides", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Investigate the crash",
      interactionMode: "debug",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      ...fullAccessTurnOverrides,
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Investigate the crash",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "medium",
          developer_instructions: codexDefaultModeDeveloperInstructions(false),
        },
      },
    });
  });

  it("keeps the session model when interaction mode is set without an explicit model", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    context.session.model = "gpt-5.2-codex";

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Plan this with my current session model",
      interactionMode: "plan",
    });

    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      ...fullAccessTurnOverrides,
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Plan this with my current session model",
          text_elements: [],
        },
      ],
      model: "gpt-5.2-codex",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.2-codex",
          reasoning_effort: "medium",
          developer_instructions: codexPlanModeDeveloperInstructions(false),
        },
      },
    });
  });

  it("appends the TrapFast block to turn/start without changing tier, effort or model", async () => {
    const send = async (trapFastMode: boolean) => {
      const { manager, context, sendRequest } = createSendTurnHarness();
      await manager.sendTurn({
        threadId: asThreadId("thread_1"),
        input: "Fix the failing test",
        model: "gpt-5.4",
        serviceTier: "fast",
        effort: "high",
        interactionMode: "default",
        ...(trapFastMode ? { trapFastMode: true } : {}),
      });
      const call = sendRequest.mock.calls.find((entry) => entry[1] === "turn/start");
      return call?.[2] as {
        model?: string;
        serviceTier?: string;
        effort?: string;
        collaborationMode?: {
          mode: string;
          settings: { model: string; reasoning_effort: string; developer_instructions: string };
        };
      };
    };
    const off = await send(false);
    const on = await send(true);
    const policy = codexDefaultModeDeveloperInstructions(false);
    expect(on.collaborationMode?.settings.developer_instructions).toBe(
      `${policy}\n\n${TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK}`,
    );
    expect(off.collaborationMode?.settings.developer_instructions).toBe(policy);
    const { collaborationMode: onMode, ...onRest } = on;
    const { collaborationMode: offMode, ...offRest } = off;
    expect(onRest).toEqual(offRest);
    expect(onMode?.mode).toBe(offMode?.mode);
    expect(onMode?.settings.model).toBe(offMode?.settings.model);
    expect(onMode?.settings.reasoning_effort).toBe(offMode?.settings.reasoning_effort);
  });

  it.each([
    { serviceTier: undefined, effort: undefined, interactionMode: undefined },
    { serviceTier: null, effort: "low", interactionMode: "default" },
    { serviceTier: "fast", effort: "high", interactionMode: "plan" },
    { serviceTier: "flex", effort: "xhigh", interactionMode: "default" },
  ] as const)(
    "never changes serviceTier, effort, model or mode with trapFastMode (tier $serviceTier, effort $effort, $interactionMode)",
    async ({ serviceTier, effort, interactionMode }) => {
      const send = async (trapFastMode: boolean) => {
        const { manager, sendRequest } = createSendTurnHarness();
        await manager.sendTurn({
          threadId: asThreadId("thread_1"),
          input: "Verify the fix with the focused test",
          model: "gpt-5.4",
          ...(serviceTier !== undefined ? { serviceTier } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(interactionMode !== undefined ? { interactionMode } : {}),
          trapFastMode,
        });
        // Every request, not only turn/start: the mode must not add a tier or model write.
        return sendRequest.mock.calls.map(([, method, params]) => {
          const { collaborationMode, ...rest } = (params ?? {}) as {
            collaborationMode?: {
              mode: string;
              settings: { developer_instructions?: string } & Record<string, unknown>;
            };
          } & Record<string, unknown>;
          if (collaborationMode === undefined) return { method, rest };
          const { developer_instructions: instructions, ...settings } = collaborationMode.settings;
          return { method, rest, mode: collaborationMode.mode, settings, instructions };
        });
      };
      const off = await send(false);
      const on = await send(true);

      const onStart = on.find((call) => call.method === "turn/start");
      const offStart = off.find((call) => call.method === "turn/start");
      // The block rides only on a collaboration mode the turn already sends.
      if (interactionMode === undefined) {
        expect(onStart?.instructions).toBeUndefined();
      } else {
        expect(onStart?.instructions).toContain(TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK);
      }
      expect(offStart?.instructions ?? "").not.toContain("synara_trapfast");
      // Only developer_instructions may differ.
      expect(withoutInstructions(on)).toEqual(withoutInstructions(off));
      expect(onStart?.rest.serviceTier).toBe(offStart?.rest.serviceTier);
    },
  );

  it("TrapFast verification text never changes tier/effort/model", () => {
    // The block rides in developer_instructions only; it must not name a tier,
    // effort or model knob, nor open with a slash command.
    for (const block of [TRAPFAST_MAIN_WITH_WAKE_BLOCK, TRAPFAST_MAIN_WITHOUT_WAKE_BLOCK]) {
      const off = buildCodexCollaborationMode({ interactionMode: "default", model: "gpt-5.4" });
      expect(block).not.toMatch(
        /\b(?:serviceTier|service_tier|fastMode|ultrafastMode|reasoning_effort)\b/,
      );
      expect(block).not.toMatch(/^\s*\//m);
      const on = buildCodexCollaborationMode({
        interactionMode: "default",
        model: "gpt-5.4",
        trapFastMode: true,
        gatewayControlAvailable: block === TRAPFAST_MAIN_WITH_WAKE_BLOCK,
        gatewayMcpServerName: "synara",
      });
      expect(on?.settings.model).toBe(off?.settings.model);
      expect(on?.settings.reasoning_effort).toBe(off?.settings.reasoning_effort);
      expect(on?.mode).toBe(off?.mode);
    }
  });

  it("leaves turn/steer without a TrapFast block", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_active";
    sendRequest.mockResolvedValueOnce({ turnId: "turn_active" });

    await manager.steerTurn({
      threadId: asThreadId("thread_1"),
      input: "Also check the docs",
      interactionMode: "default",
      trapFastMode: true,
    });

    const steer = sendRequest.mock.calls.find((entry) => entry[1] === "turn/steer");
    expect(steer).toBeDefined();
    expect(JSON.stringify(steer?.[2])).not.toContain("synara_trapfast");
    expect(steer?.[2]).not.toHaveProperty("collaborationMode");
  });

  it("starts a fresh turn even when the session currently reports running", async () => {
    const { manager, context, sendRequest, updateSession } = createSendTurnHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_active";
    sendRequest.mockResolvedValueOnce({
      turn: { id: "turn_next" },
    });

    const result = await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Focus on the failing tests first",
      attachments: [
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.4",
      serviceTier: "fast",
      effort: "high",
      interactionMode: "plan",
    });

    expect(result).toEqual({
      threadId: "thread_1",
      turnId: "turn_next",
      resumeCursor: { threadId: "thread_1" },
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/start", {
      threadId: "thread_1",
      ...fullAccessTurnOverrides,
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Focus on the failing tests first",
          text_elements: [],
        },
        {
          type: "image",
          url: "data:image/png;base64,AAAA",
        },
      ],
      model: "gpt-5.4",
      serviceTier: "fast",
      effort: "high",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.4",
          reasoning_effort: "high",
          developer_instructions: codexPlanModeDeveloperInstructions(false),
        },
      },
    });
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "running",
      activeTurnId: "turn_next",
      model: "gpt-5.4",
      resumeCursor: { threadId: "thread_1" },
    });
  });

  it("rejects empty turn input", async () => {
    const { manager } = createSendTurnHarness();

    await expect(
      manager.sendTurn({
        threadId: asThreadId("thread_1"),
      }),
    ).rejects.toThrow("Turn input must include text or attachments.");
  });

  it("disables reasoning summaries for Codex Spark", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Inspect the repository",
      model: "gpt-5.3-codex-spark",
    });

    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "turn/start",
      expect.objectContaining({
        model: "gpt-5.3-codex-spark",
        summary: "none",
      }),
    );
  });

  it("note delivered once: only the flagged turn/start carries the repeated-failure note", async () => {
    const { manager, sendRequest } = createSendTurnHarness();
    const threadId = asThreadId("thread_1");
    await manager.sendTurn({
      threadId,
      input: "Try again",
      interactionMode: "default",
      repeatedFailureNote: true,
    });
    await manager.sendTurn({ threadId, input: "Next", interactionMode: "default" });

    const turnStarts = sendRequest.mock.calls
      .filter((call) => call[1] === "turn/start")
      .map(
        (call) =>
          call[2] as { collaborationMode?: { settings: { developer_instructions: string } } },
      );
    expect(turnStarts).toHaveLength(2);
    expect(turnStarts[0]!.collaborationMode!.settings.developer_instructions).toBe(
      `${codexDefaultModeDeveloperInstructions(false)}\n\n${REPEATED_FAILURE_NOTE_BLOCK}`,
    );
    expect(turnStarts[1]!.collaborationMode!.settings.developer_instructions).toBe(
      codexDefaultModeDeveloperInstructions(false),
    );
  });

  it("no note without suspicion, and the text carries it when no collaboration mode exists", async () => {
    const { manager, sendRequest } = createSendTurnHarness();
    const threadId = asThreadId("thread_1");
    await manager.sendTurn({ threadId, input: "Plain turn" });
    await manager.sendTurn({ threadId, input: "Flagged turn", repeatedFailureNote: true });

    const turnStarts = sendRequest.mock.calls
      .filter((call) => call[1] === "turn/start")
      .map((call) => call[2] as { collaborationMode?: unknown; input: unknown });
    expect(JSON.stringify(turnStarts[0])).not.toContain("synara_loop_guard");
    expect(turnStarts[1]!.collaborationMode).toBeUndefined();
    expect(turnStarts[1]!.input).toEqual([
      expect.objectContaining({
        type: "text",
        text: `${REPEATED_FAILURE_NOTE_BLOCK}\n\nFlagged turn`,
      }),
    ]);
  });
});

describe("steerTurn", () => {
  it("steers the active Codex turn when the session is already running", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_active";
    context.collabReceiverTurns.set("child_provider_1", "turn_active");
    sendRequest.mockResolvedValueOnce({
      turnId: "turn_active",
    });

    const result = await manager.steerTurn({
      threadId: asThreadId("thread_1"),
      input: "Keep going",
    });

    expect(result).toEqual({
      threadId: "thread_1",
      turnId: "turn_active",
      resumeCursor: { threadId: "thread_1" },
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/steer", {
      threadId: "thread_1",
      input: [
        {
          type: "text",
          text: "Keep going",
          text_elements: [],
        },
      ],
      expectedTurnId: "turn_active",
    });
    expect(context.collabReceiverTurns.get("child_provider_1")).toBe("turn_active");
  });

  it.each([null, "turn_replacement"])(
    "refuses a guarded steer when Codex has moved to %s",
    async (liveTurnId) => {
      const { manager, context, sendRequest } = createSendTurnHarness();
      context.session.status = liveTurnId ? "running" : "ready";
      context.session.activeTurnId = liveTurnId ?? undefined;
      await expect(
        manager.steerTurn(
          { threadId: asThreadId("thread_1"), input: "Keep going" },
          TurnId.makeUnsafe("turn_original"),
        ),
      ).rejects.toThrow("The requested steering turn has already ended or changed.");
      expect(sendRequest).not.toHaveBeenCalled();
    },
  );

  it("requires turn/steer to return the active turn id", async () => {
    const { manager, context, sendRequest } = createSendTurnHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_active";
    sendRequest.mockResolvedValueOnce({});

    await expect(
      manager.steerTurn({
        threadId: asThreadId("thread_1"),
        input: "Keep going",
      }),
    ).rejects.toThrow("turn/steer response did not include a turn id.");
  });
});

describe("CodexAppServerManager discovery", () => {
  it("keeps UI model discovery launches at normal priority", async () => {
    const fake = createSyntheticCodexAppServer();
    const spawn = vi.spyOn(fake, "spawnAppServer");
    const { manager } = createSyntheticCodexManager(fake);
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-discovery-priority-"));
    const authTracking = prepareCodexAuthTracking({ env: { ...process.env }, homePath: cwd });
    vi.spyOn(
      manager as unknown as { buildSessionProcess: () => Promise<unknown> },
      "buildSessionProcess",
    ).mockResolvedValue({
      env: {},
      configOverrides: [],
      authTracking,
      authFingerprint: readCodexPreparedAuthTrackingFingerprint(authTracking),
    });
    try {
      await manager.listModels({ cwd, codexOptions: { homePath: cwd } });
      expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ lowerPriority: false }));
    } finally {
      await manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it.runIf(process.platform !== "win32")(
    "does not launch discovery under auth superseded during version check",
    async () => {
      const fixture = makeAuthMutationFixture(
        "synara-codex-discovery-key-race-",
        "workspace-first",
        "workspace-first",
      );
      const environment = { HOME: fixture.root, SYNARA_HOME: fixture.runtimeHome };
      const authTracking = prepareCodexAuthTracking({
        env: { ...process.env, ...environment },
        homePath: fixture.sourceHome,
      });
      const firstFingerprint = readCodexPreparedAuthTrackingFingerprint(authTracking);
      const manager = new CodexAppServerManager();
      const versionCheck = vi
        .spyOn(
          manager as unknown as {
            assertSupportedCodexCliVersion: (input: unknown) => Promise<void>;
          },
          "assertSupportedCodexCliVersion",
        )
        .mockImplementationOnce(async () => {
          writeFileSync(fixture.authPath, codexAuth("workspace-second", "2"), "utf8");
        })
        .mockResolvedValue(undefined);
      const input = {
        cwd: fixture.projectPath,
        codexOptions: {
          binaryPath: fixture.binaryPath,
          homePath: fixture.sourceHome,
          environment: {
            ...environment,
            SYNARA_FAKE_CODEX_MESSAGES_PATH: fixture.messagesPath,
          },
        },
      } as const;

      try {
        await expect(manager.listModels(input)).rejects.toThrow(
          /authentication changed before discovery launch/,
        );
        const secondFingerprint = readCodexPreparedAuthTrackingFingerprint(authTracking);
        expect(secondFingerprint).not.toBe(firstFingerprint);
        expect(existsSync(fixture.messagesPath)).toBe(false);
        const internals = manager as unknown as {
          discoverySessions: Map<string, unknown>;
        };
        expect(internals.discoverySessions.size).toBe(0);

        const fresh = await manager.listModels(input);
        expect(fresh.cached).toBe(false);
        expect(internals.discoverySessions.size).toBe(1);
        expect(
          JSON.parse([...internals.discoverySessions.keys()][0] ?? "{}") as { auth?: string },
        ).toEqual(expect.objectContaining({ auth: secondFingerprint }));
        const initializeCount = () =>
          readFakeCodexMethods(fixture.messagesPath).filter((method) => method === "initialize")
            .length;
        const initializesAfterFreshRequest = initializeCount();
        await manager.listModels(input);
        expect(initializeCount()).toBe(initializesAfterFreshRequest);

        writeFileSync(fixture.authPath, codexAuth("workspace-third", "3"), "utf8");
        const thirdFingerprint = readCodexPreparedAuthTrackingFingerprint(authTracking);
        expect(thirdFingerprint).not.toBe(secondFingerprint);
        const thirdAccount = await manager.listModels(input);
        expect(thirdAccount.cached).toBe(false);
        expect(internals.discoverySessions.size).toBe(1);
        expect(
          JSON.parse([...internals.discoverySessions.keys()][0] ?? "{}") as { auth?: string },
        ).toEqual(expect.objectContaining({ auth: thirdFingerprint }));
        expect(versionCheck).toHaveBeenCalledTimes(3);
      } finally {
        await manager.stopAll();
        rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it("does not reuse an auth-unbound active context for fingerprint-bound discovery", async () => {
    const manager = new CodexAppServerManager();
    const threadId = asThreadId("thread-unbound-discovery");
    const activeContext = {
      session: {
        provider: "codex",
        status: "ready",
        runtimeMode: "full-access",
        threadId,
        cwd: "/repo",
        createdAt: "2026-07-11T00:00:00.000Z",
        updatedAt: "2026-07-11T00:00:00.000Z",
      },
      child: {
        exitCode: null,
        signalCode: null,
        killed: false,
        stdin: new PassThrough(),
      },
      stopping: false,
      codexOptions: undefined,
      authFingerprint: undefined,
    };
    const discoveryContext = { session: { ...activeContext.session, threadId: "discovery" } };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, activeContext);
    const getOrCreateDiscoverySession = vi
      .spyOn(
        manager as unknown as {
          getOrCreateDiscoverySession: (
            cwd: string,
            codexOptions?: unknown,
            expectedAuthFingerprint?: string,
          ) => Promise<unknown>;
        },
        "getOrCreateDiscoverySession",
      )
      .mockResolvedValue(discoveryContext);

    const resolved = await (
      manager as unknown as {
        resolveContextForDiscovery: (
          threadId: string | undefined,
          cwd: string | undefined,
          codexOptions: undefined,
          expectedAuthFingerprint: string,
        ) => Promise<unknown>;
      }
    ).resolveContextForDiscovery(undefined, "/repo", undefined, "expected-auth-fingerprint");

    expect(resolved).toBe(discoveryContext);
    expect(getOrCreateDiscoverySession).toHaveBeenCalledWith(
      "/repo",
      undefined,
      "expected-auth-fingerprint",
    );
  });

  it.runIf(process.platform !== "win32")(
    "fails closed when the selected account changes while discovery initializes",
    async () => {
      const fixture = makeAuthMutationFixture(
        "synara-codex-discovery-auth-swap-",
        "workspace-first",
        "workspace-second",
      );
      const manager = new CodexAppServerManager();
      try {
        await expect(
          manager.listModels({
            cwd: fixture.projectPath,
            codexOptions: {
              binaryPath: fixture.binaryPath,
              homePath: fixture.sourceHome,
              environment: fixture.environment,
            },
          }),
        ).rejects.toThrow(/authentication changed on disk/);
        expect(readFakeCodexMethods(fixture.messagesPath)).toEqual(["initialize"]);
        expect(
          (
            manager as unknown as {
              discoverySessions: Map<string, unknown>;
            }
          ).discoverySessions.size,
        ).toBe(0);
      } finally {
        await manager.stopAll();
        rmSync(fixture.root, { recursive: true, force: true });
      }
    },
  );

  it("restarts the idle grace period after a discovery request settles", async () => {
    vi.useFakeTimers();
    try {
      const manager = new CodexAppServerManager(undefined, {
        discoverySessionIdleMs: 15_000,
      });
      const context = {
        discovery: true,
        session: { cwd: "/repo" },
        pending: new Map(),
        pendingApprovals: new Map(),
        pendingUserInputs: new Map(),
        nextRequestId: 1,
        stopping: false,
      };
      (
        manager as unknown as {
          discoverySessions: Map<string, unknown>;
        }
      ).discoverySessions.set("/repo", context);
      vi.spyOn(
        manager as unknown as {
          writeMessage: () => Promise<void>;
        },
        "writeMessage",
      ).mockResolvedValue(undefined);
      const stopDiscoverySession = vi
        .spyOn(
          manager as unknown as {
            stopDiscoverySession: (cwd: string) => Promise<void>;
          },
          "stopDiscoverySession",
        )
        .mockResolvedValue(undefined);

      (
        manager as unknown as {
          scheduleDiscoverySessionIdleStop: (cwd: string) => void;
        }
      ).scheduleDiscoverySessionIdleStop("/repo");
      const request = (
        manager as unknown as {
          sendRequest: (context: unknown, method: string, params: unknown) => Promise<unknown>;
        }
      ).sendRequest(context, "model/list", {});

      await vi.advanceTimersByTimeAsync(14_999);
      (
        manager as unknown as {
          handleResponse: (context: unknown, response: unknown) => void;
        }
      ).handleResponse(context, { id: 1, result: {} });
      await request;

      await vi.advanceTimersByTimeAsync(1);
      expect(stopDiscoverySession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(stopDiscoverySession).toHaveBeenCalledOnce();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("refreshes model/list when the shared discovery cache requests a catalog", async () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: "thread_1",
        runtimeMode: "full-access",
        model: "gpt-5.5",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
    };

    vi.spyOn(
      manager as unknown as {
        resolveContextForDiscovery: (threadId?: string) => unknown;
      },
      "resolveContextForDiscovery",
    ).mockReturnValue(context);
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockResolvedValueOnce({ data: [{ id: "gpt-5.4", displayName: "GPT-5.4" }] })
      .mockResolvedValueOnce({ data: [{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol" }] });

    await expect(manager.listModels("thread_1")).resolves.toMatchObject({
      models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
      source: "codex-app-server",
      cached: false,
    });
    await expect(manager.listModels("thread_1")).resolves.toMatchObject({
      models: [{ slug: "gpt-5.6-sol", name: "GPT-5.6 Sol" }],
      source: "codex-app-server",
      cached: false,
    });
    expect(sendRequest).toHaveBeenCalledTimes(2);
    expect(sendRequest).toHaveBeenCalledWith(context, "model/list", {
      cursor: null,
      limit: 50,
      includeHidden: false,
    });
  });

  it("restarts one MCP server by disabling and enabling it in sequence", async () => {
    const manager = new CodexAppServerManager();
    const context = {} as never;
    vi.spyOn(
      manager as unknown as {
        resolveContextForDiscovery: (threadId?: string) => Promise<unknown>;
      },
      "resolveContextForDiscovery",
    ).mockResolvedValue(context);
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockResolvedValue({});
    vi.spyOn(
      manager as unknown as {
        listMcpServersFromContext: (context: unknown) => Promise<unknown>;
      },
      "listMcpServersFromContext",
    ).mockResolvedValue({ servers: [] });

    await expect(manager.restartMcpServer("thread_1", "roblox")).resolves.toEqual({
      action: "restarted",
      servers: [],
    });

    expect(sendRequest.mock.calls.map(([, method, params]) => [method, params])).toEqual([
      [
        "config/value/write",
        {
          keyPath: "mcp_servers.roblox.enabled",
          mergeStrategy: "upsert",
          value: false,
        },
      ],
      ["config/mcpServer/reload", null],
      [
        "config/value/write",
        {
          keyPath: "mcp_servers.roblox.enabled",
          mergeStrategy: "upsert",
          value: true,
        },
      ],
      ["config/mcpServer/reload", null],
    ]);
  });

  it("serializes a new MCP server write behind an in-flight native-home migration", async () => {
    const manager = new CodexAppServerManager();
    const runtimeHome = mkdtempSync(path.join(os.tmpdir(), "synara-mcp-queue-runtime-"));
    const overlayHome = path.join(runtimeHome, ".codex");
    mkdirSync(overlayHome, { recursive: true });
    const previousSynaraHome = process.env.SYNARA_HOME;
    process.env.SYNARA_HOME = runtimeHome;

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refresh = serializeCodexConfigAccess(overlayHome, () => refreshGate);

    try {
      const context = {
        codexHomePath: overlayHome,
      } as never;
      vi.spyOn(
        manager as unknown as {
          resolveContextForDiscovery: (threadId?: string) => Promise<unknown>;
        },
        "resolveContextForDiscovery",
      ).mockResolvedValue(context);
      const sendRequest = vi
        .spyOn(
          manager as unknown as {
            sendRequest: (...args: unknown[]) => Promise<unknown>;
          },
          "sendRequest",
        )
        .mockResolvedValue({});
      vi.spyOn(
        manager as unknown as {
          listMcpServersFromContext: (context: unknown) => Promise<unknown>;
        },
        "listMcpServersFromContext",
      ).mockResolvedValue({ servers: [] });

      const addMcpServer = manager.addMcpServer({
        provider: "codex",
        threadId: ThreadId.makeUnsafe("thread_1"),
        name: "roblox",
        transport: "stdio",
        command: "roblox-studio-mcp",
      });

      // The native-home migration is still in flight, so the write must wait.
      await Promise.resolve();
      await Promise.resolve();
      expect(sendRequest).not.toHaveBeenCalled();

      releaseRefresh();
      await expect(addMcpServer).resolves.toEqual({ action: "connected", servers: [] });
      expect(sendRequest.mock.calls.map(([, method]) => method)).toEqual([
        "config/value/write",
        "config/mcpServer/reload",
      ]);
      await refresh;
      await waitForCodexConfigAccess(overlayHome);
    } finally {
      releaseRefresh();
      await refresh.catch(() => undefined);
      if (previousSynaraHome === undefined) delete process.env.SYNARA_HOME;
      else process.env.SYNARA_HOME = previousSynaraHome;
      rmSync(runtimeHome, { recursive: true, force: true });
    }
  });

  it("serializes writes for a profile-specific Codex home", async () => {
    const manager = new CodexAppServerManager();
    const runtimeHome = mkdtempSync(path.join(os.tmpdir(), "synara-mcp-profile-queue-runtime-"));
    const profileOverlayHome = path.join(runtimeHome, "codex-profiles", "profile-1");
    mkdirSync(profileOverlayHome, { recursive: true });

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const refresh = serializeCodexConfigAccess(profileOverlayHome, () => refreshGate);

    try {
      const context = {
        codexHomePath: profileOverlayHome,
      } as never;
      vi.spyOn(
        manager as unknown as {
          resolveContextForDiscovery: (threadId?: string) => Promise<unknown>;
        },
        "resolveContextForDiscovery",
      ).mockResolvedValue(context);
      const sendRequest = vi
        .spyOn(
          manager as unknown as {
            sendRequest: (...args: unknown[]) => Promise<unknown>;
          },
          "sendRequest",
        )
        .mockResolvedValue({});
      vi.spyOn(
        manager as unknown as {
          listMcpServersFromContext: (context: unknown) => Promise<unknown>;
        },
        "listMcpServersFromContext",
      ).mockResolvedValue({ servers: [] });

      const addMcpServer = manager.addMcpServer({
        provider: "codex",
        threadId: ThreadId.makeUnsafe("thread_profile"),
        name: "roblox",
        transport: "stdio",
        command: "roblox-studio-mcp",
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(sendRequest).not.toHaveBeenCalled();

      releaseRefresh();
      await expect(addMcpServer).resolves.toEqual({ action: "connected", servers: [] });
      expect(sendRequest.mock.calls.map(([, method]) => method)).toEqual([
        "config/value/write",
        "config/mcpServer/reload",
      ]);
      await refresh;
    } finally {
      releaseRefresh();
      await refresh.catch(() => undefined);
      rmSync(runtimeHome, { recursive: true, force: true });
    }
  });

  it("passes explicit Codex account options to model discovery context resolution", async () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: "thread_1",
        runtimeMode: "full-access",
        model: "gpt-5.5",
        resumeCursor: { threadId: "thread_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
    };

    const resolveContextForDiscovery = vi
      .spyOn(
        manager as unknown as {
          resolveContextForDiscovery: (
            threadId?: string,
            cwd?: string,
            codexOptions?: unknown,
          ) => unknown;
        },
        "resolveContextForDiscovery",
      )
      .mockReturnValue(context);
    vi.spyOn(
      manager as unknown as {
        sendRequest: (...args: unknown[]) => Promise<unknown>;
      },
      "sendRequest",
    ).mockResolvedValue({
      result: {
        items: [],
      },
    });

    await manager.listModels({
      codexOptions: {
        accountId: "default",
      },
    });

    expect(resolveContextForDiscovery).toHaveBeenCalledWith(
      undefined,
      undefined,
      { accountId: "default" },
      expect.any(String),
    );
  });

  it("uses a cwd-scoped discovery session instead of an unrelated active session", async () => {
    const manager = new CodexAppServerManager();
    const activeContext = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: "thread_active",
        runtimeMode: "full-access",
        model: "gpt-5.3-codex",
        cwd: "/repo-a",
        resumeCursor: { threadId: "thread_active" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      child: {
        killed: false,
      },
      output: {
        close: vi.fn(),
      },
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      nextRequestId: 1,
      stopping: false,
    };
    const discoveryContext = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: "__codex_discovery__:/repo-b",
        runtimeMode: "full-access",
        model: "gpt-5.3-codex",
        cwd: "/repo-b",
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      child: {
        killed: false,
      },
      output: {
        close: vi.fn(),
      },
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      nextRequestId: 1,
      stopping: false,
      discovery: true,
    };

    (
      manager as unknown as {
        sessions: Map<string, unknown>;
      }
    ).sessions.set("thread_active", activeContext);

    const getOrCreateDiscoverySession = vi
      .spyOn(
        manager as unknown as {
          getOrCreateDiscoverySession: (cwd: string) => Promise<unknown>;
        },
        "getOrCreateDiscoverySession",
      )
      .mockResolvedValue(discoveryContext);
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockResolvedValue({
        result: {
          skills: [],
        },
      });

    await manager.listSkills({
      cwd: "/repo-b",
      threadId: "thread_missing",
    });

    expect(getOrCreateDiscoverySession).toHaveBeenCalledWith(
      "/repo-b",
      undefined,
      expect.any(String),
    );
    expect(sendRequest).toHaveBeenCalledWith(discoveryContext, "skills/list", {
      cwds: ["/repo-b"],
    });
  });

  it("does not satisfy default discovery from an account-scoped active session", async () => {
    const manager = new CodexAppServerManager();
    const activeContext = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: "thread_active",
        runtimeMode: "full-access",
        model: "gpt-5.5",
        cwd: "/repo",
      },
      codexOptions: {
        accountId: "work",
        shadowHomePath: "/tmp/work-codex-auth",
      },
      child: {
        exitCode: null,
        signalCode: null,
        killed: false,
        stdin: new PassThrough(),
      },
      stopping: false,
    };
    const discoveryContext = { discovery: true };
    (
      manager as unknown as {
        sessions: Map<string, unknown>;
      }
    ).sessions.set("thread_active", activeContext);

    const getOrCreateDiscoverySession = vi
      .spyOn(
        manager as unknown as {
          getOrCreateDiscoverySession: (cwd: string) => Promise<unknown>;
        },
        "getOrCreateDiscoverySession",
      )
      .mockResolvedValue(discoveryContext);
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockResolvedValue({ result: { items: [] } });

    await manager.listModels({ cwd: "/repo" });

    expect(getOrCreateDiscoverySession).toHaveBeenCalledWith(
      "/repo",
      undefined,
      expect.any(String),
    );
    expect(sendRequest).toHaveBeenCalledWith(discoveryContext, "model/list", {
      cursor: null,
      limit: 50,
      includeHidden: false,
    });
  });

  it("skips a dead replacement barrier in the cwd-less discovery fallback", async () => {
    const manager = new CodexAppServerManager();
    const deadContext = {
      session: {
        provider: "codex",
        status: "closed",
        threadId: "thread_dead",
        runtimeMode: "full-access",
      },
      child: {
        exitCode: null,
        signalCode: null,
        killed: true,
        stdin: new PassThrough(),
      },
      stopping: true,
    };
    const discoveryContext = { discovery: true };
    (
      manager as unknown as {
        sessions: Map<string, unknown>;
      }
    ).sessions.set("thread_dead", deadContext);
    const getOrCreateDiscoverySession = vi
      .spyOn(
        manager as unknown as {
          getOrCreateDiscoverySession: (cwd: string) => Promise<unknown>;
        },
        "getOrCreateDiscoverySession",
      )
      .mockResolvedValue(discoveryContext);

    await expect(
      (
        manager as unknown as {
          resolveContextForDiscovery: () => Promise<unknown>;
        }
      ).resolveContextForDiscovery(),
    ).resolves.toBe(discoveryContext);
    expect(getOrCreateDiscoverySession).toHaveBeenCalledWith(process.cwd(), undefined, undefined);
  });

  it("reuses one in-flight discovery startup for concurrent callers", async () => {
    const manager = new CodexAppServerManager();
    const context = { discovery: true };
    let resolveStartup!: (value: unknown) => void;
    const startup = new Promise<unknown>((resolve) => {
      resolveStartup = resolve;
    });
    const createDiscoverySession = vi
      .spyOn(
        manager as unknown as {
          createDiscoverySession: (cwd: string) => Promise<unknown>;
        },
        "createDiscoverySession",
      )
      .mockReturnValue(startup);
    const getOrCreateDiscoverySession = (
      manager as unknown as {
        getOrCreateDiscoverySession: (cwd: string) => Promise<unknown>;
      }
    ).getOrCreateDiscoverySession.bind(manager);

    const first = getOrCreateDiscoverySession("/repo");
    const second = getOrCreateDiscoverySession("/repo");

    expect(createDiscoverySession).toHaveBeenCalledTimes(1);
    resolveStartup(context);
    await expect(Promise.all([first, second])).resolves.toEqual([context, context]);
  });

  it("waits for an in-flight discovery startup before stopAll completes", async () => {
    const manager = new CodexAppServerManager();
    let resolveStartup!: (value: unknown) => void;
    const startup = new Promise<unknown>((resolve) => {
      resolveStartup = resolve;
    });
    vi.spyOn(
      manager as unknown as {
        createDiscoverySession: (cwd: string) => Promise<unknown>;
      },
      "createDiscoverySession",
    ).mockReturnValue(startup);
    const stopDiscoverySession = vi
      .spyOn(
        manager as unknown as {
          stopDiscoverySession: (cwd: string) => Promise<void>;
        },
        "stopDiscoverySession",
      )
      .mockResolvedValue(undefined);

    const pendingStartup = (
      manager as unknown as {
        getOrCreateDiscoverySession: (cwd: string) => Promise<unknown>;
      }
    ).getOrCreateDiscoverySession("/repo");
    const discoveryKey = Array.from(
      (
        manager as unknown as {
          discoverySessionStartups: Map<string, unknown>;
        }
      ).discoverySessionStartups.keys(),
    )[0];
    expect(discoveryKey).toBeDefined();
    (
      manager as unknown as {
        discoverySessions: Map<string, unknown>;
      }
    ).discoverySessions.set(discoveryKey!, { status: "connecting" });
    const stopping = manager.stopAll();
    await Promise.resolve();
    expect(stopDiscoverySession).not.toHaveBeenCalled();

    resolveStartup({ discovery: true });
    await expect(Promise.all([pendingStartup, stopping])).resolves.toEqual([
      { discovery: true },
      undefined,
    ]);
    expect(stopDiscoverySession).toHaveBeenCalledWith(discoveryKey);
    expect(stopDiscoverySession).toHaveBeenCalledTimes(1);
  });

  it("reuses a live thread for voice auth even when the project cwd is a worktree", async () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: "thread_voice",
        runtimeMode: "full-access",
        cwd: "/provider/repo",
      },
      child: {
        exitCode: null,
        signalCode: null,
        killed: false,
        stdin: new PassThrough(),
      },
      stopping: false,
    };
    (
      manager as unknown as {
        sessions: Map<string, unknown>;
      }
    ).sessions.set("thread_voice", context);
    const resolveContextForDiscovery = vi.spyOn(
      manager as unknown as {
        resolveContextForDiscovery: (threadId?: string, cwd?: string) => Promise<unknown>;
      },
      "resolveContextForDiscovery",
    );
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockResolvedValue({ authMethod: "chatgpt", authToken: "voice-token" });

    const resolveVoiceTranscriptionAuth = (
      manager as unknown as {
        resolveVoiceTranscriptionAuth: (input: {
          cwd: string;
          threadId: string;
          refreshToken: boolean;
        }) => Promise<unknown>;
      }
    ).resolveVoiceTranscriptionAuth.bind(manager);
    await expect(
      resolveVoiceTranscriptionAuth({
        cwd: "/worktrees/repo-2",
        threadId: "thread_voice",
        refreshToken: false,
      }),
    ).resolves.toEqual({ authMethod: "chatgpt", token: "voice-token" });
    await expect(
      resolveVoiceTranscriptionAuth({
        cwd: "/worktrees/repo-3",
        threadId: "thread_voice",
        refreshToken: false,
      }),
    ).resolves.toEqual({ authMethod: "chatgpt", token: "voice-token" });
    expect(resolveContextForDiscovery).not.toHaveBeenCalled();
    expect(sendRequest).toHaveBeenCalledTimes(1);
    expect(sendRequest).toHaveBeenCalledWith(context, "getAuthStatus", {
      includeToken: true,
      refreshToken: false,
    });
  });

  it("uses discovery for voice auth while the requested thread is still connecting", async () => {
    const manager = new CodexAppServerManager();
    const connectingContext = {
      session: {
        provider: "codex",
        status: "connecting",
        threadId: "thread_connecting",
        runtimeMode: "full-access",
        cwd: "/repo",
      },
      child: {
        exitCode: null,
        signalCode: null,
        killed: false,
        stdin: new PassThrough(),
      },
      stopping: false,
    };
    const discoveryContext = { discovery: true };
    (
      manager as unknown as {
        sessions: Map<string, unknown>;
      }
    ).sessions.set("thread_connecting", connectingContext);
    const resolveContextForDiscovery = vi
      .spyOn(
        manager as unknown as {
          resolveContextForDiscovery: (
            threadId?: string,
            cwd?: string,
            codexOptions?: unknown,
          ) => Promise<unknown>;
        },
        "resolveContextForDiscovery",
      )
      .mockResolvedValue(discoveryContext);
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockResolvedValue({ authMethod: "chatgpt", authToken: "voice-token" });

    const loadVoiceTranscriptionAuth = (
      manager as unknown as {
        loadVoiceTranscriptionAuth: (input: {
          cwd: string;
          threadId: string;
          refreshToken: boolean;
        }) => Promise<unknown>;
      }
    ).loadVoiceTranscriptionAuth.bind(manager);

    await expect(
      loadVoiceTranscriptionAuth({
        cwd: "/repo",
        threadId: "thread_connecting",
        refreshToken: false,
      }),
    ).resolves.toEqual({ authMethod: "chatgpt", token: "voice-token" });
    expect(resolveContextForDiscovery).toHaveBeenCalledWith(undefined, "/repo", undefined);
    expect(sendRequest).toHaveBeenCalledWith(discoveryContext, "getAuthStatus", {
      includeToken: true,
      refreshToken: false,
    });
    expect(sendRequest).not.toHaveBeenCalledWith(
      connectingContext,
      "getAuthStatus",
      expect.anything(),
    );
  });

  it("retries skills/list with cwd when a runtime rejects cwds", async () => {
    const manager = new CodexAppServerManager();
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId: "thread_1",
        runtimeMode: "full-access",
        model: "gpt-5.3-codex",
        resumeCursor: { threadId: "thread_1" },
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: {
        type: "unknown",
        planType: null,
        sparkEnabled: true,
      },
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
    };

    const resolveContextForDiscovery = vi
      .spyOn(
        manager as unknown as {
          resolveContextForDiscovery: (
            threadId?: string,
            cwd?: string,
            codexOptions?: unknown,
          ) => unknown;
        },
        "resolveContextForDiscovery",
      )
      .mockReturnValue(context);
    const sendRequest = vi
      .spyOn(
        manager as unknown as {
          sendRequest: (...args: unknown[]) => Promise<unknown>;
        },
        "sendRequest",
      )
      .mockRejectedValueOnce(new Error('skills/list failed: invalid params: unknown field "cwds"'))
      .mockResolvedValueOnce({
        result: {
          skills: [
            {
              name: "check-code",
              path: "/Users/test/.codex/skills/check-code/SKILL.md",
            },
          ],
        },
      });

    const result = await manager.listSkills({
      cwd: "/repo",
      threadId: "thread_1",
    });

    expect(resolveContextForDiscovery).toHaveBeenCalledWith(
      "thread_1",
      "/repo",
      undefined,
      expect.any(String),
    );
    expect(sendRequest).toHaveBeenNthCalledWith(1, context, "skills/list", {
      cwds: ["/repo"],
    });
    expect(sendRequest).toHaveBeenNthCalledWith(2, context, "skills/list", {
      cwd: "/repo",
    });
    expect(result.skills).toEqual([
      {
        name: "check-code",
        path: "/Users/test/.codex/skills/check-code/SKILL.md",
        enabled: true,
      },
    ]);
  });
  it.each([
    { frameBytes: 16_842_752, succeeds: true },
    { frameBytes: 32 * 1024 * 1024 + 1, succeeds: false },
  ])(
    "isolates a $frameBytes-byte plugin catalog from a running turn",
    async ({ frameBytes, succeeds }) => {
      const fake = createSyntheticCodexAppServer({ pluginListFrameBytes: frameBytes });
      const spawnAppServer = vi.spyOn(fake, "spawnAppServer");
      const { manager, teardownProcessTree } = createSyntheticCodexManager(fake);
      const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-plugin-catalog-"));
      const codexOptions = { homePath: cwd, binaryPath: "/synthetic/codex" };
      const authTracking = prepareCodexAuthTracking({ env: { ...process.env }, homePath: cwd });
      vi.spyOn(
        manager as unknown as { buildSessionProcess: () => Promise<unknown> },
        "buildSessionProcess",
      ).mockResolvedValue({
        env: {},
        configOverrides: [],
        authTracking,
        authFingerprint: readCodexPreparedAuthTrackingFingerprint(authTracking),
      });
      const threadId = asThreadId("plugin-catalog-active-turn");
      try {
        await manager.startSession({
          threadId,
          provider: "codex",
          cwd,
          runtimeMode: "full-access",
          providerOptions: { codex: codexOptions },
          agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
        });
        await manager.sendTurn({ threadId, input: "Keep working during discovery" });
        const discovery = manager.listPlugins({
          cwd,
          threadId,
          codexOptions,
          forceRemoteSync: true,
        });
        if (succeeds) {
          await expect(discovery).resolves.toMatchObject({
            marketplaces: [{ name: "Synthetic catalog", path: "/synthetic/catalog", plugins: [] }],
            cached: false,
          });
        } else {
          await expect(discovery).rejects.toThrow();
        }
        expect(manager.listSessions()).toMatchObject([
          { threadId, status: "running", activeTurnId: "synthetic-turn-1" },
        ]);
        expect(fake.children).toHaveLength(2);
        expect(spawnAppServer).toHaveBeenLastCalledWith(
          expect.objectContaining({ cwd, binaryPath: codexOptions.binaryPath }),
        );
        expect(fake.requests.find((request) => request.method === "plugin/list")?.params).toEqual({
          cwds: [cwd],
          forceRemoteSync: true,
        });
        expect(teardownProcessTree).toHaveBeenCalledTimes(succeeds ? 0 : 1);
        if (!succeeds) {
          expect(teardownProcessTree).toHaveBeenCalledWith(
            expect.objectContaining({ rootPid: fake.children[1]!.pid }),
          );
        }
      } finally {
        await manager.stopAll();
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});

describe("thread checkpoint control", () => {
  it("does not spawn a fork runtime after cancellation during priority policy loading", async () => {
    const fake = createSyntheticCodexAppServer();
    const settings = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ServerSettingsService;
      }).pipe(Effect.provide(ServerSettingsService.layerTest())),
    );
    let release!: () => void;
    let policyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      policyStarted = resolve;
    });
    const services = ServiceMap.make(ServerSettingsService, {
      ...settings,
      getSettings: Effect.promise(() => {
        policyStarted();
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      }).pipe(Effect.andThen(settings.getSettings)),
    });
    const { manager } = createSyntheticCodexManager(fake, services);
    const controller = new AbortController();
    const cwd = mkdtempSync(path.join(os.tmpdir(), "synara-codex-cancel-priority-"));
    try {
      const fork = manager.forkThread(
        {
          sourceThreadId: asThreadId("source-priority"),
          threadId: asThreadId("target-priority"),
          sourceResumeCursor: { threadId: "provider-source-thread" },
          cwd,
          runtimeMode: "full-access",
          expectedCodexContinuationGeneration: SYNTHETIC_CONTINUATION_GENERATION,
        },
        controller.signal,
      );
      const failure = expect(fork).rejects.toThrow();
      await started;
      controller.abort();
      release();
      await failure;
      expect(fake.requests).toEqual([]);
      expect(manager.listSessions()).toEqual([]);
    } finally {
      release?.();
      await manager.stopAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it("does not spawn a fork runtime after import cancellation during version discovery", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    let releaseVersionCheck!: () => void;
    let versionCheckStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      versionCheckStarted = resolve;
    });
    vi.spyOn(
      manager as unknown as { assertSupportedCodexCliVersion: () => Promise<void> },
      "assertSupportedCodexCliVersion",
    ).mockImplementation(() => {
      versionCheckStarted();
      return new Promise<void>((resolve) => {
        releaseVersionCheck = resolve;
      });
    });
    const controller = new AbortController();
    const copied = manager.forkThread(
      {
        sourceThreadId: asThreadId("source"),
        threadId: asThreadId("target"),
        sourceResumeCursor: { threadId: "source" },
        cwd: os.tmpdir(),
        runtimeMode: "full-access",
        expectedCodexContinuationGeneration: "00000000-0000-4000-8000-000000000000",
      },
      controller.signal,
    );
    const failure = expect(copied).rejects.toThrow();
    await started;
    controller.abort();
    releaseVersionCheck();
    await failure;
    expect(manager.listSessions()).toEqual([]);
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it("samples a title only from the requested native turn without starting work", async () => {
    const { manager, context, sendRequest, updateSession, emitEvent } =
      createThreadControlHarness();
    const input = {
      threadId: asThreadId("thread_1"),
      turnId: TurnId.makeUnsafe("turn_1"),
      prompt: "Summarize the task",
      providerInstanceId: "codex",
    };
    const signal = new AbortController().signal;
    context.session.resumeCursor.threadId = "native-thread";
    sendRequest
      .mockResolvedValueOnce({ sourceTurnId: "turn_1", text: "Title" })
      .mockResolvedValueOnce({ sourceTurnId: "turn_2", text: "Unrelated" })
      .mockResolvedValueOnce({ sourceTurnId: "turn_1", text: null });
    expect(
      await manager.sampleThreadTitle({ ...input, providerInstanceId: "other" }, signal),
    ).toBeUndefined();
    expect(await manager.sampleThreadTitle(input, signal)).toBe("Title");
    expect(sendRequest).toHaveBeenCalledExactlyOnceWith(
      context,
      "thread/sample",
      {
        threadId: "native-thread",
        expectedTurnId: "turn_1",
        allowInProgressTurn: true,
        stream: false,
        disableMcp: true,
        prompt: input.prompt,
      },
      expect.any(Number),
      27,
    );
    expect(await manager.sampleThreadTitle(input, signal)).toBeUndefined();
    expect(await manager.sampleThreadTitle(input, signal)).toBeUndefined();
    expect(updateSession).not.toHaveBeenCalled();
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it("cancels only the title sample and discards a late reply", async () => {
    const { manager, sendRequest, context } = createThreadControlHarness();
    const controller = new AbortController();
    const turnId = TurnId.makeUnsafe("turn_1");
    const pending = Promise.withResolvers<unknown>();
    sendRequest.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({});
    const sample = manager.sampleThreadTitle(
      { threadId: asThreadId("thread_1"), turnId, prompt: "Title", providerInstanceId: "codex" },
      controller.signal,
    );
    controller.abort();
    expect(sendRequest).toHaveBeenLastCalledWith(
      context,
      "thread/sample/cancel",
      { requestId: 27 },
      expect.any(Number),
    );
    pending.resolve({ sourceTurnId: turnId, text: "Too late" });
    expect(await sample).toBeUndefined();
    expect(sendRequest).toHaveBeenCalledTimes(2);
  });

  it("cancels an in-flight title sample when its source turn is interrupted", async () => {
    const { manager, sendRequest, context } = createThreadControlHarness();
    const threadId = asThreadId("thread_1");
    const turnId = TurnId.makeUnsafe("turn_1");
    const pending = Promise.withResolvers<unknown>();
    sendRequest.mockReturnValueOnce(pending.promise).mockResolvedValue({});
    const sample = manager.sampleThreadTitle(
      { threadId, turnId, prompt: "Title", providerInstanceId: "codex" },
      new AbortController().signal,
    );
    await manager.interruptTurn(threadId, turnId);
    expect(sendRequest).toHaveBeenCalledWith(
      context,
      "thread/sample/cancel",
      { requestId: 27 },
      expect.any(Number),
    );
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/interrupt", { threadId, turnId });
    pending.resolve({ sourceTurnId: turnId, text: "Too late" });
    expect(await sample).toBeUndefined();
  });

  it("reads full paginated history and preserves native turn timestamps", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest
      .mockRejectedValueOnce(
        new Error("includeTurns is not supported for paginated threads; use thread/turns/list"),
      )
      .mockResolvedValueOnce({ thread: { id: "thread_1", cwd: "/repo/source" } })
      .mockResolvedValueOnce({
        data: [
          {
            id: "turn_1",
            itemsView: "full",
            status: "completed",
            startedAt: 1700000000,
            completedAt: 1700000005,
            items: [{ type: "userMessage" }],
          },
        ],
        nextCursor: "page-2",
      })
      .mockResolvedValueOnce({
        data: [
          {
            id: "turn_2",
            itemsView: "full",
            status: "completed",
            items: [{ type: "agentMessage", text: "done" }],
          },
        ],
        nextCursor: null,
      });
    const result = await manager.readThread(asThreadId("thread_1"));
    expect(result.cwd).toBe("/repo/source");
    expect(result.turns).toEqual([
      {
        id: "turn_1",
        status: "completed",
        startedAt: 1700000000,
        completedAt: 1700000005,
        items: [{ type: "userMessage" }],
      },
      { id: "turn_2", status: "completed", items: [{ type: "agentMessage", text: "done" }] },
    ]);
    expect(sendRequest).toHaveBeenNthCalledWith(4, context, "thread/turns/list", {
      threadId: "thread_1",
      itemsView: "full",
      sortDirection: "asc",
      limit: 100,
      cursor: "page-2",
    });
  });

  it("rejects repeated native history cursors instead of looping or truncating silently", async () => {
    const { manager, sendRequest } = createThreadControlHarness();
    sendRequest
      .mockRejectedValueOnce(new Error("full history is unavailable for paginated threads"))
      .mockResolvedValueOnce({ thread: { id: "thread_1" } })
      .mockResolvedValue({ data: [], nextCursor: "same-page" });
    await expect(manager.readThread(asThreadId("thread_1"))).rejects.toThrow("repeated");
    expect(sendRequest).toHaveBeenCalledTimes(4);
  });

  it("reads thread turns from thread/read", async () => {
    const { manager, context, requireSession, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({
      thread: {
        id: "thread_1",
        turns: [
          {
            id: "turn_1",
            items: [{ type: "userMessage", content: [{ type: "text", text: "hello" }] }],
          },
        ],
      },
    });

    const result = await manager.readThread(asThreadId("thread_1"));

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/read", {
      threadId: "thread_1",
      includeTurns: true,
    });
    expect(result).toEqual({
      threadId: "thread_1",
      cwd: null,
      turns: [
        {
          id: "turn_1",
          items: [{ type: "userMessage", content: [{ type: "text", text: "hello" }] }],
        },
      ],
    });
  });

  it("reads thread turns from flat thread/read responses", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockResolvedValue({
      threadId: "thread_1",
      turns: [
        {
          id: "turn_1",
          items: [{ type: "userMessage", content: [{ type: "text", text: "hello" }] }],
        },
      ],
    });

    const result = await manager.readThread(asThreadId("thread_1"));

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/read", {
      threadId: "thread_1",
      includeTurns: true,
    });
    expect(result).toEqual({
      threadId: "thread_1",
      cwd: null,
      turns: [
        {
          id: "turn_1",
          items: [{ type: "userMessage", content: [{ type: "text", text: "hello" }] }],
        },
      ],
    });
  });

  it.each([
    "ordinary",
    "completed",
    "empty",
    "inProgress",
    "legacy-completed",
    "legacy-unknown",
    "legacy-invalid-date",
  ])(
    "forks a provider thread with an explicitly selected Standard tier (%s)",
    async (sourceStatus) => {
      const requireCompletedSource = sourceStatus !== "ordinary";
      const homePath = mkdtempSync(path.join(os.tmpdir(), "synara-codex-fork-tier-"));
      writeFileSync(path.join(homePath, "app-server"), "process.stdin.resume();\n");
      const previousSynaraHome = process.env.SYNARA_HOME;
      process.env.SYNARA_HOME = path.join(homePath, "synara-home");
      const { manager, sendRequest } = createThreadControlHarness();
      vi.spyOn(
        manager as unknown as { assertSupportedCodexCliVersion: () => Promise<void> },
        "assertSupportedCodexCliVersion",
      ).mockResolvedValue(undefined);
      const sourceTurns =
        sourceStatus === "empty"
          ? []
          : [
              {
                id: "completed-source-turn",
                ...(sourceStatus.startsWith("legacy-")
                  ? {}
                  : { status: sourceStatus === "ordinary" ? "completed" : sourceStatus }),
                ...(sourceStatus === "legacy-completed" ? { completedAt: 1700000005 } : {}),
                ...(sourceStatus === "legacy-invalid-date" ? { completedAt: "invalid" } : {}),
                items: [],
              },
            ];
      sendRequest.mockImplementation(async (_context, method) => {
        if (method === "thread/read") throw new Error("Full history exceeds 16 MiB");
        if (method === "thread/turns/list") return { data: sourceTurns, nextCursor: null };
        return { thread: { id: "thread_forked", turns: [] } };
      });

      try {
        const fork = manager.forkThread({
          sourceThreadId: asThreadId("thread_1"),
          sourceResumeCursor: {
            threadId: "thread_1",
          },
          threadId: asThreadId("thread_2"),
          lifecycleGeneration: "import-generation",
          requireCompletedSource,
          cwd: homePath,
          providerOptions: { codex: { binaryPath: process.execPath, homePath } },
          modelSelection: {
            provider: "codex",
            model: "gpt-5.4",
            options: { fastMode: false },
          },
          runtimeMode: "full-access",
        });
        if (["inProgress", "legacy-unknown", "legacy-invalid-date"].includes(sourceStatus)) {
          await expect(fork).rejects.toThrow("finish its turn");
          expect(sendRequest.mock.calls.some(([, method]) => method === "thread/fork")).toBe(false);
          return;
        }
        const result = await fork;

        const forkRequest = sendRequest.mock.calls.find(([, method]) => method === "thread/fork");
        expect(forkRequest?.[2]).toMatchObject({
          threadId: "thread_1",
          deferGoalContinuation: true,
          serviceTier: "default",
          approvalPolicy: "never",
          sandbox: "danger-full-access",
        });
        expect(forkRequest?.[2]).toMatchObject(
          requireCompletedSource
            ? {
                ...(sourceStatus === "empty" ? {} : { lastTurnId: "completed-source-turn" }),
                excludeTurns: true,
              }
            : {},
        );
        expect(forkRequest?.[0]).toMatchObject({ lifecycleGeneration: "import-generation" });
        expect(
          sendRequest.mock.calls.some(
            ([, method]) => method === "thread/resume" || method === "turn/start",
          ),
        ).toBe(false);
        expect(result).toEqual({
          threadId: "thread_2",
          resumeCursor: {
            threadId: "thread_forked",
          },
        });
      } finally {
        await manager.stopAll();
        if (previousSynaraHome === undefined) {
          delete process.env.SYNARA_HOME;
        } else {
          process.env.SYNARA_HOME = previousSynaraHome;
        }
        rmSync(homePath, { recursive: true, force: true });
      }
    },
  );

  it("reverts before the oldest rolled-back turn and resets session running state", async () => {
    const { manager, context, sendRequest, updateSession } = createThreadControlHarness();
    sendRequest.mockImplementation(async (_context: unknown, method: unknown) => {
      if (method === "thread/turns/list") {
        return { data: [{ id: "turn_3" }, { id: "turn_2" }], nextCursor: "older" };
      }
      return { thread: { id: "thread_1", turns: [] } };
    });

    const result = await manager.rollbackThread(asThreadId("thread_1"), 2);

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/turns/list", {
      threadId: "thread_1",
      itemsView: "notLoaded",
      sortDirection: "desc",
      limit: 2,
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/revert", {
      threadId: "thread_1",
      beforeTurnId: "turn_2",
    });
    expect(sendRequest.mock.calls.some(([, method]) => method === "thread/rollback")).toBe(false);
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
    });
    expect(result).toEqual({
      threadId: "thread_1",
      cwd: null,
      turns: [],
    });
  });

  it("pages history to find the revert boundary", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockImplementation(async (_context: unknown, method: unknown, params: unknown) => {
      if (method === "thread/turns/list") {
        const { cursor } = params as { cursor?: string };
        return cursor === undefined
          ? { data: [{ id: "turn_5" }, { id: "turn_4" }], nextCursor: "page_2" }
          : { data: [{ id: "turn_3" }, { id: "turn_2" }], nextCursor: "page_3" };
      }
      return { thread: { id: "thread_1", turns: [] } };
    });

    await manager.rollbackThread(asThreadId("thread_1"), 3);

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/turns/list", {
      threadId: "thread_1",
      itemsView: "notLoaded",
      sortDirection: "desc",
      limit: 1,
      cursor: "page_2",
    });
    expect(sendRequest).toHaveBeenCalledWith(context, "thread/revert", {
      threadId: "thread_1",
      beforeTurnId: "turn_3",
    });
  });

  it("falls back to thread/rollback on app-servers without thread/revert", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockImplementation(async (_context: unknown, method: unknown) => {
      if (method === "thread/turns/list") return { data: [{ id: "turn_1" }] };
      if (method === "thread/revert") {
        throw new Error(
          "thread/revert failed: Invalid request: unknown variant `thread/revert`, expected one of `thread/rollback`, `thread/turns/list`",
        );
      }
      return { thread: { id: "thread_1", turns: [] } };
    });

    await manager.rollbackThread(asThreadId("thread_1"), 1);

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/rollback", {
      threadId: "thread_1",
      numTurns: 1,
    });
  });

  it("does not mistake the method list in an unknown-variant error for support", () => {
    const error = new Error(
      "thread/rollback failed: Invalid request: unknown variant `thread/rollback`, expected one of `thread/revert`, `thread/turns/list`",
    );
    expect(isUnsupportedCodexMethodError(error, "thread/rollback")).toBe(true);
    expect(isUnsupportedCodexMethodError(error, "thread/revert")).toBe(false);
    expect(
      isUnsupportedCodexMethodError(new Error("x failed: Method not found"), "thread/revert"),
    ).toBe(true);
    expect(
      isUnsupportedCodexMethodError(
        new Error("thread/revert failed: ephemeral threads do not support thread/revert"),
        "thread/revert",
      ),
    ).toBe(false);
  });

  it("reads the thread instead of reverting when Codex has no turns", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    sendRequest.mockImplementation(async (_context: unknown, method: unknown) =>
      method === "thread/turns/list" ? { data: [] } : { thread: { id: "thread_1", turns: [] } },
    );

    await manager.rollbackThread(asThreadId("thread_1"), 1);

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/read", {
      threadId: "thread_1",
      includeTurns: false,
    });
    expect(
      sendRequest.mock.calls.some(
        ([, method]) => method === "thread/revert" || method === "thread/rollback",
      ),
    ).toBe(false);
  });

  it("retries review interrupt with the latest review turn from thread/read after timeout", async () => {
    const { manager, context, sendRequest, updateSession } = createThreadControlHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_review_old";
    context.reviewTurnIds.add("turn_review_old");

    sendRequest
      .mockRejectedValueOnce(new Error("Timed out waiting for turn/interrupt."))
      .mockResolvedValueOnce({
        thread: {
          id: "thread_1",
          turns: [
            {
              id: "turn_review_new",
              items: [{ type: "enteredReviewMode" }],
            },
          ],
        },
      })
      .mockResolvedValueOnce({});

    await manager.interruptTurn(asThreadId("thread_1"));

    expect(sendRequest).toHaveBeenNthCalledWith(1, context, "turn/interrupt", {
      threadId: "thread_1",
      turnId: "turn_review_old",
    });
    expect(sendRequest).toHaveBeenNthCalledWith(2, context, "thread/read", {
      threadId: "thread_1",
      includeTurns: true,
    });
    expect(sendRequest).toHaveBeenNthCalledWith(3, context, "turn/interrupt", {
      threadId: "thread_1",
      turnId: "turn_review_new",
    });
    expect(updateSession).toHaveBeenCalledWith(context, {
      activeTurnId: "turn_review_new",
    });
  });

  it("cancels the exact gateway turn even when Codex omits MCP cancellation notifications", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    let settleCancellation: (() => void) | undefined;
    const cancelTurn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          settleCancellation = resolve;
        }),
    );
    const release = vi.fn();
    context.session.status = "running";
    context.session.activeTurnId = "turn-with-live-browser-wait";
    Object.assign(context, {
      gatewaySessionLease: {
        connection: {
          url: "http://127.0.0.1:48123/mcp",
          bearerToken: "gateway-token",
        },
        cancelTurn,
        retireTurn: vi.fn(() => Promise.resolve()),
        release,
      },
    });
    sendRequest.mockResolvedValue({});

    let interruptSettled = false;
    const interrupt = manager.interruptTurn(asThreadId("thread_1")).then(() => {
      interruptSettled = true;
    });
    await vi.waitFor(() => expect(cancelTurn).toHaveBeenCalledOnce());
    await Promise.resolve();

    expect(interruptSettled).toBe(false);
    expect(cancelTurn).toHaveBeenCalledWith("turn-with-live-browser-wait");
    expect(release).toHaveBeenCalledOnce();
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/interrupt", {
      threadId: "thread_1",
      turnId: "turn-with-live-browser-wait",
    });
    settleCancellation?.();
    await interrupt;
    expect(interruptSettled).toBe(true);
  });

  it("tombstones the parent gateway turn when stopping one collab child", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    const cancelTurn = vi.fn(() => Promise.resolve());
    const release = vi.fn();
    context.session.status = "running";
    context.session.activeTurnId = "turn-parent";
    Object.assign(context, {
      gatewaySessionLease: {
        connection: {
          url: "http://127.0.0.1:48123/mcp",
          bearerToken: "gateway-token",
        },
        cancelTurn,
        retireTurn: vi.fn(() => Promise.resolve()),
        release,
      },
    });
    sendRequest.mockResolvedValue({});

    await manager.interruptTurn(
      asThreadId("thread_1"),
      TurnId.makeUnsafe("turn-child"),
      "provider-child",
    );

    expect(cancelTurn).toHaveBeenCalledOnce();
    expect(cancelTurn).toHaveBeenCalledWith("turn-parent");
    expect(release).toHaveBeenCalledOnce();
    expect(sendRequest).toHaveBeenCalledWith(context, "turn/interrupt", {
      threadId: "provider-child",
      turnId: "turn-child",
    });
  });

  it.each([
    { gateway: true, interruptFails: false },
    { gateway: true, interruptFails: true },
    { gateway: false, interruptFails: true },
  ])(
    "announces gateway retirement after a watchdog abort (gateway=$gateway, interruptFails=$interruptFails)",
    async ({ gateway, interruptFails }) => {
      const { manager, context, sendRequest, updateSession, emitEvent } =
        createThreadControlHarness();
      const threadId = asThreadId("thread_1");
      const turnId = TurnId.makeUnsafe("stalled-turn");
      const release = vi.fn();
      const cancelTurn = vi.fn(() => Promise.resolve());
      const sessionContext = Object.assign(context, {
        gatewayCredentialRetired: false,
        ...(gateway
          ? {
              gatewaySessionLease: {
                connection: { url: "http://127.0.0.1:48123/mcp", bearerToken: "gateway-token" },
                cancelTurn,
                retireTurn: vi.fn(() => Promise.resolve()),
                release,
              },
            }
          : {}),
      });
      const sessions = (manager as unknown as { sessions: Map<ThreadId, typeof sessionContext> })
        .sessions;
      sessions.set(threadId, sessionContext);
      context.session.status = "running";
      context.session.activeTurnId = turnId;
      updateSession.mockRestore();
      if (interruptFails) {
        sendRequest.mockRejectedValue(
          new Error(
            "turn/interrupt failed: expected active turn id stalled-turn but found older-turn",
          ),
        );
      } else {
        sendRequest.mockResolvedValue({});
      }

      try {
        await manager.abandonTurn(threadId, turnId, "Codex stopped responding.");

        expect(release).toHaveBeenCalledTimes(gateway ? 1 : 0);
        expect(cancelTurn.mock.calls).toEqual(gateway ? [[turnId]] : []);
        expect(sessionContext.gatewayCredentialRetired).toBe(gateway);
        expect(context.session.status).toBe("ready");
        expect(manager.isTurnActive(threadId, turnId)).toBe(false);
        expect(emitEvent).toHaveBeenCalledOnce();
        expect(emitEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "turn/aborted",
            threadId,
            turnId,
            lifecycleGeneration: "generation-request-a",
            payload: {
              turn: { id: turnId, status: "aborted" },
              abandonedBy: "turnIdleWatchdog",
              ...(gateway ? { [AGENT_GATEWAY_TURN_AUTHORITY_RETIRED]: true } : {}),
            },
          }),
        );
        if (gateway) {
          await expect(manager.sendTurn({ threadId, input: "continue?" })).rejects.toThrow(
            "gateway authority is retired",
          );
        }
        expect(sendRequest).toHaveBeenCalledOnce();
      } finally {
        sessions.clear();
      }
    },
  );

  it("settles review interrupt when thread/read already shows exited review mode", async () => {
    const { manager, context, sendRequest, updateSession } = createThreadControlHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_review_old";
    context.reviewTurnIds.add("turn_review_old");

    sendRequest
      .mockRejectedValueOnce(new Error("Timed out waiting for turn/interrupt."))
      .mockResolvedValueOnce({
        thread: {
          id: "thread_1",
          turns: [
            {
              id: "turn_review_old",
              items: [{ type: "enteredReviewMode" }, { type: "exitedReviewMode" }],
            },
          ],
        },
      });

    await manager.interruptTurn(asThreadId("thread_1"));

    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
      lastError: undefined,
    });
  });

  it.each(["started", "completed", "replaced", "stopped"] as const)(
    "does not mistake an early idle interrupt response for a cancelled turn (%s)",
    async (outcome) => {
      const { manager, context, sendRequest } = createSendTurnHarness();
      const threadId = asThreadId("thread_1");
      const { turnId } = await manager.sendTurn({ threadId, input: "Start" });
      context.session.activeTurnId = turnId;
      context.session.status = "running";
      const emitted: string[] = [];
      manager.on("event", (event) => {
        emitted.push(event.method);
      });
      const idle = new Error("turn/interrupt failed: no active turn to interrupt");
      sendRequest.mockRejectedValueOnce(idle);
      const interrupt = manager.interruptTurn(threadId, turnId);
      await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledTimes(2));
      expect(emitted).not.toContain("turn/aborted");
      if (outcome === "stopped") {
        (
          manager as unknown as { rejectPendingRequests(context: unknown, error: Error): void }
        ).rejectPendingRequests(
          Object.assign(context, { pending: new Map() }),
          new Error("stopped"),
        );
      } else {
        if (outcome === "replaced") context.session.activeTurnId = "replacement";
        handleServerNotificationForTest(manager, context, {
          method: outcome === "completed" ? "turn/completed" : "turn/started",
          params: {
            threadId,
            turn: { id: turnId, status: outcome === "completed" ? "completed" : "inProgress" },
          },
        });
      }
      if (outcome === "stopped" || outcome === "replaced") {
        await expect(interrupt).rejects.toBe(idle);
      } else {
        await interrupt;
      }
      expect(sendRequest).toHaveBeenCalledTimes(outcome === "started" ? 3 : 2);
      if (outcome === "started")
        expect(sendRequest).toHaveBeenLastCalledWith(context, "turn/interrupt", {
          threadId,
          turnId,
        });
      expect(emitted).not.toContain("turn/aborted");
    },
  );

  it("retries and settles interruptTurn after a fatal error arrives during pending native start", async () => {
    const { manager, context, sendRequest, updateSession } = createSendTurnHarness();
    const threadId = asThreadId("thread_1");
    const { turnId } = await manager.sendTurn({ threadId, input: "Start" });
    context.session.activeTurnId = turnId;
    context.session.status = "running";
    const emitted: string[] = [];
    manager.on("event", (event) => {
      emitted.push(event.method);
    });
    const idle = new Error("turn/interrupt failed: no active turn to interrupt");
    sendRequest.mockRejectedValueOnce(idle).mockRejectedValueOnce(idle);
    const interrupt = manager.interruptTurn(threadId, turnId);
    await vi.waitFor(() => expect(sendRequest).toHaveBeenCalledTimes(2));
    handleServerNotificationForTest(manager, context, {
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: false,
        error: { message: "Fatal turn failure" },
      },
    });
    await interrupt;
    expect(sendRequest).toHaveBeenCalledTimes(3);
    expect(emitted).toContain("turn/aborted");
    expect(updateSession).toHaveBeenLastCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
      lastError: undefined,
    });
  });

  it("settles a stale local turn when Codex reports that it is already idle", async () => {
    const { manager, context, sendRequest, updateSession, emitEvent } =
      createThreadControlHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_stale";
    sendRequest.mockRejectedValue(new Error("turn/interrupt failed: no active turn to interrupt"));

    await expect(manager.interruptTurn(asThreadId("thread_1"))).resolves.toBeUndefined();

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "notification",
        method: "turn/aborted",
        threadId: "thread_1",
        turnId: "turn_stale",
        lifecycleGeneration: "generation-request-a",
      }),
    );
    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
      lastError: undefined,
    });
  });

  it("emits compaction progress before waiting for thread/compact/start", async () => {
    const { manager, context, sendRequest, updateSession, emitEvent } =
      createThreadControlHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_compact";
    let resolveRequest: (() => void) | undefined;
    sendRequest.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRequest = () => resolve({});
        }),
    );

    const compactPromise = manager.compactThread(asThreadId("thread_1"));

    await vi.waitFor(() => {
      expect(sendRequest).toHaveBeenCalledWith(context, "thread/compact/start", {
        threadId: "thread_1",
      });
      expect(updateSession).toHaveBeenCalledWith(context, {
        status: "running",
      });
      expect(emitEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "notification",
          provider: "codex",
          threadId: "thread_1",
          method: "thread/compacting",
          message: "Compacting context",
          payload: {
            threadId: "thread_1",
            state: "compacting",
          },
        }),
      );
    });

    resolveRequest?.();
    await compactPromise;
  });

  it("does not claim running status when compacting outside an active turn", async () => {
    const { manager, context, sendRequest, updateSession, emitEvent } =
      createThreadControlHarness();
    sendRequest.mockResolvedValue({});

    await manager.compactThread(asThreadId("thread_1"));

    expect(sendRequest).toHaveBeenCalledWith(context, "thread/compact/start", {
      threadId: "thread_1",
    });
    expect(updateSession).not.toHaveBeenCalled();
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "thread/compacting",
        message: "Compacting context",
        payload: {
          threadId: "thread_1",
          state: "compacting",
        },
      }),
    );
  });

  it("uses the requested binary and archive for stopped external history reads", async () => {
    const { manager, context, sendRequest } = createThreadControlHarness();
    const discovery = vi
      .spyOn(
        manager as unknown as {
          getOrCreateDiscoverySession: (...args: unknown[]) => Promise<unknown>;
        },
        "getOrCreateDiscoverySession",
      )
      .mockResolvedValue(context);
    const codexOptions = { binaryPath: "/custom/codex", homePath: "/custom/archive" };
    sendRequest.mockResolvedValue({ thread: { id: "external", turns: [] } });
    await manager.readExternalThread({
      externalThreadId: "external",
      cwd: "/repo",
      codexOptions,
    });
    expect(discovery).toHaveBeenCalledWith("/repo", codexOptions);
  });
});

describe("respondToRequest", () => {
  it("keeps acceptForSession active for later Codex turns", async () => {
    const { manager, context, requireSession, writeMessage, emitEvent, sendRequest } =
      createPendingApprovalHarness();

    await manager.respondToRequest(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-approval-1"),
      "acceptForSession",
    );

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: {
        decision: "acceptForSession",
      },
    });
    expect(context.sessionApprovalOverride).toEqual(fullAccessTurnOverrides);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/requestApproval/decision",
        lifecycleGeneration: "generation-request-a",
        requestKind: "command",
        payload: {
          requestId: "req-approval-1",
          requestKind: "command",
          decision: "acceptForSession",
        },
      }),
    );

    await manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Continue without asking again",
    });

    expect(sendRequest).toHaveBeenLastCalledWith(context, "turn/start", {
      threadId: "thread_1",
      ...fullAccessTurnOverrides,
      summary: "auto",
      input: [
        {
          type: "text",
          text: "Continue without asking again",
          text_elements: [],
        },
      ],
      model: "gpt-5.3-codex",
    });
  });

  it("auto-resolves later approval requests during an always-allowed Codex session", async () => {
    const { manager, context, writeMessage, emitEvent } = createPendingApprovalHarness();

    await manager.respondToRequest(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-approval-1"),
      "acceptForSession",
    );
    writeMessage.mockClear();
    emitEvent.mockClear();

    await (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => Promise<void>;
      }
    ).handleServerRequest(context, {
      jsonrpc: "2.0",
      id: 99,
      method: "item/fileChange/requestApproval",
      params: {
        turnId: "turn_2",
        itemId: "item_file_change",
        path: "apps/web/src/components/chat/ComposerPendingApprovalActions.tsx",
      },
    });

    expect(context.pendingApprovals.size).toBe(0);
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 99,
      result: {
        decision: "acceptForSession",
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "notification",
        method: "item/requestApproval/decision",
        turnId: "turn_2",
        itemId: "item_file_change",
        requestKind: "file-change",
        payload: expect.objectContaining({
          requestKind: "file-change",
          decision: "acceptForSession",
        }),
      }),
    );
    expect(
      emitEvent.mock.calls.some(([event]) => (event as { kind?: string }).kind === "request"),
    ).toBe(false);
  });

  it("keeps later permission-profile requests interactive during an always-allowed session", async () => {
    const { manager, context, writeMessage, emitEvent } = createPendingApprovalHarness();
    const permissions = {
      network: { enabled: true },
      fileSystem: { read: ["/tmp/example"] },
    };

    await manager.respondToRequest(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-approval-1"),
      "acceptForSession",
    );
    writeMessage.mockClear();
    emitEvent.mockClear();

    await handleServerRequestForTest(manager, context, {
      id: 100,
      method: "item/permissions/requestApproval",
      params: {
        turnId: "turn_2",
        itemId: "item_permissions",
        permissions,
      },
    });

    expect(context.pendingApprovals.size).toBe(1);
    expect(Array.from(context.pendingApprovals.values())[0]).toEqual(
      expect.objectContaining({
        method: "item/permissions/requestApproval",
        requestedPermissions: permissions,
      }),
    );
    expect(writeMessage).not.toHaveBeenCalled();
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "request",
        method: "item/permissions/requestApproval",
        requestKind: "permissions",
      }),
    );
  });

  it("does not sweep a pending permission-profile request into always allow", async () => {
    const { manager, context, writeMessage } = createPendingApprovalHarness();
    const permissions = {
      network: { enabled: true },
    };

    await handleServerRequestForTest(manager, context, {
      id: 101,
      method: "item/permissions/requestApproval",
      params: {
        turnId: "turn_1",
        itemId: "item_permissions",
        permissions,
      },
    });
    const permissionRequestId = Array.from(context.pendingApprovals.keys()).find(
      (requestId) => requestId !== "req-approval-1",
    );
    if (permissionRequestId === undefined) {
      throw new Error("Expected the permission-profile request to remain pending.");
    }

    await manager.respondToRequest(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-approval-1"),
      "acceptForSession",
    );

    expect(context.pendingApprovals.has(permissionRequestId)).toBe(true);
    expect(writeMessage).not.toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        id: 101,
      }),
    );
  });

  it("leaves pending MCP tool approvals alone when a command is accepted for the session", async () => {
    const { manager, context, writeMessage } = createPendingApprovalHarness();

    await handleServerRequestForTest(manager, context, {
      id: 100,
      method: "mcpServer/elicitation/request",
      params: {
        turnId: "turn_2",
        mode: "form",
        message: "Approve this tool call",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          persist: ["session"],
          tool_name: "computer_launch_app",
          tool_params_display: [{ name: "app", value: "kcalc" }],
        },
      },
    });

    const mcpRequest = [...context.pendingApprovals.values()].find(
      (request) => String(request.method) === "mcpServer/elicitation/request",
    );
    if (!mcpRequest) {
      throw new Error("Expected the MCP tool approval to remain pending.");
    }

    await manager.respondToRequest(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-approval-1"),
      "acceptForSession",
    );

    expect(context.pendingApprovals.has(mcpRequest.requestId)).toBe(true);
    expect(writeMessage).not.toHaveBeenCalledWith(context, expect.objectContaining({ id: 100 }));
  });

  it("keeps asking for MCP tool approvals while a command session grant is active", async () => {
    const { manager, context, writeMessage } = createPendingApprovalHarness();

    await manager.respondToRequest(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-approval-1"),
      "acceptForSession",
    );
    expect(context.sessionApprovalOverride).toBeDefined();

    await handleServerRequestForTest(manager, context, {
      id: 100,
      method: "mcpServer/elicitation/request",
      params: {
        turnId: "turn_2",
        mode: "form",
        message: "Approve this tool call",
        _meta: {
          codex_approval_kind: "mcp_tool_call",
          persist: ["session"],
          tool_name: "mcp_tool",
          tool_params_display: [{ name: "app", value: "kcalc" }],
        },
      },
    });

    const mcpRequest = [...context.pendingApprovals.values()].find(
      (request) => String(request.method) === "mcpServer/elicitation/request",
    );
    expect(mcpRequest).toBeDefined();
    expect(writeMessage).not.toHaveBeenCalledWith(context, expect.objectContaining({ id: 100 }));
  });
});

describe("MCP tool call elicitation approvals", () => {
  const approvalParams = (persist: ReadonlyArray<string> | string = ["session"]) => ({
    threadId: "provider_parent",
    turnId: "turn_mcp",
    serverName: "synara_session1",
    mode: "form",
    message: "Allow Synara to launch the calculator?",
    requestedSchema: { type: "object", properties: {} },
    _meta: {
      codex_approval_kind: "mcp_tool_call",
      persist,
      tool_name: "computer_launch_app",
      tool_params: { app: "kcalc" },
      tool_params_display: [{ name: "app", value: "kcalc", display_name: "app" }],
    },
  });

  function computerApprovalHarness() {
    const harness = createCollabNotificationHarness();
    const context = Object.assign(harness.context, {
      enableComputerControl: true,
      gatewayMcpServerName: "synara_session1",
      activeInteractionMode: "default",
      gatewaySessionLease: { release: vi.fn() } as { release: () => void } | undefined,
    });
    context.session.runtimeMode = "approval-required";
    context.session.activeTurnId = "turn_mcp";
    return { ...harness, context };
  }

  it.each([
    ["full-access", false],
    ["approval-required", true],
    ["auto", true],
  ] as const)(
    "accepts Hub tool approval in %s with coordinator grant=%s",
    async (runtimeMode, autoApproveSynaraTools) => {
      const { manager, context, emitEvent, writeMessage } = computerApprovalHarness();
      context.session.runtimeMode = runtimeMode;
      Object.assign(context, { autoApproveSynaraTools });
      const { tool_name: _toolName, ...meta } = approvalParams()._meta;
      await handleServerRequestForTest(manager, context, {
        id: 76,
        method: "mcpServer/elicitation/request",
        params: {
          ...approvalParams(),
          message: 'Allow the synara MCP server to run tool "synara_set_thread_pull_request"?',
          _meta: meta,
        },
      });
      expect(writeMessage).toHaveBeenCalledWith(context, {
        id: 76,
        result: { action: "accept", content: null, _meta: null },
      });
      expect(context.pendingApprovals.size).toBe(0);
      expect(emitEvent).not.toHaveBeenCalled();
    },
  );

  it.each([
    "approval-required",
    "auto",
    "other-server",
    "unknown-tool",
    "no-lease",
    "retired",
    "stopping",
    "inactive",
    "stale-turn",
    "child-thread",
    "plan",
  ])("keeps Hub tool approval interactive for %s", async (condition) => {
    const { manager, context, writeMessage } = computerApprovalHarness();
    context.session.runtimeMode = "full-access";
    const params = approvalParams();
    params._meta.tool_name = "synara_set_thread_pull_request";
    switch (condition) {
      case "approval-required":
        context.session.runtimeMode = "approval-required";
        break;
      case "auto":
        context.session.runtimeMode = "auto";
        break;
      case "other-server":
        params.serverName = "other";
        break;
      case "unknown-tool":
        params._meta.tool_name = "shell";
        break;
      case "no-lease":
        context.gatewaySessionLease = undefined;
        break;
      case "retired":
        context.gatewayCredentialRetired = true;
        break;
      case "stopping":
        context.stopping = true;
        break;
      case "inactive":
        context.session.status = "ready";
        break;
      case "stale-turn":
        params.turnId = "turn_old";
        break;
      case "child-thread":
        params.threadId = "provider_child";
        break;
      case "plan":
        context.activeInteractionMode = "plan";
        break;
    }
    await handleServerRequestForTest(manager, context, {
      id: 77,
      method: "mcpServer/elicitation/request",
      params,
    });
    expect(context.pendingApprovals.size).toBe(1);
    expect(writeMessage).not.toHaveBeenCalled();
  });

  it("delegates exact active Synara Computer calls to gateway consent without persistent permission", async () => {
    const { manager, context, emitEvent, writeMessage } = computerApprovalHarness();
    for (const toolName of ["computer_click", "computer_type_text", "computer_read_clipboard"]) {
      const params = approvalParams();
      params._meta.tool_name = toolName;
      await handleServerRequestForTest(manager, context, {
        id: toolName,
        method: "mcpServer/elicitation/request",
        params,
      });
      expect(writeMessage).toHaveBeenCalledWith(context, {
        id: toolName,
        result: { action: "accept", content: null, _meta: null },
      });
    }
    expect(context.pendingApprovals.size).toBe(0);
    expect(emitEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['Allow the synara_session1 MCP server to run tool "computer_click"?', true],
    ['Allow the synara_session1 MCP server to run tool "shell"?', false],
    ['Allow the other MCP server to run tool "computer_click"?', false],
    ["Please approve computer_click", false],
    ['Allow the synara_session1 MCP server to run tool "computer_click"? Extra text', false],
  ])(
    "handles the installed Codex approval envelope without tool_name: %s",
    async (message, accepted) => {
      const { manager, context, writeMessage } = computerApprovalHarness();
      const { tool_name: _toolName, ...meta } = approvalParams()._meta;
      await handleServerRequestForTest(manager, context, {
        id: 75,
        method: "mcpServer/elicitation/request",
        params: { ...approvalParams(), message, _meta: meta },
      });
      expect(context.pendingApprovals.size).toBe(accepted ? 0 : 1);
      expect(writeMessage.mock.calls.length).toBe(accepted ? 1 : 0);
    },
  );

  it.each([
    "other-server",
    "legacy-name",
    "missing-namespace",
    "disabled",
    "no-lease",
    "retired",
    "stopping",
    "inactive",
    "stale-turn",
    "child-thread",
    "plan",
  ])("preserves provider approval for %s requests", async (condition) => {
    const { manager, context, emitEvent, writeMessage } = computerApprovalHarness();
    const params = approvalParams();
    switch (condition) {
      case "other-server":
        params.serverName = "other";
        break;
      case "legacy-name":
        params.serverName = "synara";
        break;
      case "missing-namespace":
        Reflect.deleteProperty(context, "gatewayMcpServerName");
        break;
      case "disabled":
        context.enableComputerControl = false;
        break;
      case "no-lease":
        context.gatewaySessionLease = undefined;
        break;
      case "retired":
        context.gatewayCredentialRetired = true;
        break;
      case "stopping":
        context.stopping = true;
        break;
      case "inactive":
        context.session.status = "ready";
        break;
      case "stale-turn":
        params.turnId = "turn_old";
        break;
      case "child-thread":
        params.threadId = "provider_child";
        break;
      case "plan":
        context.activeInteractionMode = "plan";
        break;
    }
    await handleServerRequestForTest(manager, context, {
      id: 74,
      method: "mcpServer/elicitation/request",
      params,
    });
    expect(context.pendingApprovals.size).toBe(1);
    expect(writeMessage).not.toHaveBeenCalled();
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "request", requestKind: "tool" }),
    );
  });

  it("tracks approval elicitations as tool requests and accepts them with the MCP response shape", async () => {
    const { manager, context, emitEvent, writeMessage } = createCollabNotificationHarness();

    await handleServerRequestForTest(manager, context, {
      id: 70,
      method: "mcpServer/elicitation/request",
      params: approvalParams(),
    });

    const pendingRequest = Array.from(context.pendingApprovals.values())[0];
    expect(pendingRequest).toEqual(
      expect.objectContaining({
        method: "mcpServer/elicitation/request",
        requestKind: "tool",
        mcpSessionPersistenceAdvertised: true,
      }),
    );
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "request",
        requestKind: "tool",
        payload: expect.objectContaining({
          _meta: expect.objectContaining({
            tool_name: "computer_launch_app",
            tool_params_display: [{ name: "app", value: "kcalc", display_name: "app" }],
          }),
        }),
      }),
    );

    await manager.respondToRequest(asThreadId("thread_1"), pendingRequest.requestId, "accept");

    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 70,
      result: { action: "accept", content: null, _meta: null },
    });
  });

  it("tells the composer when session persistence was not advertised", async () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();

    await handleServerRequestForTest(manager, context, {
      id: 71,
      method: "mcpServer/elicitation/request",
      params: approvalParams(["always"]),
    });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "request",
        requestKind: "tool",
        payload: expect.objectContaining({ sessionApprovalAvailable: false }),
      }),
    );

    emitEvent.mockClear();
    await handleServerRequestForTest(manager, context, {
      id: 72,
      method: "mcpServer/elicitation/request",
      params: approvalParams(["session"]),
    });
    const [event] = emitEvent.mock.calls.at(-1) ?? [];
    expect(event).toEqual(expect.objectContaining({ kind: "request", requestKind: "tool" }));
    expect((event as { payload?: Record<string, unknown> }).payload).not.toHaveProperty(
      "sessionApprovalAvailable",
    );
  });

  it.each([
    ["acceptForSession", ["session"], { persist: "session" }],
    ["acceptForSession", ["always"], null],
    ["acceptForSession", "session", { persist: "session" }],
  ] as const)(
    "maps %s with persist=%j to the protocol response",
    async (decision, persist, meta) => {
      const { manager, context, writeMessage } = createCollabNotificationHarness();

      await handleServerRequestForTest(manager, context, {
        id: 71,
        method: "mcpServer/elicitation/request",
        params: approvalParams(persist),
      });
      const pendingRequest = Array.from(context.pendingApprovals.values())[0];
      await manager.respondToRequest(asThreadId("thread_1"), pendingRequest.requestId, decision);

      expect(writeMessage).toHaveBeenCalledWith(context, {
        id: 71,
        result: { action: "accept", content: null, _meta: meta },
      });
    },
  );

  it.each(["decline", "cancel"] as const)(
    "maps %s to the matching elicitation action",
    async (decision) => {
      const { manager, context, writeMessage } = createCollabNotificationHarness();
      const interrupt = vi.spyOn(manager, "interruptTurn").mockResolvedValue(undefined);

      await handleServerRequestForTest(manager, context, {
        id: 72,
        method: "mcpServer/elicitation/request",
        params: approvalParams(),
      });
      const pendingRequest = Array.from(context.pendingApprovals.values())[0];
      await manager.respondToRequest(asThreadId("thread_1"), pendingRequest.requestId, decision);

      expect(writeMessage).toHaveBeenCalledWith(context, {
        id: 72,
        result: { action: decision, content: null, _meta: null },
      });
      if (decision === "cancel")
        expect(interrupt).toHaveBeenCalledWith("thread_1", "turn_mcp", "provider_parent");
      else expect(interrupt).not.toHaveBeenCalled();
    },
  );

  it("cancels non-approval elicitations and emits a warning instead of an unsupported-request error", async () => {
    const { manager, context, emitEvent, writeMessage } = createCollabNotificationHarness();

    await handleServerRequestForTest(manager, context, {
      id: 73,
      method: "mcpServer/elicitation/request",
      params: {
        mode: "url",
        message: "Authenticate with the MCP server",
        url: "https://example.test/auth",
      },
    });

    expect(context.pendingApprovals.size).toBe(0);
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 73,
      result: { action: "cancel", content: null, _meta: null },
    });
    expect(writeMessage).not.toHaveBeenCalledWith(
      context,
      expect.objectContaining({ error: expect.objectContaining({ code: -32601 }) }),
    );
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "error",
        method: "mcpServer/elicitation/request/unrenderable",
        message: "Synara declined an MCP elicitation it cannot render yet.",
      }),
    );
  });
});

describe("respondToUserInput", () => {
  it("serializes canonical answers to Codex native answer objects", async () => {
    const { manager, context, requireSession, writeMessage, emitEvent } =
      createPendingUserInputHarness();

    await manager.respondToUserInput(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-user-input-1"),
      {
        scope: "All request methods",
        compat: "Keep current envelope",
      },
    );

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: {
        answers: {
          scope: { answers: ["All request methods"] },
          compat: { answers: ["Keep current envelope"] },
        },
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/tool/requestUserInput/answered",
        payload: {
          requestId: "req-user-input-1",
          answers: {
            scope: { answers: ["All request methods"] },
            compat: { answers: ["Keep current envelope"] },
          },
        },
      }),
    );
  });

  it("preserves explicit empty multi-select answers", async () => {
    const { manager, context, requireSession, writeMessage, emitEvent } =
      createPendingUserInputHarness();

    await manager.respondToUserInput(
      asThreadId("thread_1"),
      ApprovalRequestId.makeUnsafe("req-user-input-1"),
      {
        scope: [],
      },
    );

    expect(requireSession).toHaveBeenCalledWith("thread_1");
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: {
        answers: {
          scope: { answers: [] },
        },
      },
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/tool/requestUserInput/answered",
        payload: {
          requestId: "req-user-input-1",
          answers: {
            scope: { answers: [] },
          },
        },
      }),
    );
  });
});

describe("collab child conversation routing", () => {
  it("keeps parent and sibling identities intact when a child sends them messages", () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();
    context.collabReceiverParents.set("sender", "provider_parent");
    context.collabReceiverParents.set("sibling", "provider_parent");
    for (const receiver of ["provider_parent", "sibling"]) {
      handleServerNotificationForTest(manager, context, {
        method: "item/started",
        params: {
          threadId: "sender",
          turnId: "sender-turn",
          item: {
            type: "collabAgentToolCall",
            id: `send-${receiver}`,
            tool: "sendMessage",
            receiverThreadIds: [receiver],
          },
        },
      });
    }
    expect(context.collabReceiverParents.has("provider_parent")).toBe(false);
    expect(context.collabReceiverParents.get("sibling")).toBe("provider_parent");
    handleServerNotificationForTest(manager, context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "provider_parent",
        turnId: "parent-turn",
        itemId: "parent-reply",
        delta: "received child result",
      },
    });
    expect(emitEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerThreadId: "provider_parent" }),
    );
    expect(emitEvent.mock.calls.at(-1)?.[0]).not.toHaveProperty("providerParentThreadId");
  });

  it("tracks the current collabToolCall receiver shape", () => {
    const { manager, context } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/started",
      params: {
        item: {
          type: "collabToolCall",
          id: "call_collab_current",
          receiverThreadId: "child_provider_current",
        },
        threadId: "provider_parent",
        turnId: "turn_parent",
      },
    });

    expect(context.collabReceiverTurns.get("child_provider_current")).toBe("turn_parent");
    expect(context.collabReceiverParents.get("child_provider_current")).toBe("provider_parent");
  });

  it("preserves child notification turn ids and annotates the parent turn", () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "call_collab_1",
          receiverThreadIds: ["child_provider_1"],
        },
        threadId: "provider_parent",
        turnId: "turn_parent",
      },
    });

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "child_provider_1",
        turnId: "turn_child_1",
        itemId: "msg_child_1",
        delta: "working",
      },
    });

    expect(emitEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "item/agentMessage/delta",
        turnId: "turn_child_1",
        parentTurnId: "turn_parent",
        itemId: "msg_child_1",
        providerThreadId: "child_provider_1",
        providerParentThreadId: "provider_parent",
      }),
    );
  });

  it("routes unmapped child assistant notifications through the active provider thread", () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();

    handleServerNotificationForTest(manager, context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "child_provider_unmapped",
        turnId: "turn_child_unmapped",
        itemId: "msg_child_unmapped",
        delta: "working",
      },
    });
    handleServerNotificationForTest(manager, context, {
      method: "item/completed",
      params: {
        threadId: "child_provider_unmapped",
        turnId: "turn_child_unmapped",
        item: {
          type: "agentMessage",
          id: "msg_child_unmapped",
          text: "done",
        },
      },
    });

    expect(emitEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        method: "item/agentMessage/delta",
        turnId: "turn_child_unmapped",
        itemId: "msg_child_unmapped",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(emitEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        method: "item/completed",
        turnId: "turn_child_unmapped",
        itemId: "msg_child_unmapped",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
  });

  it("keeps the active provider as parent for another provider thread after settlement", () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();

    handleServerNotificationForTest(manager, context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "provider_parent",
        turnId: "turn_parent",
        itemId: "msg_parent",
        delta: "parent",
      },
    });
    context.session.status = "ready";
    handleServerNotificationForTest(manager, context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "another_provider_thread",
        turnId: "turn_other",
        itemId: "msg_other",
        delta: "other",
      },
    });

    const activeParentEvent = emitEvent.mock.calls[0]?.[0] as Record<string, unknown>;
    const inactiveSessionEvent = emitEvent.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(activeParentEvent.providerThreadId).toBe("provider_parent");
    expect(activeParentEvent).not.toHaveProperty("providerParentThreadId");
    expect(inactiveSessionEvent.providerThreadId).toBe("another_provider_thread");
    expect(inactiveSessionEvent.providerParentThreadId).toBe("provider_parent");
  });

  it("prefers a mapped provider parent over the active-provider fallback", () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();
    context.collabReceiverParents.set("child_provider_1", "provider_mapped_parent");

    handleServerNotificationForTest(manager, context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: "child_provider_1",
        turnId: "turn_child_1",
        itemId: "msg_child_1",
        delta: "mapped",
      },
    });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        providerThreadId: "child_provider_1",
        providerParentThreadId: "provider_mapped_parent",
      }),
    );
  });

  it("preserves an inferred child approval route through the decision event", async () => {
    const { manager, context, emitEvent, writeMessage } = createCollabNotificationHarness();

    await handleServerRequestForTest(manager, context, {
      id: 42,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "child_provider_unmapped",
        turnId: "turn_child_unmapped",
        itemId: "call_child_unmapped",
        command: "bun install",
      },
    });

    const pendingRequest = Array.from(context.pendingApprovals.values())[0];
    expect(pendingRequest).toEqual(
      expect.objectContaining({
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
    await manager.respondToRequest(asThreadId("thread_1"), pendingRequest.requestId, "accept");

    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 42,
      result: { decision: "accept" },
    });
    expect(emitEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: "request",
        method: "item/commandExecution/requestApproval",
        turnId: "turn_child_unmapped",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(emitEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: "notification",
        method: "item/requestApproval/decision",
        turnId: "turn_child_unmapped",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
  });

  it("responds to permission-profile approvals with the requested native permissions", async () => {
    const { manager, context, emitEvent, writeMessage } = createCollabNotificationHarness();
    const permissions = {
      network: { enabled: true },
      fileSystem: { read: ["/tmp/example"] },
    };

    await handleServerRequestForTest(manager, context, {
      id: 45,
      method: "item/permissions/requestApproval",
      params: {
        threadId: "provider_parent",
        turnId: "turn_permissions",
        itemId: "call_permissions",
        reason: "Needs package metadata",
        permissions,
      },
    });

    const pendingRequest = Array.from(context.pendingApprovals.values())[0];
    expect(pendingRequest).toEqual(
      expect.objectContaining({
        method: "item/permissions/requestApproval",
        requestKind: "permissions",
        requestedPermissions: permissions,
      }),
    );
    await manager.respondToRequest(
      asThreadId("thread_1"),
      pendingRequest.requestId,
      "acceptForSession",
    );

    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 45,
      result: { permissions, scope: "session" },
    });
    expect(context.sessionApprovalOverride).toBeUndefined();
    expect(emitEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "item/requestApproval/decision",
        requestKind: "permissions",
      }),
    );
  });

  it("returns protocol-valid turn scope and omits null permission categories", async () => {
    const { manager, context, writeMessage } = createCollabNotificationHarness();

    await handleServerRequestForTest(manager, context, {
      id: 46,
      method: "item/permissions/requestApproval",
      params: {
        threadId: "provider_parent",
        turnId: "turn_permissions_nullable",
        itemId: "call_permissions_nullable",
        permissions: {
          network: null,
          fileSystem: { read: ["/tmp/example"] },
        },
      },
    });

    const pendingRequest = Array.from(context.pendingApprovals.values())[0];
    await manager.respondToRequest(asThreadId("thread_1"), pendingRequest.requestId, "accept");

    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 46,
      result: {
        permissions: {
          fileSystem: { read: ["/tmp/example"] },
        },
        scope: "turn",
      },
    });
  });

  it("preserves an unmapped child user-input route through the answered event", async () => {
    const { manager, context, emitEvent, writeMessage } = createCollabNotificationHarness();

    await handleServerRequestForTest(manager, context, {
      id: 43,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "child_provider_unmapped",
        turnId: "turn_child_unmapped",
        itemId: "tool_child_unmapped",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope should this change target?",
            options: [{ label: "child", description: "Only the child thread" }],
          },
        ],
      },
    });

    const pendingRequest = Array.from(context.pendingUserInputs.values())[0];
    expect(pendingRequest).toEqual(
      expect.objectContaining({
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
    await manager.respondToUserInput(asThreadId("thread_1"), pendingRequest.requestId, {
      scope: "child",
    });

    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 43,
      result: {
        answers: {
          scope: { answers: ["child"] },
        },
      },
    });
    expect(emitEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: "request",
        method: "item/tool/requestUserInput",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(emitEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: "notification",
        method: "item/tool/requestUserInput/answered",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
  });

  it("preserves the inferred child route when session approvals resolve immediately", async () => {
    const { manager, context, emitEvent, writeMessage } = createCollabNotificationHarness();
    context.sessionApprovalOverride = {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "dangerFullAccess" },
    };

    await handleServerRequestForTest(manager, context, {
      id: 44,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: "child_provider_unmapped",
        turnId: "turn_child_unmapped",
        itemId: "file_child_unmapped",
        path: "apps/server/src/example.ts",
      },
    });

    expect(context.pendingApprovals.size).toBe(0);
    expect(writeMessage).toHaveBeenCalledWith(context, {
      id: 44,
      result: { decision: "acceptForSession" },
    });
    expect(emitEvent).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "notification",
        method: "item/requestApproval/decision",
        turnId: "turn_child_unmapped",
        itemId: "file_child_unmapped",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
  });

  it("forwards child lifecycle notifications without mutating the parent session state", () => {
    const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "call_collab_1",
          receiverThreadIds: ["child_provider_1"],
        },
        threadId: "provider_parent",
        turnId: "turn_parent",
      },
    });
    emitEvent.mockClear();
    updateSession.mockClear();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/started",
      params: {
        threadId: "child_provider_1",
        turn: { id: "turn_child_1" },
      },
    });

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/completed",
      params: {
        threadId: "child_provider_1",
        turn: { id: "turn_child_1", status: "completed" },
      },
    });

    expect(emitEvent).toHaveBeenCalledTimes(2);
    expect(emitEvent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        method: "turn/started",
        turnId: "turn_child_1",
        parentTurnId: "turn_parent",
        providerThreadId: "child_provider_1",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(emitEvent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        method: "turn/completed",
        turnId: "turn_child_1",
        parentTurnId: "turn_parent",
        providerThreadId: "child_provider_1",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(updateSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      method: "thread/started",
      params: { thread: { id: "child_provider_unmapped", name: "Espera 60s" } },
    },
    {
      method: "thread/name/updated",
      params: { threadId: "child_provider_unmapped", threadName: "Espera 60s" },
    },
  ])("forwards child display metadata $method without changing the parent", (notification) => {
    const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();
    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, notification);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: notification.method,
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(updateSession).not.toHaveBeenCalled();
    expect(context.session.activeTurnId).toBe("turn_parent");
  });

  it.each(["turn/started", "thread/started"])(
    "recovers missing child metadata from %s once without changing turn lifecycle",
    async (method) => {
      const { manager, context, emitEvent, updateSession, recoverChildMetadata } =
        createCollabNotificationHarness();
      recoverChildMetadata.mockRestore();
      const thread = {
        id: "child_provider_unmapped",
        source: { subAgent: { thread_spawn: { agent_path: "/root/rarity_path" } } },
      };
      const sendRequest = vi
        .spyOn(
          manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
          "sendRequest",
        )
        .mockResolvedValue({ thread });
      const notification = {
        method,
        params:
          method === "thread/started"
            ? { thread: { id: thread.id } }
            : { threadId: thread.id, turn: { id: "child-turn" } },
      };
      handleServerNotificationForTest(manager, context, notification);
      handleServerNotificationForTest(manager, context, notification);
      await vi.waitFor(() =>
        expect(emitEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "thread/name/updated",
            providerThreadId: thread.id,
            providerParentThreadId: "provider_parent",
            payload: { threadId: thread.id, thread },
          }),
        ),
      );
      expect(sendRequest).toHaveBeenCalledExactlyOnceWith(context, "thread/read", {
        threadId: thread.id,
        includeTurns: false,
      });
      expect(updateSession).not.toHaveBeenCalled();
    },
  );

  it("does not overwrite newer child metadata with a delayed read", async () => {
    const { manager, context, emitEvent, recoverChildMetadata } = createCollabNotificationHarness();
    recoverChildMetadata.mockRestore();
    const pending = Promise.withResolvers<unknown>();
    vi.spyOn(
      manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
      "sendRequest",
    ).mockReturnValue(pending.promise);
    const threadId = "child_provider_unmapped";
    handleServerNotificationForTest(manager, context, {
      method: "turn/started",
      params: { threadId, turn: { id: "child-turn" } },
    });
    handleServerNotificationForTest(manager, context, {
      method: "thread/name/updated",
      params: { threadId, threadName: "New name" },
    });
    pending.resolve({ thread: { id: threadId, name: "Old name" } });
    await pending.promise;
    await Promise.resolve();
    const metadata = emitEvent.mock.calls.filter(
      ([event]) => (event as { method: string }).method === "thread/name/updated",
    );
    expect(metadata).toHaveLength(1);
    expect(metadata[0]?.[0]).toMatchObject({ payload: { threadName: "New name" } });
  });

  it("forwards child lifecycle notifications that arrive before receiver mapping", () => {
    const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();
    context.session.status = "running";
    context.session.activeTurnId = "turn_parent";

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/started",
      params: {
        threadId: "child_provider_unmapped",
        turn: { id: "turn_child_unmapped" },
      },
    });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "turn/started",
        turnId: "turn_child_unmapped",
        providerThreadId: "child_provider_unmapped",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(updateSession).not.toHaveBeenCalled();
    expect(context.session.activeTurnId).toBe("turn_parent");
  });

  it("keeps routing a late child terminal event after the parent turn settles", () => {
    const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();
    context.session.status = "ready";
    delete (context.session as Partial<typeof context.session>).activeTurnId;

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/completed",
      params: {
        threadId: "child_provider_late",
        turn: { id: "turn_child_late", status: "completed" },
      },
    });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "turn/completed",
        turnId: "turn_child_late",
        providerThreadId: "child_provider_late",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(updateSession).not.toHaveBeenCalled();
  });

  it("keeps handling lifecycle notifications from the active provider thread", () => {
    const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/started",
      params: {
        threadId: "provider_parent",
        turn: { id: "turn_parent" },
      },
    });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "turn/started",
        providerThreadId: "provider_parent",
      }),
    );
    expect(updateSession).toHaveBeenCalledWith(
      context,
      expect.objectContaining({ status: "running", activeTurnId: "turn_parent" }),
    );
  });

  it("drops a repeated start and a replayed completion for a parent turn", () => {
    const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();
    const started = {
      method: "turn/started",
      params: { threadId: "provider_parent", turn: { id: "turn_parent" } },
    };
    const completed = {
      method: "turn/completed",
      params: { threadId: "provider_parent", turn: { id: "turn_parent", status: "completed" } },
    };
    const emittedMethods = () =>
      emitEvent.mock.calls.map(([event]) => (event as { method: string }).method);

    handleServerNotificationForTest(manager, context, started);
    handleServerNotificationForTest(manager, context, started);
    handleServerNotificationForTest(manager, context, completed);
    handleServerNotificationForTest(manager, context, completed);
    handleServerNotificationForTest(manager, context, started);

    expect(emittedMethods()).toEqual(["turn/started", "turn/completed"]);
    expect(
      updateSession.mock.calls.filter(
        ([, patch]) => (patch as { status?: string }).status === "running",
      ),
    ).toHaveLength(1);
    expect(updateSession).toHaveBeenLastCalledWith(
      context,
      expect.objectContaining({ status: "ready" }),
    );
  });

  it("settles a parent turn with the completion that follows a fatal error", () => {
    const { manager, context, updateSession } = createCollabNotificationHarness();
    const settlingUpdates = () =>
      updateSession.mock.calls.filter(
        ([, patch]) =>
          "activeTurnId" in (patch as object) &&
          (patch as { activeTurnId?: string }).activeTurnId === undefined,
      );

    handleServerNotificationForTest(manager, context, {
      method: "turn/started",
      params: { threadId: "provider_parent", turn: { id: "turn_parent" } },
    });
    handleServerNotificationForTest(manager, context, {
      method: "error",
      params: {
        threadId: "provider_parent",
        turnId: "turn_parent",
        error: { message: "The model provider returned an unexpected failure." },
        willRetry: false,
      },
    });
    expect(updateSession).toHaveBeenLastCalledWith(
      context,
      expect.objectContaining({ status: "error" }),
    );
    expect(settlingUpdates()).toHaveLength(0);

    handleServerNotificationForTest(manager, context, {
      method: "turn/completed",
      params: { threadId: "provider_parent", turn: { id: "turn_parent", status: "failed" } },
    });

    expect(settlingUpdates()).toHaveLength(1);
  });

  it("forwards child lifecycle notifications when only the provider parent is known", () => {
    const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();
    context.collabReceiverParents.set("child_provider_1", "provider_parent");

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/started",
      params: {
        threadId: "child_provider_1",
        turn: { id: "turn_child_1" },
      },
    });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "turn/started",
        turnId: "turn_child_1",
        providerThreadId: "child_provider_1",
        providerParentThreadId: "provider_parent",
      }),
    );
    expect(updateSession).not.toHaveBeenCalled();
  });

  it("forwards child plan notifications so the active plan card can advance", () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "call_collab_1",
          receiverThreadIds: ["child_provider_1"],
        },
        threadId: "provider_parent",
        turnId: "turn_parent",
      },
    });
    emitEvent.mockClear();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/plan/updated",
      params: {
        threadId: "child_provider_1",
        turnId: "turn_child_1",
        plan: [{ step: "Plan child work", status: "inProgress" }],
      },
    });

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/plan/delta",
      params: {
        threadId: "child_provider_1",
        turnId: "turn_child_1",
        itemId: "plan_item_child_1",
        delta: "still planning",
      },
    });

    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "turn/plan/updated",
        turnId: "turn_child_1",
        parentTurnId: "turn_parent",
      }),
    );
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/plan/delta",
        turnId: "turn_child_1",
        parentTurnId: "turn_parent",
      }),
    );
  });

  it("preserves child approval requests and annotates the parent turn", async () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "call_collab_1",
          receiverThreadIds: ["child_provider_1"],
        },
        threadId: "provider_parent",
        turnId: "turn_parent",
      },
    });
    emitEvent.mockClear();

    await (
      manager as unknown as {
        handleServerRequest: (context: unknown, request: Record<string, unknown>) => Promise<void>;
      }
    ).handleServerRequest(context, {
      id: 42,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "child_provider_1",
        turnId: "turn_child_1",
        itemId: "call_child_1",
        command: "bun install",
      },
    });

    expect(Array.from(context.pendingApprovals.values())[0]).toEqual(
      expect.objectContaining({
        turnId: "turn_child_1",
        itemId: "call_child_1",
      }),
    );
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "item/commandExecution/requestApproval",
        turnId: "turn_child_1",
        parentTurnId: "turn_parent",
        itemId: "call_child_1",
        providerThreadId: "child_provider_1",
        providerParentThreadId: "provider_parent",
      }),
    );
  });
});

describe("handleServerNotification error normalization", () => {
  it.each(["turn/completed", "turn/aborted", "error"] as const)(
    "preserves the next turn when %s arrives after the previous completion fallback",
    (method) => {
      vi.useFakeTimers();
      try {
        const { manager, context, updateSession, emitEvent } = createCollabNotificationHarness();
        updateSession.mockRestore();
        handleServerNotificationForTest(manager, context, {
          method: "codex/event/task_complete",
          params: {
            id: "turn_parent",
            msg: { type: "task_complete", turn_id: "turn_parent" },
          },
        });
        vi.advanceTimersByTime(750);
        expect(context.session).toMatchObject({ status: "ready", activeTurnId: undefined });
        handleServerNotificationForTest(manager, context, {
          method: "turn/started",
          params: { threadId: "provider_parent", turn: { id: "turn_next" } },
        });
        const retireTurn = vi.fn().mockResolvedValue(undefined);
        const liveContext = Object.assign(context, {
          gatewaySessionLease: { retireTurn },
          gatewayCredentialRetired: false,
          gatewayCredentialRenewable: true,
        });
        handleServerNotificationForTest(manager, context, {
          method,
          params: {
            threadId: "provider_parent",
            turnId: "turn_parent",
            turn: { id: "turn_parent", status: "completed" },
            error: { message: "Previous turn failed" },
            willRetry: false,
          },
        });
        expect(context.session).toMatchObject({ status: "running", activeTurnId: "turn_next" });
        expect(retireTurn).not.toHaveBeenCalled();
        expect(liveContext.gatewayCredentialRetired).toBe(false);
        expect(liveContext.gatewayCredentialRenewable).toBe(true);
        expect(emitEvent).toHaveBeenLastCalledWith(
          expect.objectContaining({ method, turnId: "turn_parent" }),
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["turn/completed", "turn/aborted", "error"] as const)(
    "preserves a newer turn after %s cleans an older review chain",
    (method) => {
      vi.useFakeTimers();
      try {
        const { manager, context, updateSession } = createCollabNotificationHarness();
        updateSession.mockRestore();
        context.reviewTurnIds.add("turn_parent");
        handleServerNotificationForTest(manager, context, {
          method: "turn/started",
          params: { threadId: "provider_parent", turn: { id: "turn_review_continuation" } },
        });
        handleServerNotificationForTest(manager, context, {
          method: "codex/event/task_complete",
          params: {
            id: "turn_review_continuation",
            msg: { type: "task_complete", turn_id: "turn_review_continuation" },
          },
        });
        vi.advanceTimersByTime(750);
        expect(context.session).toMatchObject({ status: "ready", activeTurnId: undefined });
        handleServerNotificationForTest(manager, context, {
          method: "turn/started",
          params: { threadId: "provider_parent", turn: { id: "turn_next" } },
        });
        const retireTurn = vi.fn().mockResolvedValue(undefined);
        const liveContext = Object.assign(context, {
          gatewaySessionLease: { retireTurn },
          gatewayCredentialRetired: false,
          gatewayCredentialRenewable: true,
        });
        handleServerNotificationForTest(manager, context, {
          method,
          params: {
            threadId: "provider_parent",
            turnId: "turn_parent",
            turn: { id: "turn_parent", status: "completed" },
            error: { message: "Previous review failed" },
            willRetry: false,
          },
        });
        handleServerNotificationForTest(manager, context, {
          method: "item/completed",
          params: {
            threadId: "provider_parent",
            item: { id: "turn_parent", type: "exitedReviewMode", review: "Old review complete." },
          },
        });
        expect(context.session).toMatchObject({ status: "running", activeTurnId: "turn_next" });
        expect(retireTurn).not.toHaveBeenCalled();
        expect(liveContext.gatewayCredentialRetired).toBe(false);
        expect(liveContext.gatewayCredentialRenewable).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("recovers a missing turn/completed after legacy task_complete", () => {
    vi.useFakeTimers();
    try {
      const manager = new CodexAppServerManager(undefined, {
        taskCompleteFallbackGraceMs: 25,
      });
      const harness = createCollabNotificationHarness();
      const context = harness.context;
      const emitEvent = vi
        .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
        .mockImplementation(() => {});
      const cancelTurn = vi.fn(() => Promise.resolve());
      const retireTurn = vi.fn(() => {
        expect(emitEvent).not.toHaveBeenCalled();
        return Promise.resolve();
      });
      Object.assign(context, {
        gatewaySessionLease: {
          connection: {
            url: "http://127.0.0.1:48123/mcp",
            bearerToken: "gateway-token",
          },
          cancelTurn,
          retireTurn,
          release: vi.fn(),
        },
      });
      const updateSession = vi
        .spyOn(
          manager as unknown as { updateSession: (...args: unknown[]) => void },
          "updateSession",
        )
        .mockImplementation(() => {});

      handleServerNotificationForTest(manager, context, {
        method: "codex/event/task_complete",
        params: {
          id: "turn_parent",
          msg: {
            type: "task_complete",
            turn_id: "turn_parent",
            last_agent_message: "Done.",
          },
        },
      });
      vi.advanceTimersByTime(25);

      expect(retireTurn).toHaveBeenCalledOnce();
      expect(retireTurn).toHaveBeenCalledWith("turn_parent");
      expect(cancelTurn).not.toHaveBeenCalled();
      expect(context.gatewayCredentialRetired).toBe(true);
      expect(updateSession).toHaveBeenCalledWith(context, {
        status: "ready",
        activeTurnId: undefined,
        lastError: undefined,
      });
      expect(emitEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method: "turn/completed",
          turnId: "turn_parent",
          payload: expect.objectContaining({
            recoveredFrom: "codex/event/task_complete",
            [AGENT_GATEWAY_TURN_AUTHORITY_RETIRED]: true,
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the task_complete fallback when native turn/completed arrives", () => {
    vi.useFakeTimers();
    try {
      const manager = new CodexAppServerManager(undefined, {
        taskCompleteFallbackGraceMs: 25,
      });
      const context = createCollabNotificationHarness().context;
      const emitEvent = vi
        .spyOn(manager as unknown as { emitEvent: (...args: unknown[]) => void }, "emitEvent")
        .mockImplementation(() => {});

      handleServerNotificationForTest(manager, context, {
        method: "codex/event/task_complete",
        params: {
          id: "turn_parent",
          msg: { type: "task_complete", turn_id: "turn_parent" },
        },
      });
      handleServerNotificationForTest(manager, context, {
        method: "turn/completed",
        params: {
          threadId: "provider_parent",
          turn: { id: "turn_parent", status: "completed" },
        },
      });
      vi.advanceTimersByTime(25);

      expect(
        emitEvent.mock.calls.filter(
          ([event]) => (event as { method?: string }).method === "turn/completed",
        ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a nested native parent directly after grandchild completion", async () => {
    vi.useFakeTimers();
    try {
      const { manager, context } = createCollabNotificationHarness();
      (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
        String(context.session.threadId),
        context,
      );
      const sendRequest = vi
        .spyOn(
          manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
          "sendRequest",
        )
        .mockResolvedValue({});
      context.collabReceiverParents.set("child", "provider_parent");
      context.collabReceiverParents.set("grandchild", "child");
      for (const [method, threadId, turnId] of [
        ["turn/started", "provider_parent", "turn_parent"],
        ["turn/started", "child", "child-turn"],
        ["turn/started", "grandchild", "grandchild-turn"],
        ["turn/completed", "child", "child-turn"],
        ["turn/completed", "grandchild", "grandchild-turn"],
      ])
        handleServerNotificationForTest(manager, context, {
          method,
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      await vi.advanceTimersByTimeAsync(500);
      expect(sendRequest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a rejected wakeup superseded by a native parent turn", async () => {
    vi.useFakeTimers();
    try {
      const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();
      updateSession.mockRestore();
      (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
        String(context.session.threadId),
        context,
      );
      let rejectWake!: (error: Error) => void;
      const sendRequest = vi
        .spyOn(
          manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
          "sendRequest",
        )
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectWake = reject;
            }),
        )
        .mockResolvedValue({});
      const notify = (method: string, threadId: string, turnId: string) =>
        handleServerNotificationForTest(manager, context, {
          method,
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      notify("turn/completed", "provider_parent", "turn_parent");
      notify("turn/completed", "child", "child-turn");
      await vi.advanceTimersByTimeAsync(500);
      notify("turn/started", "provider_parent", "new-parent-turn");
      notify("turn/completed", "provider_parent", "new-parent-turn");
      rejectWake(new Error("Old continuation rejected"));
      await Promise.resolve();
      notify("turn/completed", "sibling", "sibling-turn");
      await vi.advanceTimersByTimeAsync(500);
      expect(sendRequest).toHaveBeenCalledTimes(2);
      expect(
        emitEvent.mock.calls.some(
          ([event]) => (event as ProviderEvent).method === "subagent/wakeupFailed",
        ),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a child interrupt without an exact turn before cancelling authority", async () => {
    const { manager, context, writeMessage } = createCollabNotificationHarness();
    const cancelTurn = vi.fn(() => Promise.resolve());
    Object.assign(context, {
      gatewaySessionLease: {
        nativeMcpCalls: { startTurn: vi.fn(), start: vi.fn(), finish: vi.fn() },
        cancelTurn,
      },
    });
    const sendRequest = vi
      .spyOn(
        manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
        "sendRequest",
      )
      .mockResolvedValue({});
    await expect(
      manager.interruptTurn(context.session.threadId, undefined, "child"),
    ).rejects.toThrow(/exact.*turn/i);
    expect(cancelTurn).not.toHaveBeenCalled();
    expect(sendRequest).not.toHaveBeenCalled();
    expect(writeMessage).not.toHaveBeenCalled();
  });

  it("interrupts only the explicit child turn while the native parent remains active", async () => {
    const { manager, context } = createCollabNotificationHarness();
    const cancelTurn = vi.fn(() => Promise.resolve());
    const retireTurn = vi.fn(() => Promise.resolve());
    const release = vi.fn();
    Object.assign(context, {
      gatewaySessionLease: {
        nativeMcpCalls: { startTurn: vi.fn(), start: vi.fn(), finish: vi.fn() },
        cancelTurn,
        retireTurn,
        release,
      },
    });
    const sendRequest = vi
      .spyOn(
        manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
        "sendRequest",
      )
      .mockResolvedValue({});
    await manager.interruptTurn(context.session.threadId, TurnId.makeUnsafe("child-turn"), "child");
    expect(cancelTurn).toHaveBeenCalledExactlyOnceWith("child-turn");
    expect(retireTurn).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(sendRequest).toHaveBeenCalledExactlyOnceWith(context, "turn/interrupt", {
      threadId: "child",
      turnId: "child-turn",
    });
    expect(context.session.activeTurnId).toBe("turn_parent");
    expect(context.gatewayCredentialRetired).toBe(false);
  });

  it.each([undefined, "ultrafast"])(
    "coalesces child results while retaining tier %s",
    async (serviceTier) => {
      vi.useFakeTimers();
      try {
        const { manager, context } = createCollabNotificationHarness();
        Object.assign(context, { serviceTier });
        (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
          String(context.session.threadId),
          context,
        );
        const sendRequest = vi
          .spyOn(
            manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
            "sendRequest",
          )
          .mockResolvedValue({});
        const notify = (method: string, threadId: string, turnId: string) =>
          handleServerNotificationForTest(manager, context, {
            method,
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        notify("turn/started", "provider_parent", "turn_parent");
        notify("turn/completed", "provider_parent", "turn_parent");
        notify("turn/completed", "child-one", "child-one-turn");
        notify("turn/completed", "child-two", "child-two-turn");
        await vi.advanceTimersByTimeAsync(500);
        expect(sendRequest).toHaveBeenCalledExactlyOnceWith(context, "turn/start", {
          threadId: "provider_parent",
          input: [],
          turnTrigger: "subagent_completion",
          ...(serviceTier !== undefined ? { serviceTier } : {}),
        });
        notify("turn/started", "provider_parent", "resumed-parent");
        notify("turn/completed", "provider_parent", "resumed-parent");
        notify("turn/completed", "child-one", "child-one-turn");
        await vi.advanceTimersByTimeAsync(500);
        expect(sendRequest).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("wakes the parent for a child result after a recovered task_complete", async () => {
    vi.useFakeTimers();
    try {
      const manager = new CodexAppServerManager(undefined, { taskCompleteFallbackGraceMs: 25 });
      const { context } = createCollabNotificationHarness();
      (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
        String(context.session.threadId),
        context,
      );
      vi.spyOn(
        manager as unknown as { emitEvent: (...args: unknown[]) => void },
        "emitEvent",
      ).mockImplementation(() => {});
      const sendRequest = vi
        .spyOn(
          manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
          "sendRequest",
        )
        .mockResolvedValue({});
      handleServerNotificationForTest(manager, context, {
        method: "turn/started",
        params: { threadId: "provider_parent", turn: { id: "turn_parent" } },
      });
      // The parent's native turn/completed never arrives; task_complete recovers it.
      handleServerNotificationForTest(manager, context, {
        method: "codex/event/task_complete",
        params: { id: "turn_parent", msg: { type: "task_complete", turn_id: "turn_parent" } },
      });
      await vi.advanceTimersByTimeAsync(25);
      handleServerNotificationForTest(manager, context, {
        method: "turn/completed",
        params: { threadId: "child", turn: { id: "child-turn", status: "completed" } },
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(sendRequest).toHaveBeenCalledWith(
        context,
        "turn/start",
        expect.objectContaining({
          threadId: "provider_parent",
          turnTrigger: "subagent_completion",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["new-turn", "user-stop", "session-stop"] as const)(
    "does not auto-resume after %s supersedes the pending child continuation",
    async (action) => {
      vi.useFakeTimers();
      try {
        const { manager, context } = createCollabNotificationHarness();
        (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
          String(context.session.threadId),
          context,
        );
        const sendRequest = vi
          .spyOn(
            manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
            "sendRequest",
          )
          .mockResolvedValue({});
        const notify = (method: string, threadId: string, turnId: string) =>
          handleServerNotificationForTest(manager, context, {
            method,
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        notify("turn/started", "provider_parent", "turn_parent");
        notify("turn/completed", "provider_parent", "turn_parent");
        notify("turn/completed", "child", "child-turn");
        if (action === "new-turn") notify("turn/started", "provider_parent", "user-turn");
        if (action === "session-stop") context.stopping = true;
        if (action === "user-stop") {
          await manager.interruptTurn(context.session.threadId, TurnId.makeUnsafe("turn_parent"));
          notify("turn/completed", "provider_parent", "turn_parent");
        }
        await vi.advanceTimersByTimeAsync(500);
        expect(sendRequest.mock.calls.filter((call) => call[1] === "turn/start")).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["thread/closed", "thread/status/changed"])(
    "settles only the unloaded child's pending turn on %s",
    (method) => {
      const { manager, context, emitEvent, updateSession } = createCollabNotificationHarness();
      const cancelTurn = vi.fn(() => Promise.resolve());
      Object.assign(context, {
        gatewaySessionLease: {
          nativeMcpCalls: { startTurn: vi.fn(), start: vi.fn(), finish: vi.fn() },
          cancelTurn,
        },
      });
      const notify = (method: string, threadId: string, turnId: string) =>
        handleServerNotificationForTest(manager, context, {
          method,
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      notify("turn/started", "child", "old-child-turn");
      notify("turn/started", "child", "child-turn");
      notify("turn/completed", "child", "old-child-turn");
      notify("turn/started", "sibling", "sibling-turn");
      handleServerNotificationForTest(manager, context, {
        method: "thread/status/changed",
        params: { threadId: "child", status: { type: "idle" } },
      });
      expect(
        emitEvent.mock.calls.filter(
          ([event]) => (event as ProviderEvent).method === "turn/aborted",
        ),
      ).toEqual([]);
      emitEvent.mockClear();
      updateSession.mockClear();
      cancelTurn.mockClear();
      for (let attempt = 0; attempt < 2; attempt++) {
        handleServerNotificationForTest(manager, context, {
          method,
          params: { threadId: "child", status: { type: "notLoaded" } },
        });
      }
      expect(emitEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          method: "turn/aborted",
          turnId: "child-turn",
          providerThreadId: "child",
          providerParentThreadId: "provider_parent",
        }),
      );
      expect(cancelTurn).toHaveBeenCalledExactlyOnceWith("child-turn");
      expect(updateSession).not.toHaveBeenCalled();
      notify("turn/completed", "sibling", "sibling-turn");
      expect(emitEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({ method: "turn/completed", providerThreadId: "sibling" }),
      );
    },
  );

  it.each(["session/closed", "session/exited"])(
    "settles pending native descendants immediately when their runtime emits %s",
    async (method) => {
      vi.useFakeTimers();
      try {
        const { manager, context, emitEvent } = createCollabNotificationHarness();
        const sendRequest = vi
          .spyOn(
            manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
            "sendRequest",
          )
          .mockResolvedValue({});
        (manager as unknown as { sessions: Map<string, unknown> }).sessions.set(
          String(context.session.threadId),
          context,
        );
        const notify = (method: string, threadId: string, turnId: string) =>
          handleServerNotificationForTest(manager, context, {
            method,
            params: { threadId, turn: { id: turnId, status: "completed" } },
          });
        context.collabReceiverParents.set("grandchild", "child");
        notify("turn/started", "provider_parent", "parent-turn");
        notify("turn/started", "child", "child-turn");
        notify("turn/started", "grandchild", "grandchild-turn");
        notify("turn/started", "done-child", "done-turn");
        notify("turn/completed", "provider_parent", "parent-turn");
        expect(
          emitEvent.mock.calls.filter(
            ([event]) => (event as ProviderEvent).method === "turn/aborted",
          ),
        ).toEqual([]);
        notify("turn/completed", "done-child", "done-turn");
        emitEvent.mockClear();
        const lifecycle = manager as unknown as {
          emitLifecycleEvent: (context: unknown, method: string, message: string) => void;
        };
        lifecycle.emitLifecycleEvent(context, method, "Runtime closed");
        lifecycle.emitLifecycleEvent(context, method, "Runtime closed");
        expect(
          emitEvent.mock.calls
            .map(([event]) => event as ProviderEvent)
            .filter((event) => event.method === "turn/aborted")
            .map((event) => [event.providerThreadId, event.turnId]),
        ).toEqual([
          ["child", "child-turn"],
          ["grandchild", "grandchild-turn"],
        ]);
        expect(emitEvent.mock.calls[0]?.[0]).toMatchObject({ method: "turn/aborted" });
        expect(emitEvent.mock.calls[2]?.[0]).toMatchObject({ method });
        await vi.advanceTimersByTimeAsync(500);
        expect(sendRequest.mock.calls.filter((call) => call[1] === "turn/start")).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("preserves native child communication and scopes gateway cleanup to each exact turn", async () => {
    const { manager, context, emitEvent } = createCollabNotificationHarness();
    const nativeMcpCalls = { startTurn: vi.fn(), start: vi.fn(), finish: vi.fn() };
    const cancelTurn = vi.fn((_turnId: string) => Promise.resolve());
    const retireTurn = vi.fn(() => Promise.resolve());
    const release = vi.fn();
    Object.assign(context, {
      gatewayMcpServerName: "synara_child1",
      gatewaySessionLease: {
        connection: { url: "http://localhost/mcp", bearerToken: "token" },
        nativeMcpCalls,
        cancelTurn,
        retireTurn,
        release,
      },
    });
    context.collabReceiverTurns.set("child", "turn_parent");
    context.collabReceiverParents.set("child", "provider_parent");
    const notify = (method: string, params: unknown) =>
      handleServerNotificationForTest(manager, context, { method, params });
    notify("turn/started", { threadId: "child", turn: { id: "child-turn" } });
    notify("turn/completed", {
      threadId: "provider_parent",
      turn: { id: "turn_parent", status: "completed" },
    });
    expect(context.gatewayCredentialRetired).toBe(false);
    expect(retireTurn).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(context.collabReceiverTurns.get("child")).toBe("turn_parent");
    notify("item/started", {
      threadId: "child",
      turnId: "child-turn",
      item: {
        id: "child-call",
        type: "mcpToolCall",
        server: "synara_child1",
        tool: "write",
        arguments: { x: 1 },
      },
    });
    expect(nativeMcpCalls.start).toHaveBeenCalledWith({
      callId: "child-call",
      turnId: "child-turn",
      toolName: "write",
      arguments: { x: 1 },
    });
    notify("item/agentMessage/delta", {
      threadId: "child",
      turnId: "child-turn",
      itemId: "reply",
      delta: "child result",
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        textDelta: "child result",
        providerThreadId: "child",
        providerParentThreadId: "provider_parent",
      }),
    );
    notify("turn/completed", {
      threadId: "child",
      turn: { id: "child-turn", status: "completed" },
    });
    notify("turn/started", { threadId: "provider_parent", turn: { id: "parent-wakeup" } });
    expect(nativeMcpCalls.startTurn).toHaveBeenCalledWith("parent-wakeup");
    expect(cancelTurn.mock.calls.map((args) => args[0])).toEqual(["turn_parent", "child-turn"]);
    expect(
      emitEvent.mock.calls.some(
        ([event]) =>
          (event as { payload?: Record<string, unknown> }).payload?.[
            AGENT_GATEWAY_TURN_AUTHORITY_RETIRED
          ],
      ),
    ).toBe(false);
  });

  it("retires gateway authority before publishing every current parent-turn terminal", () => {
    const terminalNotifications = [
      {
        expectedTurnId: "turn-completed",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "provider_parent",
            turn: { id: "turn-completed", status: "completed" },
          },
        },
      },
      {
        expectedTurnId: "turn-aborted",
        notification: {
          method: "turn/aborted",
          params: {
            threadId: "provider_parent",
            turn: { id: "turn-aborted", status: "interrupted" },
          },
        },
      },
      {
        expectedTurnId: "turn-error",
        notification: {
          method: "error",
          params: {
            threadId: "provider_parent",
            turnId: "turn-error",
            error: { message: "terminal provider failure" },
            willRetry: false,
          },
        },
      },
    ];

    for (const { expectedTurnId, notification } of terminalNotifications) {
      const { manager, context, emitEvent } = createCollabNotificationHarness();
      context.session.activeTurnId = expectedTurnId;
      const cancelTurn = vi.fn(() => Promise.resolve());
      const retireTurn = vi.fn(() => {
        expect(emitEvent).not.toHaveBeenCalled();
        return Promise.resolve();
      });
      Object.assign(context, {
        gatewaySessionLease: {
          connection: {
            url: "http://127.0.0.1:48123/mcp",
            bearerToken: "gateway-token",
          },
          cancelTurn,
          retireTurn,
          release: vi.fn(),
        },
      });

      handleServerNotificationForTest(manager, context, notification);

      expect(retireTurn).toHaveBeenCalledOnce();
      expect(retireTurn).toHaveBeenCalledWith(expectedTurnId);
      expect(cancelTurn).not.toHaveBeenCalled();
      expect(context.gatewayCredentialRetired).toBe(true);
      expect(emitEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            [AGENT_GATEWAY_TURN_AUTHORITY_RETIRED]: true,
          }),
        }),
      );
    }
  });

  it("settles native review when review mode exits", () => {
    const { manager, context, updateSession, emitEvent } = createCollabNotificationHarness();
    context.reviewTurnIds.add("turn_parent");
    context.reviewTurnIds.add("turn_child");
    context.session.activeTurnId = "turn_child";

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "item/completed",
      params: {
        item: {
          type: "exitedReviewMode",
          id: "turn_parent",
          review: "The working tree is clean.",
        },
        threadId: "provider_parent",
      },
    });

    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
      lastError: undefined,
    });
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "notification",
        method: "turn/completed",
        turnId: "turn_child",
        threadId: "thread_1",
        payload: {
          turn: {
            id: "turn_child",
            status: "completed",
          },
        },
      }),
    );
  });

  it("clears the running session turn when Codex aborts a turn", () => {
    const { manager, context, updateSession } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/aborted",
      params: {
        threadId: "provider_parent",
        turn: {
          id: "turn_parent",
          status: "interrupted",
        },
      },
    });

    expect(updateSession).toHaveBeenCalledWith(context, {
      status: "ready",
      activeTurnId: undefined,
      lastError: undefined,
    });
  });

  it("normalizes duplicate tool argument errors on turn completion", () => {
    const { manager, context, updateSession } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "turn/completed",
      params: {
        threadId: "provider_parent",
        turn: {
          id: "turn_parent",
          status: "failed",
          error: {
            message:
              "failed to parse function arguments: duplicate field `yield_time_ms` at line 1 column 114",
          },
        },
      },
    });

    expect(updateSession).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        status: "error",
        lastError: "Tool call failed because the same argument was sent twice (yield_time_ms).",
      }),
    );
  });

  it("normalizes duplicate tool argument errors on runtime error notifications", () => {
    const { manager, context, updateSession } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "error",
      params: {
        threadId: "provider_parent",
        error: {
          message:
            "failed to parse function arguments: duplicate field `yield_time_ms` at line 1 column 114",
        },
        willRetry: false,
      },
    });

    expect(updateSession).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        status: "error",
        lastError: "Tool call failed because the same argument was sent twice (yield_time_ms).",
      }),
    );
  });

  it("does not promote non-fatal tool runtime errors to session lastError", () => {
    const { manager, context, updateSession } = createCollabNotificationHarness();

    (
      manager as unknown as {
        handleServerNotification: (context: unknown, notification: Record<string, unknown>) => void;
      }
    ).handleServerNotification(context, {
      method: "error",
      params: {
        threadId: "provider_parent",
        error: {
          message:
            "write_stdin failed: stdin is closed for this session; rerun exec_command with tty=true to keep stdin open",
        },
        willRetry: false,
      },
    });

    expect(updateSession).not.toHaveBeenCalled();
  });
});

describe("CodexAppServerManager process teardown", () => {
  it("preserves the first transport failure and its pending operation through teardown", async () => {
    const teardownProcessTree = vi.fn(async () => ({ escalated: false, signalErrors: [] }));
    const manager = new CodexAppServerManager(undefined, { teardownProcessTree });
    const threadId = asThreadId("thread-transport-root-cause");
    const rejected = vi.fn();
    const writerClose = vi.fn();
    const events: Array<{ kind: string; method: string; message?: string }> = [];
    manager.on("event", (event) => {
      events.push({
        kind: event.kind,
        method: event.method,
        ...(event.message ? { message: event.message } : {}),
      });
    });
    const context = {
      session: {
        provider: "codex",
        status: "connecting",
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-09-08T08:03:37.000Z",
        updatedAt: "2026-09-08T08:03:37.000Z",
      },
      account: { type: "unknown", planType: null, sparkEnabled: true },
      child: {
        pid: 42_426,
        exitCode: null,
        signalCode: null,
        once: vi.fn(),
        removeListener: vi.fn(),
      },
      stdinWriter: { close: writerClose },
      pending: new Map([
        [
          "7",
          {
            method: "thread/resume",
            timeout: setTimeout(() => {}, 60_000),
            resolve: vi.fn(),
            reject: rejected,
          },
        ],
      ]),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 8,
      stopping: false,
      sessionAttemptId: "attempt-transport-root-cause",
    };
    const internals = manager as unknown as {
      sessions: Map<ThreadId, unknown>;
      handleTransportFailure: (context: unknown, cause: unknown) => void;
    };
    internals.sessions.set(threadId, context);

    internals.handleTransportFailure(
      context,
      new CodexAppServerTransportError({
        reason: "frame-too-large",
        observedBytes: 16_842_743,
        maxBytes: 16_777_216,
      }),
    );
    await manager.stopSession(threadId);

    const expectedMessage =
      "Codex app-server JSONL frame exceeded its byte limit (16842743/16777216). Operation: thread/resume.";
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(rejected.mock.calls[0]?.[0]).toMatchObject({ message: expectedMessage });
    expect(writerClose).toHaveBeenCalledWith(expect.objectContaining({ message: expectedMessage }));
    expect(context.session).toMatchObject({ status: "closed", lastError: expectedMessage });
    expect(
      (
        context as typeof context & {
          terminalFailure?: Record<string, unknown>;
        }
      ).terminalFailure,
    ).toMatchObject({
      kind: "frame-too-large",
      operation: "thread/resume",
      observedBytes: 16_842_743,
      limitBytes: 16_777_216,
      source: "transport",
      sessionAttemptId: "attempt-transport-root-cause",
    });
    expect(events.filter((event) => event.kind === "error")).toEqual([
      {
        kind: "error",
        method: "protocol/transportError",
        message: expectedMessage,
      },
    ]);
    expect(events.some((event) => event.message?.includes("Session stopped before"))).toBe(false);
    expect(teardownProcessTree).toHaveBeenCalledTimes(1);
  });

  it("keeps one stop in flight and publishes closed eagerly", async () => {
    let proveExit: (() => void) | undefined;
    const exitProof = new Promise<void>((resolve) => {
      proveExit = resolve;
    });
    const teardownProcessTree = vi.fn(async () => {
      await exitProof;
      return { escalated: false, signalErrors: [] };
    });
    const manager = new CodexAppServerManager(undefined, { teardownProcessTree });
    const threadId = asThreadId("thread-stop-proof");
    const closedEvents: string[] = [];
    manager.on("event", (event) => {
      if (event.method === "session/closed") {
        closedEvents.push(event.method);
      }
    });
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId,
        runtimeMode: "full-access",
        model: "gpt-5.3-codex",
        activeTurnId: "turn-active",
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: { type: "unknown", planType: null, sparkEnabled: true },
      child: {
        pid: 42_424,
        exitCode: null,
        signalCode: null,
        once: vi.fn(),
        removeListener: vi.fn(),
      },
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 1,
      stopping: false,
    };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, context);

    const firstStop = manager.stopSession(threadId);
    const concurrentStop = manager.stopSession(threadId);

    expect(teardownProcessTree).toHaveBeenCalledTimes(1);
    expect(closedEvents).toEqual(["session/closed"]);
    expect(manager.hasSession(threadId)).toBe(false);
    expect(manager.listSessions()).toHaveLength(0);
    expect(
      (
        manager as unknown as {
          sessions: Map<ThreadId, unknown>;
        }
      ).sessions.has(threadId),
    ).toBe(true);

    proveExit?.();
    await Promise.all([firstStop, concurrentStop]);

    expect(closedEvents).toEqual(["session/closed"]);
    expect(manager.hasSession(threadId)).toBe(false);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it("retains the replacement barrier and retries after teardown proof fails", async () => {
    const teardownProcessTree = vi
      .fn()
      .mockRejectedValueOnce(new Error("rootExited=false; surviving process remains"))
      .mockResolvedValueOnce({
        escalated: true,
        signalErrors: [],
      });
    const manager = new CodexAppServerManager(undefined, { teardownProcessTree });
    const threadId = asThreadId("thread-stop-proof-retry");
    const closedEvents: string[] = [];
    manager.on("event", (event) => {
      if (event.method === "session/closed") {
        closedEvents.push(event.method);
      }
    });
    const context = {
      session: {
        provider: "codex",
        status: "ready",
        threadId,
        runtimeMode: "full-access",
        model: "gpt-5.3-codex",
        createdAt: "2026-02-10T00:00:00.000Z",
        updatedAt: "2026-02-10T00:00:00.000Z",
      },
      account: { type: "unknown", planType: null, sparkEnabled: true },
      child: {
        pid: 42_425,
        exitCode: null,
        signalCode: null,
        once: vi.fn(),
        removeListener: vi.fn(),
      },
      pending: new Map(),
      pendingApprovals: new Map(),
      pendingUserInputs: new Map(),
      collabReceiverTurns: new Map(),
      collabReceiverParents: new Map(),
      reviewTurnIds: new Set(),
      nextRequestId: 1,
      stopping: false,
    };
    (
      manager as unknown as {
        sessions: Map<ThreadId, unknown>;
      }
    ).sessions.set(threadId, context);

    await expect(manager.stopSession(threadId)).rejects.toThrow(
      "Failed to prove Codex app-server process-tree exit",
    );
    expect(manager.hasSession(threadId)).toBe(false);
    expect(manager.listSessions()).toHaveLength(0);
    expect(closedEvents).toEqual(["session/closed"]);

    await manager.stopSession(threadId);
    expect(teardownProcessTree).toHaveBeenCalledTimes(2);
    expect(manager.listSessions()).toHaveLength(0);
    expect(closedEvents).toEqual(["session/closed"]);
  });
});

describe.skipIf(!process.env.CODEX_BINARY_PATH)("startSession live Codex resume", () => {
  it("keeps prior thread history when resuming with a changed runtime mode", async () => {
    const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "codex-live-resume-"));
    writeFileSync(path.join(workspaceDir, "README.md"), "hello\n", "utf8");

    const manager = new CodexAppServerManager();

    try {
      const firstSession = await manager.startSession({
        threadId: asThreadId("thread-live"),
        provider: "codex",
        cwd: workspaceDir,
        runtimeMode: "full-access",
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
        providerOptions: {
          codex: {
            ...(process.env.CODEX_BINARY_PATH ? { binaryPath: process.env.CODEX_BINARY_PATH } : {}),
            ...(process.env.CODEX_HOME_PATH ? { homePath: process.env.CODEX_HOME_PATH } : {}),
          },
        },
      });

      const firstTurn = await manager.sendTurn({
        threadId: firstSession.threadId,
        input: `Reply with exactly the word ALPHA ${randomUUID()}`,
      });

      expect(firstTurn.threadId).toBe(firstSession.threadId);

      await vi.waitFor(
        async () => {
          const snapshot = await manager.readThread(firstSession.threadId);
          expect(snapshot.turns.length).toBeGreaterThan(0);
        },
        { timeout: 120_000, interval: 1_000 },
      );

      const firstSnapshot = await manager.readThread(firstSession.threadId);
      const originalThreadId = firstSnapshot.threadId;
      const originalTurnCount = firstSnapshot.turns.length;

      await manager.stopSession(firstSession.threadId);

      const resumedSession = await manager.startSession({
        threadId: firstSession.threadId,
        provider: "codex",
        cwd: workspaceDir,
        runtimeMode: "approval-required",
        resumeCursor: firstSession.resumeCursor,
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
        providerOptions: {
          codex: {
            ...(process.env.CODEX_BINARY_PATH ? { binaryPath: process.env.CODEX_BINARY_PATH } : {}),
            ...(process.env.CODEX_HOME_PATH ? { homePath: process.env.CODEX_HOME_PATH } : {}),
          },
        },
      });

      expect(resumedSession.threadId).toBe(originalThreadId);

      const resumedSnapshotBeforeTurn = await manager.readThread(resumedSession.threadId);
      expect(resumedSnapshotBeforeTurn.threadId).toBe(originalThreadId);
      expect(resumedSnapshotBeforeTurn.turns.length).toBeGreaterThanOrEqual(originalTurnCount);

      await manager.sendTurn({
        threadId: resumedSession.threadId,
        input: `Reply with exactly the word BETA ${randomUUID()}`,
      });

      await vi.waitFor(
        async () => {
          const snapshot = await manager.readThread(resumedSession.threadId);
          expect(snapshot.turns.length).toBeGreaterThan(originalTurnCount);
        },
        { timeout: 120_000, interval: 1_000 },
      );
    } finally {
      await manager.stopAll();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }, 180_000);

  it("rolls back the latest turn out of the model's context", async () => {
    const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "codex-live-rollback-"));
    const manager = new CodexAppServerManager();
    const threadId = asThreadId("thread-live-rollback");
    const settledTurns = async (minimum: number) => {
      await vi.waitFor(
        async () => {
          const snapshot = await manager.readThread(threadId);
          expect(snapshot.turns.length).toBeGreaterThanOrEqual(minimum);
          expect(snapshot.turns.at(-1)?.status).toBe("completed");
        },
        { timeout: 120_000, interval: 1_000 },
      );
      return manager.readThread(threadId);
    };

    try {
      await manager.startSession({
        threadId,
        provider: "codex",
        cwd: workspaceDir,
        runtimeMode: "full-access",
        agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
        providerOptions: {
          codex: {
            ...(process.env.CODEX_BINARY_PATH ? { binaryPath: process.env.CODEX_BINARY_PATH } : {}),
            ...(process.env.CODEX_HOME_PATH ? { homePath: process.env.CODEX_HOME_PATH } : {}),
          },
        },
      });
      await manager.sendTurn({ threadId, input: "Reply with exactly the word ALPHA" });
      await settledTurns(1);
      await manager.sendTurn({ threadId, input: "Reply with exactly the word BETA" });
      const beforeRollback = await settledTurns(2);

      await manager.rollbackThread(threadId, 1);

      const afterRollback = await manager.readThread(threadId);
      expect(afterRollback.turns.map((turn) => turn.id)).toEqual(
        beforeRollback.turns.slice(0, -1).map((turn) => turn.id),
      );

      await manager.sendTurn({
        threadId,
        input: "List every word I asked you to reply with so far, comma separated, nothing else.",
      });
      const recall = (await settledTurns(afterRollback.turns.length + 1)).turns.at(-1);
      const reply = JSON.stringify(recall?.items ?? []);
      expect(reply).toContain("ALPHA");
      expect(reply).not.toContain("BETA");
    } finally {
      await manager.stopAll();
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }, 300_000);
});

describe("collab child routing after the parent turn ends", () => {
  function createLateChildHarness() {
    const harness = createCollabNotificationHarness();
    harness.updateSession.mockImplementation((...args: unknown[]) => {
      const [target, patch] = args as [typeof harness.context, Record<string, unknown>];
      Object.assign(target.session, patch);
    });
    return harness;
  }

  type LateChildHarness = ReturnType<typeof createLateChildHarness>;

  function sendInferredChildDelta(harness: LateChildHarness, childProviderThreadId: string): void {
    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: childProviderThreadId,
        turnId: "turn_child_early",
        itemId: "msg_child_early",
        delta: "early child output",
      },
    });
  }

  function completeParentTurn(harness: LateChildHarness): void {
    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "turn/completed",
      params: {
        threadId: "provider_parent",
        turn: { id: "turn_parent", status: "completed" },
      },
    });
    expect(harness.context.session.status).toBe("ready");
    expect(harness.context.session.activeTurnId).toBeUndefined();
    harness.emitEvent.mockClear();
  }

  function sendLateChildNotifications(
    harness: LateChildHarness,
    childProviderThreadId: string,
  ): void {
    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "turn/started",
      params: {
        threadId: childProviderThreadId,
        turn: { id: "turn_child_late" },
      },
    });
    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "item/agentMessage/delta",
      params: {
        threadId: childProviderThreadId,
        turnId: "turn_child_late",
        itemId: "msg_child_late",
        delta: "late child output",
      },
    });
    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "turn/completed",
      params: {
        threadId: childProviderThreadId,
        turn: { id: "turn_child_late", status: "completed" },
      },
    });
  }

  function expectChildLifecycleAndDelta(
    harness: LateChildHarness,
    childProviderThreadId: string,
  ): void {
    expect(harness.emitEvent).toHaveBeenCalledTimes(3);
    for (const [index, method] of [
      "turn/started",
      "item/agentMessage/delta",
      "turn/completed",
    ].entries()) {
      expect(harness.emitEvent).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          method,
          turnId: "turn_child_late",
          parentTurnId: "turn_parent",
          providerThreadId: childProviderThreadId,
          providerParentThreadId: "provider_parent",
        }),
      );
    }
  }

  it("routes a collab-mapped child as a child after the parent turn completes", () => {
    const harness = createLateChildHarness();
    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "call_collab_late",
          receiverThreadIds: ["child_provider_mapped"],
        },
        threadId: "provider_parent",
        turnId: "turn_parent",
      },
    });
    completeParentTurn(harness);

    sendLateChildNotifications(harness, "child_provider_mapped");

    expectChildLifecycleAndDelta(harness, "child_provider_mapped");
    expect(harness.context.session.status).toBe("ready");
    expect(harness.context.session.activeTurnId).toBeUndefined();
  });

  it("routes a child announced by a v2 subAgentActivity item after the parent turn completes", () => {
    const harness = createLateChildHarness();
    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "item/completed",
      params: {
        item: {
          type: "subAgentActivity",
          id: "call_spawn_v2",
          kind: "started",
          agentThreadId: "child_provider_v2",
          agentPath: "/root/count_calc",
        },
        threadId: "provider_parent",
        turnId: "turn_parent",
      },
    });
    completeParentTurn(harness);

    sendLateChildNotifications(harness, "child_provider_v2");

    expectChildLifecycleAndDelta(harness, "child_provider_v2");
    expect(harness.context.session.status).toBe("ready");
  });

  it("remembers a child first seen through the unmapped fallback after the parent turn completes", () => {
    const harness = createLateChildHarness();
    sendInferredChildDelta(harness, "child_provider_inferred");
    completeParentTurn(harness);

    sendLateChildNotifications(harness, "child_provider_inferred");

    expectChildLifecycleAndDelta(harness, "child_provider_inferred");
    expect(harness.context.session.status).toBe("ready");
    expect(harness.context.session.activeTurnId).toBeUndefined();
  });

  it("routes a child as a child after the parent's next sendTurn", async () => {
    const harness = createLateChildHarness();
    vi.spyOn(
      harness.manager as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> },
      "sendRequest",
    ).mockResolvedValue({ turn: { id: "turn_parent_next" } });
    sendInferredChildDelta(harness, "child_provider_inferred");
    completeParentTurn(harness);

    await harness.manager.sendTurn({
      threadId: asThreadId("thread_1"),
      input: "Next parent turn",
    });
    expect(harness.context.session.activeTurnId).toBe("turn_parent_next");
    harness.emitEvent.mockClear();

    sendLateChildNotifications(harness, "child_provider_inferred");

    expectChildLifecycleAndDelta(harness, "child_provider_inferred");
    expect(harness.context.session.status).toBe("running");
    expect(harness.context.session.activeTurnId).toBe("turn_parent_next");
  });

  it("forgets a child mapping once the child thread closes", () => {
    const harness = createLateChildHarness();
    sendInferredChildDelta(harness, "child_provider_inferred");
    expect(harness.context.collabReceiverParents.get("child_provider_inferred")).toBe(
      "provider_parent",
    );

    handleServerNotificationForTest(harness.manager, harness.context, {
      method: "thread/closed",
      params: { threadId: "child_provider_inferred" },
    });

    expect(harness.context.collabReceiverParents.has("child_provider_inferred")).toBe(false);
    expect(harness.context.collabReceiverTurns.has("child_provider_inferred")).toBe(false);
    expect(harness.context.session.status).toBe("running");
    expect(harness.context.session.activeTurnId).toBe("turn_parent");
  });

  it("bounds remembered child mappings", () => {
    const harness = createLateChildHarness();
    for (let index = 0; index < 250; index += 1) {
      sendInferredChildDelta(harness, `child_provider_${index}`);
    }

    expect(harness.context.collabReceiverParents.size).toBeLessThanOrEqual(200);
    expect(harness.context.collabReceiverTurns.size).toBeLessThanOrEqual(200);
    expect(harness.context.collabReceiverParents.has("child_provider_249")).toBe(true);
    expect(harness.context.collabReceiverParents.has("child_provider_0")).toBe(false);
  });
});
