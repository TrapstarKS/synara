import * as Crypto from "node:crypto";
import * as Http from "node:http";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import type { RemoteComputerDirectory } from "@synara/contracts";
import { BrowserWindow, dialog, session, shell } from "electron";
import { DESKTOP_IPC_CHANNELS } from "./ipcChannels";

const PARTITION = "persist:synara-remote-computers";
let remoteWindow: BrowserWindow | null = null;
const pendingConnections = new Map<string, Promise<RemoteConnection>>();
const notificationContexts = new WeakMap<
  Electron.WebContents,
  {
    base: string;
    hostIds: ReadonlySet<string>;
    local: boolean;
    generation: number;
  }
>();

export function isRemoteNotificationSender(event: Electron.IpcMainInvokeEvent): boolean {
  const context = notificationContexts.get(event.sender);
  if (!context || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame)
    return false;
  try {
    return new URL(event.senderFrame.url).origin === context.base;
  } catch {
    return false;
  }
}

export async function remoteNotificationTarget(
  event: Electron.IpcMainInvokeEvent,
  threadId?: string,
) {
  if (!isRemoteNotificationSender(event)) return null;
  const context = notificationContexts.get(event.sender)!;
  const generation = context.generation;
  const cookies = await event.sender.session.cookies
    .get({ url: context.base, name: "synara-host" })
    .catch(() => null);
  if (!cookies) return null;
  if (
    !isRemoteNotificationSender(event) ||
    notificationContexts.get(event.sender) !== context ||
    context.generation !== generation
  )
    return null;
  const hostId =
    cookies.find((cookie) => cookie.name === "synara-host")?.value ??
    (context.local ? "local" : undefined);
  if (!hostId || !context.hostIds.has(hostId)) return null;
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window.isDestroyed()) return null;
  return {
    window,
    scope: `${context.base}|${hostId}`,
    activate: () => {
      if (window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      if (!threadId) return;
      void (async () => {
        const current = await event.sender.session.cookies
          .get({ url: context.base, name: "synara-host" })
          .catch(() => null);
        const currentHost =
          current?.find((cookie) => cookie.name === "synara-host")?.value ??
          (context.local ? "local" : undefined);
        if (window.isDestroyed()) return;
        if (
          notificationContexts.get(event.sender) === context &&
          context.generation === generation &&
          current !== null &&
          isRemoteNotificationSender(event) &&
          currentHost === hostId
        ) {
          event.sender.send(DESKTOP_IPC_CHANNELS.remoteNotificationOpen, threadId);
        } else {
          await window.loadURL(
            `${context.base}/mobile/host/${encodeURIComponent(hostId)}?to=${encodeURIComponent(`/${encodeURIComponent(threadId)}`)}`,
          );
        }
      })().catch(() => undefined);
    },
  };
}

interface RemoteOptions {
  readonly log: (message: string) => void;
  readonly directory?: string;
  readonly port?: number;
  readonly computerId?: string;
}
interface RemoteConnection {
  readonly base: string;
  readonly directory: RemoteComputerDirectory;
}

function companionDirectory(): string {
  return Path.resolve(process.env.SYNARA_MOBILE_HOME || Path.join(OS.homedir(), ".synara-mobile"));
}
function adminAddress(directory: string): string {
  if (process.platform !== "win32") return Path.join(directory, "admin.sock");
  const identity = Crypto.createHash("sha256")
    .update(Path.win32.resolve(directory).toLowerCase())
    .digest("hex")
    .slice(0, 32);
  return `\\\\.\\pipe\\synara-mobile-${identity}`;
}

/** Only the local owner can ask the companion to prove ownership to its configured hub. */
function requestPairingLink(directory: string, hub: boolean): Promise<string> {
  const adminToken =
    process.platform === "win32"
      ? (
          JSON.parse(FS.readFileSync(Path.join(directory, "state.json"), "utf8")) as {
            adminToken?: string;
          }
        ).adminToken
      : undefined;
  return new Promise((resolve, reject) => {
    const request = Http.request(
      {
        socketPath: adminAddress(directory),
        path: hub ? "/desktop-pair" : "/pair",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
      },
      (response) => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          raw += chunk;
          if (Buffer.byteLength(raw) > 16_384)
            response.destroy(new Error("Invalid pairing response"));
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            const data = JSON.parse(raw) as { url?: unknown; error?: unknown };
            if (response.statusCode !== 200 || typeof data.url !== "string")
              throw new Error(
                "The remote service could not authorize this desktop. Update it and try again.",
              );
            resolve(data.url);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
    request.setTimeout(15_000, () => request.destroy(new Error("Pairing timed out")));
    request.end("{}");
  });
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error(`Remote service unavailable (${response.status})`);
  let text = "";
  let bytes = 0;
  const decoder = new TextDecoder();
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > 65_536) throw new Error("Remote response exceeds limit");
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return JSON.parse(text) as Record<string, unknown>;
}

