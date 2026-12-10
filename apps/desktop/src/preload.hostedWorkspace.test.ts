import type { DesktopBridge } from "@synara/contracts";
import { expect, it, vi } from "vitest";
import { DESKTOP_IPC_CHANNELS as IPC } from "./ipcChannels";

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(async () => {}),
  expose: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: {
    invoke: ipc.invoke,
    sendSync: vi.fn(() => false),
    on: ipc.on,
    send: vi.fn(),
    removeListener: ipc.removeListener,
  },
  webUtils: { getPathForFile: vi.fn() },
}));

it("exposes only preference and bounded navigation/notification callbacks", async () => {
  await import("./preload");
  const bridge = (ipc.expose.mock.calls[0]![1] as DesktopBridge).hostedWorkspace!;
  await bridge.synaraConnection!.getState();
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.synaraConnection.getState);
  await bridge.synaraConnection!.connect({ url: "https://workspace.example" });
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.synaraConnection.connect, {
    url: "https://workspace.example",
  });
  await bridge.synaraConnection!.disconnect();
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.synaraConnection.disconnect);
  await bridge.bots!.list();
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.bots.list);
  const move = { agentId: "agent", machineId: "machine" };
  await bridge.bots!.move(move);
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.bots.move, move);
  await bridge.runner.getState();
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.runner.getState);
  const configuration = {
    url: "https://workspace.example",
    tools: { codex: false, claude: false, commands: false },
  };
  await bridge.runner.connect(configuration);
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.runner.connect, configuration);
  const runnerState = vi.fn();
  const stopRunnerState = bridge.runner.onState(runnerState);
  const onRunnerState = ipc.on.mock.calls.find(
    ([name]) => name === IPC.hostedWorkspace.runner.state,
  )![1];
  const state = { status: "pairing", origin: "https://workspace.example" };
  onRunnerState({}, state);
  expect(runnerState).toHaveBeenCalledExactlyOnceWith(state);
  stopRunnerState();
  expect(ipc.removeListener).toHaveBeenCalledWith(IPC.hostedWorkspace.runner.state, onRunnerState);
  await bridge.setNotificationsEnabled(true);
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.setNotificationsEnabled, true);
  await bridge.getPendingNavigation();
  expect(ipc.invoke).toHaveBeenCalledWith(IPC.hostedWorkspace.getPendingNavigation);
  await bridge.acknowledgeNavigation("https://workspace.example/org/123");
  expect(ipc.invoke).toHaveBeenCalledWith(
    IPC.hostedWorkspace.acknowledgeNavigation,
    "https://workspace.example/org/123",
  );
  const navigate = vi.fn();
  const stopNavigation = bridge.onNavigate(navigate);
  const navigation = ipc.on.mock.calls.find(([name]) => name === IPC.hostedWorkspace.navigate)![1];
  navigation({}, "https://workspace.example/org/123");
  navigation({}, false);
  navigation({}, "x".repeat(4097));
  expect(navigate).toHaveBeenCalledExactlyOnceWith("https://workspace.example/org/123");
  stopNavigation();
  expect(ipc.removeListener).toHaveBeenCalledWith(IPC.hostedWorkspace.navigate, navigation);

  const notify = vi.fn();
  const stopNotification = bridge.onNotification(notify);
  const notification = ipc.on.mock.calls.find(
    ([name]) => name === IPC.hostedWorkspace.notification,
  )![1];
  const value = { title: "Bot", body: "Ready", url: "https://workspace.example/" };
  notification({}, value);
  notification({}, { ...value, title: "x".repeat(161) });
  notification({}, null);
  expect(notify).toHaveBeenCalledExactlyOnceWith(value);
  stopNotification();
  expect(ipc.removeListener).toHaveBeenCalledWith(IPC.hostedWorkspace.notification, notification);
});
