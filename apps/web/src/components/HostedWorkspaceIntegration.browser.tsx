import "../index.css";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  navigate: vi.fn(async (_options: { to: string }) => {}),
  acknowledgeNavigation: vi.fn(async (_url: string) => {}),
  getPendingNavigation: vi.fn(async (): Promise<string | null> => null),
  navigateListener: null as ((url: string) => void) | null,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => harness.navigate,
}));
vi.mock("~/appSettings", () => ({
  useAppSettings: () => ({
    settings: {
      hostedWorkspaceUrl: "https://workspace.example",
      hostedWorkspaceNotifications: true,
    },
    serverSettings: { hostedWorkspaceUrl: "https://workspace.example" },
    updateSettingsAndWait: vi.fn(),
  }),
}));

import { HostedWorkspaceIntegration } from "./HostedWorkspaceIntegration";

let mounted: Awaited<ReturnType<typeof render>> | null = null;
let previousBridge: unknown;

describe("HostedWorkspaceIntegration", () => {
  beforeEach(() => {
    harness.navigate.mockReset();
    harness.navigate.mockResolvedValue(undefined);
    harness.acknowledgeNavigation.mockReset();
    harness.acknowledgeNavigation.mockResolvedValue(undefined);
    harness.getPendingNavigation.mockReset();
    harness.getPendingNavigation.mockResolvedValue(null);
    harness.navigateListener = null;
    previousBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        hostedWorkspace: {
          setNotificationsEnabled: async () => {},
          getPendingNavigation: harness.getPendingNavigation,
          acknowledgeNavigation: harness.acknowledgeNavigation,
          onNavigate: (listener: (url: string) => void) => {
            harness.navigateListener = listener;
            return () => {
              harness.navigateListener = null;
            };
          },
          onNotification: () => () => {},
        },
      },
    });
  });

  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    Object.defineProperty(window, "desktopBridge", { configurable: true, value: previousBridge });
  });

  it("routes workspace deep links to the native Bots screen without mounting a webview", async () => {
    mounted = await render(<HostedWorkspaceIntegration />);
    await vi.waitFor(() => expect(harness.navigateListener).not.toBeNull());
    harness.navigateListener!("https://workspace.example/org/acme/dm/agent/lodi");
    await vi.waitFor(() => expect(harness.navigate).toHaveBeenCalledWith({ to: "/bots" }));
    expect(harness.acknowledgeNavigation).toHaveBeenCalledWith(
      "https://workspace.example/org/acme/dm/agent/lodi",
    );
    expect(document.querySelector("webview, iframe")).toBeNull();
  });

  it("ignores deep links to another origin", async () => {
    mounted = await render(<HostedWorkspaceIntegration />);
    await vi.waitFor(() => expect(harness.navigateListener).not.toBeNull());
    harness.navigateListener!("https://other.example/org/acme");
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.acknowledgeNavigation).not.toHaveBeenCalled();
  });
});
