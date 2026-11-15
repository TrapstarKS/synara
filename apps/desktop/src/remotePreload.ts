import { contextBridge, ipcRenderer } from "electron";
import type { DesktopNotificationBridge } from "@synara/contracts";
import { DESKTOP_IPC_CHANNELS as IPC } from "./ipcChannels";

const notifications: DesktopNotificationBridge = {
  notifications: {
    isSupported: () => ipcRenderer.invoke(IPC.notificationsIsSupported),
    show: (input) => ipcRenderer.invoke(IPC.notificationsShow, input),
  },
  onMenuAction: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, threadId: unknown) => {
      if (typeof threadId === "string") listener(`notification-open-thread:${threadId}`);
    };
    ipcRenderer.on(IPC.remoteNotificationOpen, receive);
    return () => ipcRenderer.removeListener(IPC.remoteNotificationOpen, receive);
  },
};

contextBridge.exposeInMainWorld("synaraNotifications", notifications);