async function connectRemote(options: RemoteOptions): Promise<RemoteConnection> {
  const localBase = `http://127.0.0.1:${options.port ?? Number(process.env.SYNARA_MOBILE_PORT ?? 58091)}`;
  const local = await readJson(
    await fetch(`${localBase}/mobile/api/status`, {
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    }),
  );
  let base = localBase;
  if (typeof local.hubOrigin === "string") {
    const hub = new URL(local.hubOrigin);
    if (
      hub.protocol === "https:" &&
      !hub.username &&
      !hub.password &&
      hub.pathname === "/" &&
      !hub.search &&
      !hub.hash
    )
      base = hub.origin;
  }
  const client = session.fromPartition(PARTITION);
  const status = () =>
    client
      .fetch(`${base}/mobile/api/status`, {
        credentials: "include",
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      })
      .then(readJson);
  let current = await status();
  if (current.paired !== true) {
    const link = new URL(
      await requestPairingLink(options.directory ?? companionDirectory(), base !== localBase),
    );
    const code = new URLSearchParams(link.hash.slice(1)).get("pair");
    if (!code || !/^[A-Za-z0-9_-]{43}$/.test(code) || (base !== localBase && link.origin !== base))
      throw new Error("Invalid desktop pairing response");
    await readJson(
      await client.fetch(`${base}/mobile/api/pair`, {
        method: "POST",
        credentials: "include",
        signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ code, name: "Synara desktop" }),
      }),
    );
    current = await status();
    if (current.paired !== true) throw new Error("The remote session was not saved");
  }
  if (!Array.isArray(current.hosts) || current.hosts.length > 33)
    throw new Error("Invalid computer directory");
  const hosts = current.hosts.map((value: unknown) => {
    if (!value || typeof value !== "object") throw new Error("Invalid computer directory");
    const host = value as Record<string, unknown>;
    if (
      typeof host.id !== "string" ||
      !/^[\w-]{1,64}$/.test(host.id) ||
      typeof host.name !== "string" ||
      host.name.length > 80 ||
      typeof host.online !== "boolean"
    )
      throw new Error("Invalid computer directory");
    const computer: { id: string; name: string; online: boolean; os?: string; origin?: string } = {
      id: host.id,
      name: host.name,
      online: host.online,
    };
    if (typeof host.os === "string") computer.os = host.os;
    if (typeof host.origin === "string") computer.origin = host.origin;
    return computer;
  });
  const localId =
    base === localBase
      ? "local"
      : (hosts.find((host) => host.origin === local.computerOrigin)?.id ?? null);
  return {
    base,
    directory: { host: localId, hosts: hosts.map(({ origin: _origin, ...host }) => host) },
  };
}

function prepareRemote(options: RemoteOptions): Promise<RemoteConnection> {
  const key = `${options.directory ?? companionDirectory()}:${options.port ?? 58091}`;
  const pending = pendingConnections.get(key);
  if (pending) return pending;
  const operation = connectRemote(options).finally(() => pendingConnections.delete(key));
  pendingConnections.set(key, operation);
  return operation;
}

export async function getRemoteComputerDirectory(
  options: RemoteOptions,
): Promise<RemoteComputerDirectory> {
  try {
    const localBase = `http://127.0.0.1:${options.port ?? Number(process.env.SYNARA_MOBILE_PORT ?? 58091)}`;
    const local = await readJson(
      await fetch(`${localBase}/mobile/api/status`, {
        signal: AbortSignal.timeout(5_000),
        cache: "no-store",
      }),
    );
    if (local.hasRemoteComputers === false) return { host: null, hosts: [] };
  } catch (error) {
    if (!FS.existsSync(Path.join(options.directory ?? companionDirectory(), "vps-connection.json")))
      return { host: null, hosts: [] };
    throw error;
  }
  return (await prepareRemote(options)).directory;
}

/** Only the paired hub and this computer's assigned identity become an MCP endpoint. */
export async function getHostedSynaraEndpoint(options: RemoteOptions): Promise<string> {
  const connection = await prepareRemote(options);
  const url = new URL(connection.base);
  const id = connection.directory.host;
  if (url.protocol !== "https:" || !id || id === "local" || !/^[\w-]{1,64}$/.test(id)) {
    throw new Error("Connect this computer to your Synara remote service first.");
  }
  return new URL(`/mcp/hosts/${encodeURIComponent(id)}`, url.origin).href;
}

export async function openRemoteComputersWindow(options: RemoteOptions): Promise<void> {
  let base: string;
  let target: string;
  let connection: RemoteConnection;
  try {
    connection = await prepareRemote(options);
    base = connection.base;
    target = `${base}/mobile/computers`;
    if (options.computerId !== undefined) {
      const computer = connection.directory.hosts.find((host) => host.id === options.computerId);
      if (!computer?.online) throw new Error("The selected computer is unavailable");
      target = `${base}/mobile/host/${encodeURIComponent(computer.id)}?to=/`;
    }
  } catch (error) {
    options.log(
      `remote computers unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    void dialog.showMessageBox({
      type: "info",
      message: "Remote computers are unavailable",
      detail: "Check that Synara and your remote service are online and updated, then try again.",
    });
    return;
  }
  if (remoteWindow && !remoteWindow.isDestroyed()) {
    notificationContexts.set(remoteWindow.webContents, {
      base,
      hostIds: new Set(connection.directory.hosts.map((host) => host.id)),
      local: connection.directory.host === "local",
      generation: 0,
    });
    await remoteWindow.loadURL(target);
    remoteWindow.show();
    remoteWindow.focus();
    return;
  }
  const window = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 720,
    minHeight: 560,
    title: "Computers",
    backgroundColor: "#101010",
    autoHideMenuBar: true,
    webPreferences: {
      preload: Path.join(__dirname, "remotePreload.js"),
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  remoteWindow = window;
  notificationContexts.set(window.webContents, {
    base,
    hostIds: new Set(connection.directory.hosts.map((host) => host.id)),
    local: connection.directory.host === "local",
    generation: 0,
  });
  window.webContents.on("did-start-navigation", (_event, _url, _inPlace, mainFrame) => {
    const context = notificationContexts.get(window.webContents);
    if (mainFrame && context) context.generation++;
  });
  window.on("closed", () => {
    if (remoteWindow === window) remoteWindow = null;
  });
  const external = (url: string) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
  };
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (new URL(url).origin === base) void window.loadURL(url);
    else external(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin === base) return;
    event.preventDefault();
    external(url);
  });
  await window.loadURL(target);
}
