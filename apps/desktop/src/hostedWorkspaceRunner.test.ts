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
  function manager(bundle = source) {
    const download = vi.fn(async () => new Response(bundle));
    const onState = vi.fn();
    const runner = new HostedWorkspaceRunner({
      directory,
      fetch: download,
      executable: process.execPath,
      onState,
    });
    managers.push(runner);
    return { runner, download, onState };
  }
  const input = {
    url: "https://workspace.example/",
    tools: { codex: false, claude: false, commands: false },
  };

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

  it("does not start an altered cached runner", async () => {
    const { runner, download } = manager();
    await runner.connect(input);
    await runner.stop();
    const folder = createHash("sha256")
      .update("https://workspace.example")
      .digest("hex")
      .slice(0, 24);
    await FS.appendFile(Path.join(directory, folder, "runner.mjs"), "\n//changed");
    await expect(runner.connect(input)).rejects.toThrow("changed on disk");
    expect(download).toHaveBeenCalledTimes(1);
    expect(runner.getState().status).toBe("error");
  });

  it("rejects incompatible control protocols before pairing", async () => {
    const { runner } = manager(source.replace("control:1", "control:2"));
    await expect(runner.connect(input)).rejects.toThrow("Unsupported workspace runner protocol");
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
