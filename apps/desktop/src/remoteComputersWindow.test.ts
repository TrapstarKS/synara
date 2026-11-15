import { EventEmitter } from "node:events";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
interface MockWindow {
  options: { webPreferences: Record<string, unknown> };
  webContents: {
    on: ReturnType<typeof vi.fn>;
    mainFrame: { url: string };
    send: ReturnType<typeof vi.fn>;
  };
  focus: ReturnType<typeof vi.fn>;
}
const mocks = vi.hoisted(() => ({
  loadURL: vi.fn(),
  dialog: vi.fn(),
  sessionFetch: vi.fn(),
  request: vi.fn(),
  exists: vi.fn(),
  paired: false,
  saveSession: true,
  pairStatus: 200,
  linkOrigin: "https://hub.example.com",
  windows: [] as MockWindow[],
  cookies: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: class {
    constructor(readonly options: MockWindow["options"]) {
      mocks.windows.push(this);
    }
    static fromWebContents(contents: unknown) {
      return mocks.windows.find((window) => window.webContents === contents) ?? null;
    }
    webContents = {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      isDestroyed: () => false,
      mainFrame: { url: "https://hub.example.com/" },
      session: { cookies: { get: mocks.cookies } },
      send: vi.fn(),
    };
    loadURL = mocks.loadURL;
    on = vi.fn();
    isDestroyed = () => false;
    show = vi.fn();
    focus = vi.fn();
    isMinimized = () => false;
    restore = vi.fn();
  },
  dialog: { showMessageBox: mocks.dialog },
  session: { fromPartition: () => ({ fetch: mocks.sessionFetch }) },
  shell: { openExternal: vi.fn() },
}));
vi.mock("node:http", () => ({ request: mocks.request }));
vi.mock("node:fs", () => ({
  existsSync: mocks.exists,
  readFileSync: () => JSON.stringify({ adminToken: "owner-only" }),
}));
const hosts = [
  {
    id: "mac",
    name: "MacBook",
    online: true,
    os: "macOS",
    origin: "https://mac.hub.example.com",
    token: "must-not-leave-main",
  },
  { id: "win", name: "PC", online: true, os: "Windows", origin: "https://win.hub.example.com" },
  { id: "offline", name: "Offline", online: false },
];
const options = { log: vi.fn(), port: 58092, directory: "/private/mobile" };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.paired = false;
  mocks.saveSession = true;
  mocks.pairStatus = 200;
  mocks.linkOrigin = "https://hub.example.com";
  mocks.exists.mockReturnValue(true);
  mocks.windows.length = 0;
  mocks.cookies.mockResolvedValue([{ name: "synara-host", value: "mac" }]);
  mocks.loadURL.mockResolvedValue(undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(() =>
      Promise.resolve(
        response({
          hubOrigin: "https://hub.example.com",
          computerOrigin: "https://mac.hub.example.com",
          hasRemoteComputers: true,
        }),
      ),
    ),
  );
  mocks.request.mockImplementation((_options, callback) => {
    const request = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      destroy: vi.fn(),
      end: vi.fn(),
    });
    request.end.mockImplementation(() =>
      queueMicrotask(() => {
        const result = Object.assign(new EventEmitter(), {
          statusCode: 200,
          setEncoding() {},
          destroy: vi.fn(),
        });
        callback(result);
        result.emit(
          "data",
          JSON.stringify({ url: `${mocks.linkOrigin}/mobile#pair=${"a".repeat(43)}` }),
        );
        result.emit("end");
      }),
    );
    return request;
  });
  mocks.sessionFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/status")) return response({ paired: mocks.paired, hosts, host: null });
    if (url.endsWith("/pair") && init?.method === "POST") {
      if (mocks.saveSession && mocks.pairStatus === 200) mocks.paired = true;
      return response({ ok: mocks.pairStatus === 200 }, mocks.pairStatus);
    }
    if (url.includes("/mobile/host/"))
      return new Response(null, { status: 302, headers: { Location: "/" } });
    throw new Error("Unexpected request");
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("desktop remote computers", () => {
  it("authorizes the hub through the owner socket before opening its desktop picker", async () => {
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow(options);
    expect(mocks.request).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/desktop-pair", socketPath: "/private/mobile/admin.sock" }),
      expect.any(Function),
    );
    expect(mocks.sessionFetch).toHaveBeenCalledWith(
      "https://hub.example.com/mobile/api/pair",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", Origin: "https://hub.example.com" },
      }),
    );
    expect(mocks.loadURL).toHaveBeenCalledWith("https://hub.example.com/mobile/computers");
    expect(mocks.loadURL.mock.calls.flat().join()).not.toContain("#pair");
    expect(mocks.dialog).not.toHaveBeenCalled();
  });
  it("opens the chosen computer in the same authenticated window", async () => {
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "win" });
    expect(mocks.loadURL).toHaveBeenLastCalledWith("https://hub.example.com/mobile/host/win?to=/");
  });
  it("gives remote content only the dedicated notification preload", async () => {
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "mac" });
    expect(mocks.windows[0]!.options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: expect.stringContaining("remotePreload.js"),
    });
  });
  it("activates the originating remote thread in its own window", async () => {
    const { openRemoteComputersWindow, remoteNotificationTarget } =
      await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "mac" });
    const window = mocks.windows[0]!;
    const target = await remoteNotificationTarget(
      { sender: window.webContents, senderFrame: window.webContents.mainFrame } as never,
      "thread-1",
    );
    expect(target?.window).toBe(window);
    expect(target?.scope).toBe("https://hub.example.com|mac");
    target?.activate();
    await vi.waitFor(() =>
      expect(window.webContents.send).toHaveBeenCalledWith(
        "desktop:remote-notification-open",
        "thread-1",
      ),
    );
    expect(window.focus).toHaveBeenCalled();
  });
  it("returns to the original computer when a notification is clicked after switching", async () => {
    const { openRemoteComputersWindow, remoteNotificationTarget } =
      await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "mac" });
    const window = mocks.windows[0]!;
    const target = await remoteNotificationTarget(
      { sender: window.webContents, senderFrame: window.webContents.mainFrame } as never,
      "thread-1",
    );
    mocks.cookies.mockResolvedValue([{ name: "synara-host", value: "win" }]);
    target?.activate();
    await vi.waitFor(() =>
      expect(mocks.loadURL).toHaveBeenLastCalledWith(
        "https://hub.example.com/mobile/host/mac?to=%2Fthread-1",
      ),
    );
    expect(window.webContents.send).not.toHaveBeenCalled();
  });
  it("refuses unknown windows, subframes, foreign origins and unknown computers", async () => {
    const { openRemoteComputersWindow, remoteNotificationTarget } =
      await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "mac" });
    const sender = mocks.windows[0]!.webContents;
    expect(
      await remoteNotificationTarget({
        sender: { ...sender },
        senderFrame: sender.mainFrame,
      } as never),
    ).toBeNull();
    expect(
      await remoteNotificationTarget({
        sender,
        senderFrame: { url: sender.mainFrame.url },
      } as never),
    ).toBeNull();
    sender.mainFrame.url = "https://foreign.example.com/";
    expect(
      await remoteNotificationTarget({ sender, senderFrame: sender.mainFrame } as never),
    ).toBeNull();
    sender.mainFrame.url = "https://hub.example.com/";
    mocks.cookies.mockResolvedValue([{ name: "synara-host", value: "unknown" }]);
    expect(
      await remoteNotificationTarget({ sender, senderFrame: sender.mainFrame } as never),
    ).toBeNull();
  });
  it("does not bind a notification across a navigation while reading the host cookie", async () => {
    const { openRemoteComputersWindow, remoteNotificationTarget } =
      await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "mac" });
    const sender = mocks.windows[0]!.webContents;
    let finish!: (value: unknown[]) => void;
    mocks.cookies.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = remoteNotificationTarget({ sender, senderFrame: sender.mainFrame } as never);
    const navigation = sender.on.mock.calls.find(([name]) => name === "did-start-navigation")?.[1];
    navigation({}, "https://hub.example.com/", false, true);
    finish([{ name: "synara-host", value: "mac" }]);
    expect(await pending).toBeNull();
  });
  it("opens a deep link after a reload instead of sending to an unready listener", async () => {
    const { openRemoteComputersWindow, remoteNotificationTarget } =
      await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "mac" });
    const sender = mocks.windows[0]!.webContents;
    const target = await remoteNotificationTarget(
      { sender, senderFrame: sender.mainFrame } as never,
      "thread/with?#reserved",
    );
    const navigation = sender.on.mock.calls.find(([name]) => name === "did-start-navigation")?.[1];
    navigation({}, "https://hub.example.com/", false, true);
    target?.activate();
    await vi.waitFor(() =>
      expect(mocks.loadURL).toHaveBeenLastCalledWith(
        "https://hub.example.com/mobile/host/mac?to=%2Fthread%252Fwith%253F%2523reserved",
      ),
    );
    expect(sender.send).not.toHaveBeenCalled();
  });
  it("uses the captured host when cookie storage fails during activation", async () => {
    const { openRemoteComputersWindow, remoteNotificationTarget } =
      await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId: "mac" });
    const sender = mocks.windows[0]!.webContents;
    const target = await remoteNotificationTarget(
      { sender, senderFrame: sender.mainFrame } as never,
      "thread-1",
    );
    mocks.cookies.mockRejectedValue(new Error("Cookie storage unavailable"));
    target?.activate();
    await vi.waitFor(() =>
      expect(mocks.loadURL).toHaveBeenLastCalledWith(
        "https://hub.example.com/mobile/host/mac?to=%2Fthread-1",
      ),
    );
    expect(sender.send).not.toHaveBeenCalled();
    expect(
      await remoteNotificationTarget({ sender, senderFrame: sender.mainFrame } as never),
    ).toBeNull();
  });
  it("returns sanitized metadata with the current physical computer selected", async () => {
    mocks.paired = true;
    const { getRemoteComputerDirectory } = await import("./remoteComputersWindow");
    const directory = await getRemoteComputerDirectory(options);
    expect(directory.host).toBe("mac");
    expect(directory.hosts[0]).toEqual({ id: "mac", name: "MacBook", online: true, os: "macOS" });
    expect(JSON.stringify(directory)).not.toContain("must-not-leave-main");
    expect(JSON.stringify(directory)).not.toContain("origin");
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("derives the hosted MCP endpoint only from the paired hub and this computer", async () => {
    mocks.paired = true;
    const { getHostedSynaraEndpoint } = await import("./remoteComputersWindow");
    expect(await getHostedSynaraEndpoint(options)).toBe("https://hub.example.com/mcp/hosts/mac");
  });
  it("refuses a hosted MCP endpoint without a configured HTTPS hub", async () => {
    vi.mocked(fetch).mockImplementation(async () => response({ hasRemoteComputers: true }));
    const { getHostedSynaraEndpoint } = await import("./remoteComputersWindow");
    await expect(getHostedSynaraEndpoint(options)).rejects.toThrow("remote service first");
  });
  it.each(["missing", "offline"])("refuses an unavailable selection: %s", async (computerId) => {
    mocks.paired = true;
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ ...options, computerId });
    expect(mocks.loadURL).not.toHaveBeenCalled();
    expect(mocks.dialog).toHaveBeenCalled();
  });
  it("rejects pairing credentials from another origin", async () => {
    mocks.linkOrigin = "https://another.example.com";
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow(options);
    expect(mocks.loadURL).not.toHaveBeenCalled();
    expect(mocks.sessionFetch.mock.calls.some(([url]) => url.endsWith("/pair"))).toBe(false);
  });
  it.each(["denied", "cookie-not-saved"])(
    "does not open phone setup when desktop authorization fails: %s",
    async (kind) => {
      mocks.pairStatus = kind === "denied" ? 403 : 200;
      mocks.saveSession = false;
      const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
      await openRemoteComputersWindow(options);
      expect(mocks.loadURL).not.toHaveBeenCalled();
      expect(mocks.dialog).toHaveBeenCalled();
    },
  );
  it("keeps the ordinary local owner pairing flow", async () => {
    vi.mocked(fetch).mockImplementation(async () => response({ hasRemoteComputers: true }));
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow(options);
    expect(mocks.request).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/pair" }),
      expect.any(Function),
    );
    expect(mocks.loadURL).toHaveBeenCalledWith("http://127.0.0.1:58092/mobile/computers");
  });
  it("hides the directory for an unconfigured installation without minting a session", async () => {
    vi.mocked(fetch).mockImplementation(async () => response({ hasRemoteComputers: false }));
    const { getRemoteComputerDirectory } = await import("./remoteComputersWindow");
    expect(await getRemoteComputerDirectory(options)).toEqual({ host: null, hosts: [] });
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("coalesces concurrent owner authorization", async () => {
    const { getRemoteComputerDirectory } = await import("./remoteComputersWindow");
    await Promise.all([getRemoteComputerDirectory(options), getRemoteComputerDirectory(options)]);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
});
