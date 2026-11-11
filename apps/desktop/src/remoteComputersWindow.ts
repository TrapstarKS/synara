import * as Crypto from "node:crypto";
import * as Http from "node:http";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { BrowserWindow, dialog, session, shell } from "electron";

// The bundled mobile companion already pairs with this owner's other computers
// over Tailscale and proxies their Synara UI. This window is a paired device of
// the local companion, reached on loopback like the phone reaches it remotely.
const PARTITION = "persist:synara-remote-computers";

let remoteWindow: BrowserWindow | null = null;

// Mirrors extensions/mobile-remote/lib/admin.mjs.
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

/** Mints a one-time pairing code through the companion's owner-only admin socket. */
function requestPairingCode(directory: string): Promise<string> {
  // The companion refuses to start on Windows unless this directory is private.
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
        path: "/pair",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
      },
      (response) => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (raw += chunk));
        response.on("end", () => {
          try {
            const code = new URLSearchParams(
              new URL((JSON.parse(raw) as { url: string }).url).hash.slice(1),
            ).get("pair");
            if (response.statusCode === 200 && code) resolve(code);
            else reject(new Error(`pairing failed (${response.statusCode})`));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
    request.setTimeout(15_000, () => request.destroy(new Error("pairing timed out")));
    request.end("{}");
  });
}

async function isPaired(base: string): Promise<boolean> {
  const response = await session
    .fromPartition(PARTITION)
    .fetch(`${base}/mobile/api/status`, { credentials: "include", cache: "no-store" });
  return ((await response.json()) as { paired?: boolean }).paired === true;
}

export async function openRemoteComputersWindow(options: {
  readonly log: (message: string) => void;
  readonly directory?: string;
  readonly port?: number;
}): Promise<void> {
  const localBase = `http://127.0.0.1:${options.port ?? Number(process.env.SYNARA_MOBILE_PORT ?? 58091)}`;
  let base = localBase;
  try {
    const response = await fetch(`${localBase}/mobile/api/status`, {
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    });
    const status = (await response.json()) as { hubOrigin?: unknown };
    if (typeof status.hubOrigin === "string") {
      const hub = new URL(status.hubOrigin);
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
  } catch {
    // The ordinary local availability check below retains its existing error UI.
  }
  const picker = `${base}/mobile/computers`;
  if (remoteWindow && !remoteWindow.isDestroyed()) {
    void remoteWindow.loadURL(picker);
    remoteWindow.show();
    remoteWindow.focus();
    return;
  }
  let hash = "";
  try {
    // A login service installed from an older checkout can hold the port; it
    // redirects this page and rejects the loopback origin, so say so plainly.
    const page = await fetch(picker, { redirect: "manual", cache: "no-store" });
    if (base === localBase && page.status !== 200) {
      options.log(`remote computers: companion on ${base} has no picker (${page.status})`);
      void dialog.showMessageBox({
        type: "warning",
        message: "An older Synara remote service is running",
        detail:
          "A Synara mobile login service installed from an older source checkout is using this computer's remote port, so this app's own service cannot start. Remove it with `node extensions/mobile-remote/service.mjs uninstall` in that checkout, then try again in a minute. Your paired phone keeps working.",
      });
      return;
    }
    if (base === localBase && !(await isPaired(base)))
      hash = `#pair=${await requestPairingCode(options.directory ?? companionDirectory())}`;
  } catch (error) {
    options.log(
      `remote computers unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    void dialog.showMessageBox({
      type: "info",
      message: "Remote computers are unavailable",
      detail:
        "Synara's remote service is not running on this computer. Make sure Tailscale is connected, then try again in a minute.",
    });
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
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  remoteWindow = window;
  window.on("closed", () => {
    if (remoteWindow === window) remoteWindow = null;
  });
  // Keep the window on the companion; anything else opens in the browser.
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
  await window.loadURL(picker + hash);
}
