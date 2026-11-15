import "../index.css";

import type { DesktopBridge } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const disconnected = {
  status: "disconnected" as const,
  origin: null,
  endpoint: null,
  integrationId: null,
  expiresAt: null,
};
const connected = {
  status: "connected" as const,
  origin: "https://workspace.example",
  endpoint: "https://remote.example/mcp/hosts/computer",
  integrationId: "integration",
  expiresAt: "2026-12-01T00:00:00Z",
};
const harness = vi.hoisted(() => ({ url: "https://workspace.example" }));
vi.mock("~/appSettings", () => ({
  useAppSettings: () => ({ settings: { hostedWorkspaceUrl: harness.url } }),
}));
import { HostedWorkspaceSynaraConnection } from "./HostedWorkspaceSynaraConnection";

let mounted: Awaited<ReturnType<typeof render>> | null = null;
const previousBridge = window.desktopBridge;
const api = {
  getState: vi.fn(async () => disconnected as typeof disconnected | typeof connected),
  connect: vi.fn(async (_input: { url: string }) => connected),
  disconnect: vi.fn(async () => disconnected),
};

describe("hosted Synara connection", () => {
  beforeEach(() => {
    harness.url = "https://workspace.example";
    api.getState.mockReset().mockResolvedValue(disconnected);
    api.connect.mockReset().mockResolvedValue(connected);
    api.disconnect.mockReset().mockResolvedValue(disconnected);
    window.desktopBridge = {
      hostedWorkspace: { synaraConnection: api },
    } as unknown as DesktopBridge;
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    if (previousBridge) window.desktopBridge = previousBridge;
    else delete window.desktopBridge;
  });

  it("connects only after the user selects the action and can revoke access", async () => {
    mounted = await render(<HostedWorkspaceSynaraConnection />);
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Not connected to this Synara");
    expect(api.connect).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Connect Synara", exact: true }).click();
    expect(api.connect).toHaveBeenCalledExactlyOnceWith({ url: "https://workspace.example/" });
    await expect.element(page.getByRole("status")).toHaveTextContent("Connected to this Synara");
    await page.getByRole("button", { name: "Disconnect Synara" }).click();
    expect(api.disconnect).toHaveBeenCalledOnce();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Not connected to this Synara");
  });

  it("shows the actionable connection error and supports retry", async () => {
    api.connect.mockRejectedValueOnce(new Error("Connect Remote Control on this computer first."));
    mounted = await render(<HostedWorkspaceSynaraConnection />);
    await page.getByRole("button", { name: "Connect Synara", exact: true }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Connect Remote Control on this computer first.");
    await expect
      .element(page.getByRole("button", { name: "Connect Synara", exact: true }))
      .toBeEnabled();
  });

  it("does not report a different workspace as connected", async () => {
    api.getState.mockResolvedValue(connected);
    harness.url = "https://another.example";
    mounted = await render(<HostedWorkspaceSynaraConnection />);
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Not connected to this Synara");
  });
});
