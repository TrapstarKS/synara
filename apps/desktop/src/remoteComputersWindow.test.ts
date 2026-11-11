import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ loadURL: vi.fn(), dialog: vi.fn(), sessionFetch: vi.fn() }));
vi.mock("electron", () => ({
  BrowserWindow: class {
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
    loadURL = mocks.loadURL;
    on = vi.fn();
  },
  dialog: { showMessageBox: mocks.dialog },
  session: { fromPartition: () => ({ fetch: mocks.sessionFetch }) },
  shell: { openExternal: vi.fn() },
}));

describe("Remote Computers destination", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.sessionFetch.mockResolvedValue({ json: async () => ({ paired: true }) });
  });

  it("opens the configured private hub even when its picker redirects to pairing", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({
          json: async () => ({ paired: false, hubOrigin: "https://synara.example.com" }),
        })
        .mockResolvedValueOnce({ status: 303 }),
    );
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow({
      log: vi.fn(),
      port: 58092,
      directory: "/private/beta-mobile",
    });
    expect(mocks.dialog).not.toHaveBeenCalled();
    expect(mocks.sessionFetch).not.toHaveBeenCalled();
    expect(mocks.loadURL).toHaveBeenCalledWith("https://synara.example.com/mobile/computers");
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:58092/mobile/api/status",
      expect.anything(),
    );
    vi.unstubAllGlobals();
  });

  it.each([
    undefined,
    "http://unsafe.example.com",
    "https://user:pass@example.com",
    "https://example.com/path",
  ])("keeps local pairing for an absent or invalid public origin: %s", async (hubOrigin) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({ json: async () => ({ paired: false, hubOrigin }) })
        .mockResolvedValueOnce({ status: 200 }),
    );
    const { openRemoteComputersWindow } = await import("./remoteComputersWindow");
    await openRemoteComputersWindow({ log: vi.fn(), port: 58092 });
    expect(mocks.loadURL).toHaveBeenCalledWith("http://127.0.0.1:58092/mobile/computers");
    vi.unstubAllGlobals();
  });
});
