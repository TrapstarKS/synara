import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: mocks,
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

describe("remote notification preload", () => {
  it("exposes notification delivery without exposing the local desktop bridge", async () => {
    await import("./remotePreload");
    expect(mocks.expose).toHaveBeenCalledOnce();
    const [name, bridge] = mocks.expose.mock.calls[0]!;
    expect(name).toBe("synaraNotifications");
    expect(Object.keys(bridge).toSorted()).toEqual(["notifications", "onMenuAction"]);
    expect(Object.keys(bridge.notifications).toSorted()).toEqual(["isSupported", "show"]);
    const input = { title: "Finished", threadId: "thread-1" };
    await bridge.notifications.isSupported();
    await bridge.notifications.show(input);
    expect(mocks.invoke.mock.calls).toEqual([
      ["desktop:notifications-is-supported"],
      ["desktop:notifications-show", input],
    ]);
  });

  it("forwards only notification thread activations and unsubscribes", async () => {
    await import("./remotePreload");
    const bridge = mocks.expose.mock.calls[0]![1];
    const listener = vi.fn();
    const unsubscribe = bridge.onMenuAction(listener);
    const [channel, receive] = mocks.on.mock.calls[0]!;
    expect(channel).toBe("desktop:remote-notification-open");
    receive({}, { threadId: "invalid" });
    expect(listener).not.toHaveBeenCalled();
    receive({}, "thread-1");
    expect(listener).toHaveBeenCalledWith("notification-open-thread:thread-1");
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(channel, receive);
  });
});
