import { createHash } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";
import type { DesktopHostedRunnerState } from "@synara/contracts";
import { normalizeHostedWorkspaceUrl } from "@synara/shared/hostedWorkspace";
import { spawnProcess } from "@synara/shared/processRuntime";
import { hostedRunnerAccountEnvironment, prepareHostedRunnerTools } from "./hostedRunnerTools";

const MAX_BUNDLE = 32 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;
type Tools = { codex: boolean; claude: boolean; commands: boolean };
type Saved = {
  origin: string;
  hash: string;
  filename?: string;
  checkedVersion?: string;
  enabled: boolean;
  tools: Tools;
  paired: boolean;
};
type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};
const boundedText = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : null;

export function hostedRunnerOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = normalizeHostedWorkspaceUrl(value);
  if (!normalized) return null;
  return new URL(normalized).origin;
}

export function hostedRunnerEnvironment(home: string, source = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "Path",
    "SystemRoot",
    "SystemDrive",
    "ProgramFiles",
    "ProgramW6432",
    "ProgramFiles(x86)",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "LANG",
    "LC_ALL",
    "TMP",
    "TEMP",
    "TMPDIR",
    "USER",
    "USERNAME",
  ]) {
    const sourceKey = Object.keys(source).find((name) => name.toLowerCase() === key.toLowerCase());
    if (sourceKey && source[sourceKey]) env[key] = source[sourceKey];
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: Path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: Path.join(home, "AppData", "Local"),
    ELECTRON_RUN_AS_NODE: "1",
    CODEX_HOME: Path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: Path.join(home, ".claude"),
  };
}

export class HostedWorkspaceRunner {
  private state: DesktopHostedRunnerState = {
    status: "missing",
    paired: false,
    origin: null,
    version: null,
    machineName: null,
    workspace: null,
    error: null,
    pairing: null,
  };
  private saved: Saved | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, Pending>();
  private sequence = 0;
  private operation: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | null = null;
  private ready: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private pairingTools: Tools | null = null;
  private disposed = false;
  private download: AbortController | null = null;
  private saving: Promise<void> = Promise.resolve();
  private starting = false;
  private startGeneration = 0;

  constructor(
    private readonly options: {
      directory: string;
      onState: (state: DesktopHostedRunnerState) => void;
      fetch?: typeof fetch;
      executable?: string;
      appVersion?: string;
    },
  ) {}

