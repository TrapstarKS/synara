import { createHash } from "node:crypto";
import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HostedWorkspaceRunner,
  hostedRunnerEnvironment,
  hostedRunnerOrigin,
} from "./hostedWorkspaceRunner";

const source = `
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
const home = process.argv[process.argv.indexOf('--home')+1];
const status={paired:false,connection:'unpaired',paused:{paused:false},workspace:path.join(home,'workspace')};
const out=(m)=>process.stdout.write(JSON.stringify(m)+'\\n');
out({type:'hello',control:1,version:'fixture',protocol:50,home});
const line=readline.createInterface({input:process.stdin});
line.on('line',(text)=>{const m=JSON.parse(text);fs.appendFileSync(path.join(home,'requests.jsonl'),text+'\\n');
if(m.type==='pair.start') {out({type:'reply',id:m.id,ok:true,data:{started:true}});out({type:'event',event:{kind:'pair.code',userCode:'ABC-123',verificationUrl:m.server+'/pair',expiresAt:'2100-01-01T00:00:00Z'}});return;}
if(m.type==='pause')status.paused={paused:true}; if(m.type==='resume')status.paused={paused:false};
out({type:'reply',id:m.id,ok:true,data:m.type==='status'?status:{}});
if(m.type==='shutdown') {line.close();process.stdin.pause();process.exit(0);}});
line.on('close',()=>process.exit(0));
`;

