import type { DesktopNotificationBridge } from "@synara/contracts";

export function desktopNotificationBridge(): DesktopNotificationBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return window.desktopBridge ?? window.synaraNotifications;
}