  getState(): DesktopHostedRunnerState {
    return { ...this.state };
  }
  isRunning(): boolean {
    return this.child !== null || this.starting || this.download !== null;
  }
  private emit(patch: Partial<DesktopHostedRunnerState>) {
    this.state = { ...this.state, ...patch };
    this.options.onState(this.getState());
  }
  private home(origin = this.saved?.origin): string {
    if (!origin) throw new Error("No hosted workspace is configured");
    return Path.join(
      this.options.directory,
      createHash("sha256").update(origin).digest("hex").slice(0, 24),
    );
  }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.operation.catch(() => undefined).then(work);
    this.operation = operation;
    return operation;
  }
  private save(saved = this.saved): Promise<void> {
    const snapshot = JSON.stringify(saved);
    const saving = this.saving
      .catch(() => undefined)
      .then(async () => {
        await FS.mkdir(this.options.directory, { recursive: true, mode: 0o700 });
        const file = Path.join(this.options.directory, "connection.json");
        await FS.writeFile(`${file}.tmp`, snapshot, { mode: 0o600 });
        await FS.rename(`${file}.tmp`, file);
      });
    this.saving = saving;
    return saving;
  }
  async restore(startIfEnabled = true): Promise<void> {
    const generation = this.startGeneration;
    return this.serialize(async () => {
      try {
        const file = Path.join(this.options.directory, "connection.json");
        if ((await FS.stat(file)).size > 4096) return;
        const value = JSON.parse(await FS.readFile(file, "utf8"));
        if (
          !value ||
          hostedRunnerOrigin(value.origin) !== value.origin ||
          !/^[a-f0-9]{64}$/.test(value.hash) ||
          (value.filename !== undefined && value.filename !== `runner-${value.hash}.mjs`) ||
          (value.checkedVersion !== undefined && typeof value.checkedVersion !== "string")
        )
          return;
        if (
          !value.tools ||
          ["claude", "codex", "commands"].some((key) => typeof value.tools[key] !== "boolean")
        )
          return;
        this.saved = value as Saved;
        this.saved.paired = value.paired === true;
        this.emit({
          status: this.saved.paired ? "stopped" : "missing",
          origin: value.origin,
          paired: this.saved.paired,
        });
        if (startIfEnabled && value.enabled === true) await this.start(true, generation);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        this.emit({
          status: "error",
          error: "The saved computer connection could not start. Reconnect it.",
        });
      }
    });
  }
  async connect(input: {
    url: string;
    name?: string;
    tools: Tools;
  }): Promise<DesktopHostedRunnerState> {
    const generation = this.startGeneration;
    return this.serialize(async () => {
      this.checkStart(generation);
      const origin = hostedRunnerOrigin(input?.url);
      if (
        !origin ||
        !input.tools ||
        ["codex", "claude", "commands"].some(
          (key) => typeof input.tools[key as keyof Tools] !== "boolean",
        )
      )
        throw new Error("Invalid computer connection");
      if (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 100))
        throw new Error("Invalid computer name");
      if ((input.tools.codex || input.tools.claude) && !input.tools.commands)
        throw new Error("Local AI execution requires commands to be enabled");
      if (this.saved && this.saved.origin !== origin) await this.stopChild();
      this.emit({ origin, status: "starting", error: null, pairing: null });
      try {
        if (!this.saved || this.saved.origin !== origin) {
          const bundle = await this.downloadBundle(origin);
          this.checkStart(generation);
          this.saved = { origin, ...bundle, enabled: false, tools: input.tools, paired: false };
          await this.start(false, generation);
          if (this.options.appVersion) this.saved.checkedVersion = this.options.appVersion;
        }
        this.saved.tools = input.tools;
        await this.start(true, generation);
        const status = (await this.request({ type: "status" })) as { paired?: boolean };
        if (status.paired) await this.applyTools(input.tools);
        else {
          this.pairingTools = input.tools;
          this.emit({ status: "pairing" });
          await this.request({
            type: "pair.start",
            server: origin,
            name: input.name?.trim().slice(0, 100),
            tools: { codex: false, claude: false },
          });
        }
        this.saved.enabled = true;
        await this.save();
        return this.getState();
      } catch (error) {
        this.download = null;
        await this.stopChild();
        this.emit({
          status: "error",
          error: error instanceof Error ? error.message : "The computer connection failed",
        });
        throw error;
      }
    });
  }
  private checkStart(generation: number): void {
    if (this.disposed) throw new Error("Synara is shutting down");
    if (generation !== this.startGeneration)
      throw new Error("The workspace runner start was canceled");
  }
  private async downloadBundle(origin: string): Promise<{ hash: string; filename: string }> {
    const home = this.home(origin);
    const controller = new AbortController();
    this.download = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    try {
      await FS.mkdir(home, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      const response = await (this.options.fetch ?? fetch)(`${origin}/runner/agentes-runner.mjs`, {
        redirect: "error",
        signal,
        credentials: "omit",
      });
      if (
        !response.ok ||
        !response.body ||
        (response.url && new URL(response.url).origin !== origin)
      )
        throw new Error("The workspace runner download failed");
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          signal.throwIfAborted();
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > MAX_BUNDLE) {
            await reader.cancel();
            throw new Error("The workspace runner is too large");
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
      signal.throwIfAborted();
      const bundle = Buffer.concat(chunks);
      if (!bundle.length) throw new Error("The workspace runner download was empty");
      const hash = createHash("sha256").update(bundle).digest("hex");
      const filename = `runner-${hash}.mjs`;
      const entry = Path.join(home, filename);
      await FS.writeFile(`${entry}.tmp`, bundle, { mode: 0o600 });
      signal.throwIfAborted();
      await FS.rename(`${entry}.tmp`, entry);
      return { hash, filename };
    } catch (error) {
      if (controller.signal.aborted) throw new Error("The workspace runner download was canceled");
      throw error;
    } finally {
      this.download = null;
    }
  }
  private async verifiedEntry(saved: Saved): Promise<string> {
    const entry = Path.join(this.home(saved.origin), saved.filename ?? "runner.mjs");
    if ((await FS.stat(entry)).size > MAX_BUNDLE)
      throw new Error("The cached workspace runner is too large");
    const content = await FS.readFile(entry);
    if (createHash("sha256").update(content).digest("hex") !== saved.hash)
      throw new Error("The workspace runner changed on disk. Reconnect after reviewing it.");
    return entry;
  }
  private async start(refresh = true, generation = this.startGeneration): Promise<void> {
    this.checkStart(generation);
    if (this.closing) await this.closing;
    this.checkStart(generation);
    if (this.child) return this.ready ?? Promise.resolve();
    const saved = this.saved;
    if (!saved) throw new Error("Connect this computer first");
    await this.verifiedEntry(saved);
    this.checkStart(generation);
    if (refresh && this.options.appVersion && saved.checkedVersion !== this.options.appVersion) {
      let bundle: { hash: string; filename: string } | undefined;
      try {
        bundle = await this.downloadBundle(saved.origin);
      } catch (error) {
        if (
          this.disposed ||
          generation !== this.startGeneration ||
          (error instanceof Error && error.message === "The workspace runner download was canceled")
        )
          throw error;
      }
      if (bundle) {
        const candidate = { ...saved, ...bundle, checkedVersion: this.options.appVersion };
        try {
          const status = await this.launch(candidate, generation);
          this.starting = true;
          await this.save(candidate);
          this.saved = candidate;
          this.readStatus(status);
          return;
        } catch (error) {
          await this.stopChild();
          this.saved = saved;
          this.checkStart(generation);
        } finally {
          this.starting = false;
        }
      }
    }
    this.readStatus(await this.launch(saved, generation));
  }
  private async launch(saved: Saved, generation: number): Promise<unknown> {
    const entry = await this.verifiedEntry(saved);
    const home = this.home(saved.origin);
    await FS.mkdir(Path.join(home, "profile"), { recursive: true, mode: 0o700 });
    const stateHome = Path.join(home, "state");
    await FS.mkdir(stateHome, { recursive: true, mode: 0o700 });
    try {
      await FS.writeFile(
        Path.join(stateHome, "config.json"),
        JSON.stringify({ workspace: Path.join(home, "workspace"), exec: false }),
        { flag: "wx", mode: 0o600 },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const environment = await prepareHostedRunnerTools(
      home,
      hostedRunnerAccountEnvironment(
        hostedRunnerEnvironment(Path.join(home, "profile")),
        process.env,
        OS.userInfo().homedir,
      ),
    );
    this.checkStart(generation);
    this.starting = true;
    this.emit({ status: "starting", error: null });
    const ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.ready = ready;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnProcess(
        this.options.executable ?? process.execPath,
        [entry, "app", "--home", stateHome],
        {
          cwd: home,
          env: environment,
          stdio: "pipe",
          requireExecutable: true,
        },
      );
    } catch (error) {
      this.ready = null;
      this.readyResolve = null;
      this.readyReject = null;
      this.starting = false;
      throw error;
    }
    this.child = child;
    let buffer = "";
    const fail = (error: Error) => {
      if (this.child !== child) return;
      this.readyReject?.(error);
      this.readyReject = null;
      this.emit({ status: "error", error: error.message });
      void this.stopChild().catch(() => undefined);
    };
    const timeout = setTimeout(
      () => fail(new Error("The workspace runner did not complete its handshake")),
      15_000,
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      buffer += chunk;
      if (buffer.length > MAX_LINE && !buffer.includes("\n")) {
        fail(new Error("The workspace runner returned an oversized message"));
        return;
      }
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line.length > MAX_LINE) {
          fail(new Error("The workspace runner returned an oversized message"));
          return;
        }
        try {
          this.receive(JSON.parse(line));
        } catch {
          fail(new Error("The workspace runner returned an invalid control message"));
        }
      }
    });
    child.stderr.resume();
    child.stdin.on("error", (error) => fail(error));
    child.once("error", (error) => fail(error));
    child.once("close", () => {
      clearTimeout(timeout);
      if (this.child !== child) return;
      this.child = null;
      const error = new Error("The workspace runner stopped");
      this.readyReject?.(error);
      this.readyReject = null;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
      if (!this.closing) this.emit({ status: "error", error: error.message });
    });
    try {
      await ready;
      const status = await this.request({ type: "status" });
      if (
        !status ||
        typeof status !== "object" ||
        typeof (status as { paired?: unknown }).paired !== "boolean"
      )
        throw new Error("The workspace runner returned an invalid status");
      this.checkStart(generation);
      return status;
    } catch (error) {
      await this.stopChild();
      throw error;
    } finally {
      clearTimeout(timeout);
      this.starting = false;
    }
  }
  private receive(raw: unknown): void {
    if (!raw || typeof raw !== "object") throw new Error("Invalid control frame");
    const msg = raw as Record<string, any>;
    if (msg.type === "hello") {
      if (msg.control !== 1 || typeof msg.version !== "string") {
        this.readyReject?.(new Error("Unsupported workspace runner protocol"));
        void this.stopChild().catch(() => undefined);
        return;
      }
      this.emit({ version: msg.version.slice(0, 80) });
      this.readyResolve?.();
      this.readyResolve = null;
      this.readyReject = null;
    } else if (msg.type === "reply" && typeof msg.id === "string") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.ok === true) pending.resolve(msg.data);
      else
        pending.reject(
          new Error(
            typeof msg.error?.message === "string"
              ? msg.error.message.slice(0, 300)
              : "Workspace runner rejected the request",
          ),
        );
    } else if (msg.type === "event") {
      if (this.starting) return;
      const event = msg.event;
      if (event?.kind === "status") this.readStatus(event.status);
      if (event?.kind === "pair.code") {
        const url = hostedRunnerOrigin(event.verificationUrl);
        if (
          url !== this.saved?.origin ||
          typeof event.userCode !== "string" ||
          event.userCode.length > 64 ||
          typeof event.expiresAt !== "string" ||
          typeof event.verificationUrl !== "string" ||
          event.verificationUrl.length > 4096
        )
          throw new Error("Invalid pairing information");
        this.emit({
          status: "pairing",
          pairing: {
            code: event.userCode,
            url: event.verificationUrl,
            expiresAt: event.expiresAt.slice(0, 40),
          },
        });
      }
      if (event?.kind === "pair.failed")
        this.emit({
          status: "error",
          pairing: null,
          error: "Pairing was not completed. Try connecting again.",
        });
      if (event?.kind === "pair.done") {
        if (this.saved) {
          this.saved.paired = true;
          void this.save().catch(() => undefined);
        }
        this.emit({ pairing: null, paired: true });
        if (this.pairingTools) {
          const tools = this.pairingTools;
          this.pairingTools = null;
          void this.serialize(() => this.applyTools(tools)).catch(() => {
            void this.stopChild().catch(() => undefined);
            this.emit({
              status: "error",
              error: "The selected computer permissions could not be applied",
            });
          });
        }
      }
    }
  }
  private readStatus(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const status = raw as Record<string, any>;
    if (typeof status.paired !== "boolean") return;
    if (this.saved && this.saved.paired !== status.paired) {
      this.saved.paired = status.paired;
      void this.save().catch(() => undefined);
    }
    this.emit({
      paired: status.paired,
      status:
        status.paused?.paused === true
          ? "paused"
          : status.connection === "online"
            ? "connected"
            : status.paired === true
              ? "starting"
              : this.state.pairing
                ? "pairing"
                : "stopped",
      machineName: boundedText(status.machine?.name, 100),
      workspace: boundedText(status.workspace, 4096),
      ...(["refused", "outdated"].includes(status.connection)
        ? {
            status: "error" as const,
            error: "The workspace refused this computer. Reconnect it or update its runner.",
          }
        : {}),
    });
  }
  private request(message: Record<string, unknown>): Promise<unknown> {
    const child = this.child;
    if (!child?.stdin.writable)
      return Promise.reject(new Error("The workspace runner is not running"));
    const id = String(++this.sequence);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("The workspace runner request timed out"));
      }, 12_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ ...message, id })}\n`, (error) => {
          if (error) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(error);
          }
        });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  private async applyTools(tools: Tools): Promise<void> {
    for (const tool of [
      "browser",
      "desktop",
      "terminal",
      "cursor",
      "opencode",
      "grok",
      "antigravity",
    ])
      await this.request({ type: "tools.set", tool, on: false });
    for (const tool of ["claude", "codex", "commands"] as const)
      await this.request({ type: "tools.set", tool, on: tools[tool] });
    this.readStatus(await this.request({ type: "status" }));
  }
  pause(): Promise<DesktopHostedRunnerState> {
    return this.serialize(async () => {
      await this.request({ type: "pause", until: null });
      this.readStatus(await this.request({ type: "status" }));
      return this.getState();
    });
  }
  resume(): Promise<DesktopHostedRunnerState> {
    const generation = this.startGeneration;
    return this.serialize(async () => {
      if (!this.saved) throw new Error("Connect this computer first");
      await this.start(true, generation);
      this.readStatus(await this.request({ type: "status" }));
      if (!this.state.paired) {
        await this.stopChild();
        this.emit({ status: "missing", paired: false });
        throw new Error("Connect this computer before resuming it");
      }
      await this.request({ type: "resume" });
      this.saved.enabled = true;
      await this.save();
      this.readStatus(await this.request({ type: "status" }));
      return this.getState();
    });
  }
  stop(): Promise<DesktopHostedRunnerState> {
    this.startGeneration++;
    this.download?.abort();
    return this.serialize(async () => {
      if (this.saved) {
        this.saved.enabled = false;
        await this.save();
      }
      this.pairingTools = null;
      await this.stopChild();
      this.emit({ status: this.state.paired ? "stopped" : "missing", pairing: null });
      return this.getState();
    });
  }
  disconnect(): Promise<DesktopHostedRunnerState> {
    this.startGeneration++;
    this.download?.abort();
    return this.serialize(async () => {
      if (this.saved) {
        await this.start();
        await this.request({ type: "pair.cancel" });
        await this.request({ type: "unpair" });
        this.saved.enabled = false;
        this.saved.paired = false;
        await this.save();
      }
      this.pairingTools = null;
      await this.stopChild();
      this.emit({
        status: "missing",
        paired: false,
        pairing: null,
        machineName: null,
        error: null,
      });
      return this.getState();
    });
  }
  private async stopChild(): Promise<void> {
    if (this.closing) return this.closing;
    const child = this.child;
    if (!child) return;
    this.closing = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.child === child) child.kill();
      }, 7000);
      const force = setTimeout(() => {
        if (this.child === child) child.kill("SIGKILL");
      }, 9000);
      const deadline = setTimeout(
        () => reject(new Error("The workspace runner did not stop")),
        12_000,
      );
      child.once("close", () => {
        clearTimeout(timeout);
        clearTimeout(force);
        clearTimeout(deadline);
        resolve();
      });
      void this.request({ type: "shutdown" })
        .catch(() => undefined)
        .finally(() => child.stdin.end());
    }).finally(() => {
      this.closing = null;
    });
    return this.closing;
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.startGeneration++;
    this.download?.abort();
    await this.operation.catch(() => undefined);
    await this.stopChild();
    await this.saving;
  }
}