describe("hosted workspace runner", () => {
  let directory: string;
  const managers: HostedWorkspaceRunner[] = [];
  beforeEach(async () => {
    directory = await FS.mkdtemp(Path.join(OS.tmpdir(), "hosted-runner-"));
  });
  afterEach(async () => {
    await Promise.all(managers.splice(0).map((runner) => runner.dispose()));
    await FS.rm(directory, { recursive: true, force: true });
  });
  function manager(bundle = source, appVersion?: string) {
    const download = vi.fn<typeof fetch>(async () => new Response(bundle));
    const onState = vi.fn();
    const runner = new HostedWorkspaceRunner({
      directory,
      fetch: download,
      executable: process.execPath,
      onState,
      ...(appVersion ? { appVersion } : {}),
    });
    managers.push(runner);
    return { runner, download, onState };
  }
  const input = {
    url: "https://workspace.example/",
    tools: { codex: false, claude: false, commands: false },
  };
  const pairedSource = source.replace(
    "paired:false,connection:'unpaired'",
    "paired:fs.existsSync(path.join(home,'paired')),connection:'online'",
  );
  async function seedSaved(bundle = pairedSource, checkedVersion?: string) {
    const origin = "https://workspace.example";
    const home = Path.join(
      directory,
      createHash("sha256").update(origin).digest("hex").slice(0, 24),
    );
    await FS.mkdir(Path.join(home, "state"), { recursive: true });
    await FS.mkdir(Path.join(home, "profile", ".codex"), { recursive: true });
    await FS.writeFile(Path.join(home, "runner.mjs"), bundle);
    await FS.writeFile(Path.join(home, "state", "paired"), "yes");
    await FS.writeFile(Path.join(home, "state", "token"), "paired-token");
    await FS.writeFile(Path.join(home, "state", "grants.json"), '{"browser":true}');
    await FS.writeFile(Path.join(home, "profile", ".codex", "auth.json"), "profile-auth");
    const saved = {
      origin,
      hash: createHash("sha256").update(bundle).digest("hex"),
      enabled: true,
      tools: { codex: true, claude: false, commands: true },
      paired: true,
      ...(checkedVersion ? { checkedVersion } : {}),
    };
    await FS.writeFile(Path.join(directory, "connection.json"), JSON.stringify(saved));
    return { home, saved };
  }
  async function readSaved() {
    return JSON.parse(await FS.readFile(Path.join(directory, "connection.json"), "utf8"));
  }

  it("strips inherited credentials and keeps profiles separate", () => {
    const env = hostedRunnerEnvironment("/isolated", {
      PATH: "/bin",
      SYNARA_AUTH_TOKEN: "secret",
      OPENAI_API_KEY: "secret",
      CODEX_HOME: "/personal",
      HOME: "/personal",
      NODE_OPTIONS: "--require secret",
    });
    expect(env.PATH).toBe("/bin");
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env.CODEX_HOME).toBe(Path.join("/isolated", ".codex"));
    expect(env.SYNARA_AUTH_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(hostedRunnerOrigin("https://user:pass@workspace.example")).toBeNull();
    expect(hostedRunnerOrigin("https://workspace.example/org/id")).toBe(
      "https://workspace.example",
    );
  });

  it("keeps Windows installation locations while isolating account profiles", () => {
    const env = hostedRunnerEnvironment("/isolated", {
      PROGRAMFILES: "D:\\Program Files",
      ProgramW6432: "D:\\Program Files",
      "PROGRAMFILES(X86)": "D:\\Program Files (x86)",
      SYSTEMDRIVE: "D:",
      LOCALAPPDATA: "D:\\Users\\person\\AppData\\Local",
      USERPROFILE: "D:\\Users\\person",
      ANTHROPIC_API_KEY: "secret",
    });
    expect(env.ProgramFiles).toBe("D:\\Program Files");
    expect(env.ProgramW6432).toBe("D:\\Program Files");
    expect(env["ProgramFiles(x86)"]).toBe("D:\\Program Files (x86)");
    expect(env.SystemDrive).toBe("D:");
    expect(env.LOCALAPPDATA).toBe(Path.join("/isolated", "AppData", "Local"));
    expect(env.USERPROFILE).toBe("/isolated");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("downloads once, exchanges the control handshake and stops only its owned child", async () => {
    const { runner, download, onState } = manager();
    await runner.connect(input);
    await vi.waitFor(() => expect(runner.getState().pairing?.code).toBe("ABC-123"));
    expect(onState).toHaveBeenCalled();
    expect(download).toHaveBeenCalledWith(
      "https://workspace.example/runner/agentes-runner.mjs",
      expect.objectContaining({ redirect: "error", credentials: "omit" }),
    );
    expect(runner.getState().version).toBe("fixture");
    await runner.stop();
    expect(runner.getState().status).toBe("missing");
    expect(runner.getState().paired).toBe(false);
    await runner.connect(input);
    expect(download).toHaveBeenCalledTimes(1);
    await runner.disconnect();
    expect(runner.getState().status).toBe("missing");
    expect(runner.getState().paired).toBe(false);
    await runner.connect(input);
    await vi.waitFor(() => expect(runner.getState().pairing?.code).toBe("ABC-123"));
    const folder = (await FS.readdir(directory)).find((x) => x !== "connection.json");
    const requests = await FS.readFile(
      Path.join(directory, folder!, "state", "requests.jsonl"),
      "utf8",
    );
    expect(requests.match(/"type":"pair.start"/g)).toHaveLength(3);
    expect(requests).toContain('"tools":{"codex":false,"claude":false}');
    expect(requests).toContain('"type":"unpair"');
  });

  it("retires the child without disabling its saved connection and restores only when requested", async () => {
    const { saved } = await seedSaved();
    const { runner } = manager();
    expect(runner.isRunning()).toBe(false);
    await runner.restore();
    expect(runner.isRunning()).toBe(true);
    await runner.dispose();
    expect(runner.isRunning()).toBe(false);
    expect(await readSaved()).toEqual(saved);

    const idle = manager();
    await idle.runner.restore(false);
    expect(idle.runner.isRunning()).toBe(false);
    expect(idle.runner.getState()).toMatchObject({ status: "stopped", paired: true });
    await idle.runner.resume();
    expect(idle.runner.isRunning()).toBe(true);
    await idle.runner.dispose();

    const restored = manager();
    await restored.runner.restore();
    expect(restored.runner.isRunning()).toBe(true);
  });

  it("keeps a manually stopped connection disabled when restoring after retirement", async () => {
    await seedSaved();
    const { runner } = manager();
    await runner.restore();
    await runner.dispose();
    await runner.stop();
    await runner.dispose();
    expect(await readSaved()).toMatchObject({ enabled: false, paired: true });
    const restored = manager();
    await restored.runner.restore();
    expect(restored.runner.isRunning()).toBe(false);
  });

  it("does not start an altered cached runner", async () => {
    const { runner, download } = manager();
    await runner.connect(input);
    await runner.stop();
    const folder = createHash("sha256")
      .update("https://workspace.example")
      .digest("hex")
      .slice(0, 24);
    const saved = await readSaved();
    await FS.appendFile(Path.join(directory, folder, saved.filename), "\n//changed");
    await expect(runner.connect(input)).rejects.toThrow("changed on disk");
    expect(download).toHaveBeenCalledTimes(1);
    expect(runner.getState().status).toBe("error");
  });

  it("rejects incompatible control protocols before pairing", async () => {
    const { runner } = manager(source.replace("control:1", "control:2"));
    await expect(runner.connect(input)).rejects.toThrow("Unsupported workspace runner protocol");
  });

  it("launches providers with the native home instead of uncreated profile folders", async () => {
    const recordEnv =
      "fs.writeFileSync(path.join(home,'env.json'),JSON.stringify(process.env));\nconst out=";
    const { runner } = manager(source.replace("const out=", recordEnv));
    await runner.connect(input);
    const folder = (await FS.readdir(directory)).find((x) => x !== "connection.json");
    const env = JSON.parse(
      await FS.readFile(Path.join(directory, folder!, "state", "env.json"), "utf8"),
    ) as Record<string, string>;
    expect(env.HOME).toBe(OS.userInfo().homedir);
    const profile = Path.join(directory, folder!, "profile");
    expect(Object.entries(env).filter(([, value]) => value.startsWith(profile))).toEqual([]);
  });

  it("refreshes legacy cached runners after an app update without changing pairing or permissions", async () => {
    const { home, saved } = await seedSaved();
    const updated = pairedSource.replace("version:'fixture'", "version:'updated'");
    const { runner, download } = manager(updated, "2.0.0");
    await runner.restore();
    expect(runner.getState()).toMatchObject({
      paired: true,
      status: "connected",
      version: "updated",
    });
    expect(download).toHaveBeenCalledTimes(1);
    const persisted = await readSaved();
    expect(persisted).toMatchObject({
      ...saved,
      hash: createHash("sha256").update(updated).digest("hex"),
      checkedVersion: "2.0.0",
    });
    expect(persisted.filename).toBe(`runner-${persisted.hash}.mjs`);
    expect(await FS.readFile(Path.join(home, "runner.mjs"), "utf8")).toBe(pairedSource);
    expect(await FS.readFile(Path.join(home, "state", "token"), "utf8")).toBe("paired-token");
    expect(await FS.readFile(Path.join(home, "state", "grants.json"), "utf8")).toBe(
      '{"browser":true}',
    );
    expect(await FS.readFile(Path.join(home, "profile", ".codex", "auth.json"), "utf8")).toBe(
      "profile-auth",
    );
    const requests = await FS.readFile(Path.join(home, "state", "requests.jsonl"), "utf8");
    expect(requests).not.toMatch(/"type":"(?:pair.start|unpair|tools.set)"/);
    await runner.dispose();
    const next = manager(updated, "2.0.0");
    await next.runner.restore();
    expect(next.runner.getState().version).toBe("updated");
    expect(next.download).not.toHaveBeenCalled();
  });

  it("checks unchanged bundles once per app version, including later versions", async () => {
    const { saved } = await seedSaved();
    const first = manager(pairedSource, "2.0.0");
    await first.runner.restore();
    expect(await readSaved()).toMatchObject({ hash: saved.hash, checkedVersion: "2.0.0" });
    await first.runner.stop();
    await first.runner.resume();
    expect(first.download).toHaveBeenCalledTimes(1);
    await first.runner.dispose();
    const next = manager(pairedSource, "3.0.0");
    await next.runner.restore();
    expect(next.download).toHaveBeenCalledTimes(1);
    expect(await readSaved()).toMatchObject({ hash: saved.hash, checkedVersion: "3.0.0" });
  });

  it("keeps the previous connection checkpoint until the new runner reports its status", async () => {
    const { home, saved } = await seedSaved();
    const updated = pairedSource.replace(
      "if(m.type==='pair.start')",
      "if(m.type==='status'){fs.writeFileSync(path.join(home,'status-requested'),'yes');const timer=setInterval(()=>{if(fs.existsSync(path.join(home,'release-status'))){clearInterval(timer);out({type:'reply',id:m.id,ok:true,data:status});}},5);return;}\nif(m.type==='pair.start')",
    );
    const { runner } = manager(updated, "2.0.0");
    const restoring = runner.restore();
    await vi.waitFor(async () =>
      expect(await FS.readFile(Path.join(home, "state", "status-requested"), "utf8")).toBe("yes"),
    );
    expect(await readSaved()).toEqual(saved);
    expect(await FS.readFile(Path.join(home, "runner.mjs"), "utf8")).toBe(pairedSource);
    await FS.writeFile(Path.join(home, "state", "release-status"), "yes");
    await restoring;
    expect(await readSaved()).toMatchObject({ checkedVersion: "2.0.0" });
  });

  it("rejects a tampered legacy cache before downloading a replacement", async () => {
    const { home, saved } = await seedSaved();
    await FS.appendFile(Path.join(home, "runner.mjs"), "\n// tampered");
    const { runner, download } = manager(pairedSource, "2.0.0");
    await runner.restore();
    expect(runner.getState().status).toBe("error");
    expect(download).not.toHaveBeenCalled();
    expect(await readSaved()).toEqual(saved);
    expect(await FS.stat(Path.join(home, "state", "requests.jsonl")).catch(() => null)).toBeNull();
  });

  it.each(["network", "oversized", "redirect"])(
    "keeps the trusted runner and retries after a %s download failure",
    async (failure) => {
      const { saved } = await seedSaved();
      const { runner, download } = manager(pairedSource, "2.0.0");
      if (failure === "network") download.mockRejectedValueOnce(new Error("offline"));
      if (failure === "oversized")
        download.mockResolvedValueOnce(new Response(new Uint8Array(32 * 1024 * 1024 + 1)));
      if (failure === "redirect") {
        const response = new Response(pairedSource);
        Object.defineProperty(response, "url", { value: "https://other.example/runner.mjs" });
        download.mockResolvedValueOnce(response);
      }
      await runner.restore();
      expect(runner.getState()).toMatchObject({
        paired: true,
        status: "connected",
        version: "fixture",
      });
      expect(await readSaved()).toEqual(saved);
      await runner.stop();
      await runner.resume();
      expect(download).toHaveBeenCalledTimes(2);
      expect(await readSaved()).toMatchObject({ checkedVersion: "2.0.0" });
    },
  );

  it.each(["protocol", "status"])(
    "rolls back an update with an invalid %s without persisting its hash",
    async (failure) => {
      const { home, saved } = await seedSaved();
      const updated =
        failure === "protocol"
          ? pairedSource.replace("control:1", "control:2")
          : pairedSource.replace("m.type==='status'?status:{}", "m.type==='status'?{}:{}");
      const { runner, download } = manager(updated, "2.0.0");
      await runner.restore();
      expect(runner.getState()).toMatchObject({
        paired: true,
        status: "connected",
        version: "fixture",
      });
      expect(await readSaved()).toEqual(saved);
      expect(await FS.readFile(Path.join(home, "state", "token"), "utf8")).toBe("paired-token");
      await runner.stop();
      download.mockResolvedValueOnce(new Response(pairedSource));
      await runner.resume();
      expect(download).toHaveBeenCalledTimes(2);
      expect(await readSaved()).toMatchObject({ checkedVersion: "2.0.0" });
    },
  );

  it("keeps the old checkpoint and runner when committing the downloaded runner fails", async () => {
    const { saved } = await seedSaved();
    await FS.mkdir(Path.join(directory, "connection.json.tmp"));
    const updated = pairedSource.replace("version:'fixture'", "version:'updated'");
    const { runner, download } = manager(updated, "2.0.0");
    await runner.restore();
    expect(runner.getState()).toMatchObject({
      paired: true,
      status: "connected",
      version: "fixture",
    });
    expect(await readSaved()).toEqual(saved);
    await FS.rmdir(Path.join(directory, "connection.json.tmp"));
    await runner.stop();
    await runner.resume();
    expect(download).toHaveBeenCalledTimes(2);
    expect(runner.getState().version).toBe("updated");
    expect(await readSaved()).toMatchObject({ checkedVersion: "2.0.0" });
  });

  it("cancels a refresh when stopped without starting a child or marking the version checked", async () => {
    const { home, saved } = await seedSaved();
    const { runner, download } = manager(pairedSource, "2.0.0");
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => {
      started = resolve;
    });
    download.mockImplementationOnce(async (_url, options) => {
      started();
      return new Promise<Response>((_resolve, reject) =>
        options!.signal!.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        }),
      );
    });
    const restoring = runner.restore();
    await downloading;
    await runner.stop();
    await restoring;
    expect(runner.getState()).toMatchObject({ paired: true, status: "stopped" });
    expect(await readSaved()).toEqual({ ...saved, enabled: false });
    expect(await FS.stat(Path.join(home, "state", "requests.jsonl")).catch(() => null)).toBeNull();
  });

  it("does not restart the old runner when shutdown cancels a refresh", async () => {
    const { home, saved } = await seedSaved();
    const { runner, download } = manager(pairedSource, "2.0.0");
    let started!: () => void;
    const downloading = new Promise<void>((resolve) => {
      started = resolve;
    });
    download.mockImplementationOnce(async (_url, options) => {
      started();
      return new Promise<Response>((_resolve, reject) =>
        options!.signal!.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        }),
      );
    });
    const restoring = runner.restore();
    await downloading;
    await runner.dispose();
    await restoring;
    expect(await readSaved()).toEqual(saved);
    expect(await FS.stat(Path.join(home, "state", "requests.jsonl")).catch(() => null)).toBeNull();
  });

  it("serializes restore with an immediate stop before any download or child startup", async () => {
    const { home, saved } = await seedSaved();
    const { runner, download } = manager(pairedSource, "2.0.0");
    await Promise.all([runner.restore(), runner.stop()]);
    expect(runner.getState()).toMatchObject({ paired: true, status: "stopped" });
    expect(download).not.toHaveBeenCalled();
    expect(await readSaved()).toEqual({ ...saved, enabled: false });
    expect(await FS.stat(Path.join(home, "state", "requests.jsonl")).catch(() => null)).toBeNull();
  });

  it("pairs with every tool off before applying the explicit local selection", async () => {
    const paired = source
      .replace(
        "paired:false,connection:'unpaired'",
        "paired:fs.existsSync(path.join(home,'paired')),connection:fs.existsSync(path.join(home,'paired'))?'online':'unpaired'",
      )
      .replace(
        "return;}\nif(m.type==='pause')",
        "setTimeout(()=>{fs.writeFileSync(path.join(home,'paired'),'yes');status.paired=true;status.connection='online';out({type:'event',event:{kind:'pair.done'}});},5);return;}\nif(m.type==='pause')",
      );
    const { runner } = manager(paired);
    await runner.connect({ ...input, tools: { codex: true, claude: false, commands: true } });
    await vi.waitFor(() => expect(runner.getState().status).toBe("connected"));
    await runner.pause();
    expect(runner.getState().status).toBe("paused");
    await runner.stop();
    expect(runner.getState().status).toBe("stopped");
    expect(runner.getState().paired).toBe(true);
    const restored = new HostedWorkspaceRunner({
      directory,
      onState: vi.fn(),
      executable: process.execPath,
    });
    managers.push(restored);
    await restored.restore();
    expect(restored.getState()).toMatchObject({ status: "stopped", paired: true });
    await runner.resume();
    const folder = (await FS.readdir(directory)).find((x) => x !== "connection.json");
    const requests = (
      await FS.readFile(Path.join(directory, folder!, "state", "requests.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const pair = requests.find((request) => request.type === "pair.start");
    expect(pair.tools).toEqual({ codex: false, claude: false });
    const grants = requests.filter((request) => request.type === "tools.set");
    expect(grants.find((grant) => grant.tool === "codex")?.on).toBe(true);
    expect(grants.find((grant) => grant.tool === "commands")?.on).toBe(true);
    for (const tool of [
      "browser",
      "desktop",
      "terminal",
      "cursor",
      "opencode",
      "grok",
      "antigravity",
      "claude",
    ]) {
      expect(grants.find((grant) => grant.tool === tool)?.on).toBe(false);
    }
    expect(requests.some((request) => request.type === "resume")).toBe(true);
  });

  it("requires pairing again when a connection attempt was stopped", async () => {
    const { runner } = manager();
    await runner.connect(input);
    await runner.stop();
    await expect(runner.resume()).rejects.toThrow("Connect this computer before resuming");
    expect(runner.getState().status).toBe("missing");
    expect(runner.getState().paired).toBe(false);
  });

  it("serializes status writes and persists the final disabled state before shutdown", async () => {
    const burst = source.replace(
      "return;}\nif(m.type==='pause')",
      "setTimeout(()=>{status.paired=true;status.connection='online';for(let i=0;i<30;i++)out({type:'event',event:{kind:'status',status:{...status,paired:i%2===0}}});out({type:'event',event:{kind:'status',status}});},1);return;}\nif(m.type==='pause')",
    );
    const { runner } = manager(burst);
    await runner.connect(input);
    await vi.waitFor(() => expect(runner.getState().paired).toBe(true));
    await runner.stop();
    await runner.dispose();
    const persisted = JSON.parse(
      await FS.readFile(Path.join(directory, "connection.json"), "utf8"),
    );
    expect(persisted).toMatchObject({ enabled: false, paired: true });
    expect((await FS.readdir(directory)).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects invalid access settings before any download", async () => {
    const { runner, download } = manager();
    await expect(
      runner.connect({ ...input, tools: { ...input.tools, codex: true } }),
    ).rejects.toThrow("requires commands");
    await expect(runner.connect({ ...input, url: "file:///tmp/runner" })).rejects.toThrow(
      "Invalid computer connection",
    );
    expect(download).not.toHaveBeenCalled();
  });
});
