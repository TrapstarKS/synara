import "../../index.css";

import type { DesktopBridge, DesktopHostedSynaraConnectionState } from "@synara/contracts";
import { EXTERNAL_MCP_TOOL_POLICY_VERSION } from "@synara/shared/externalMcpToolAccess";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { HostedBotsPermissions } from "./HostedBotsPermissions";

const connected: DesktopHostedSynaraConnectionState = {
  status: "connected",
  origin: "https://workspace.example",
  endpoint: "https://remote.example/mcp/hosts/computer",
  integrationId: "mcp_int_old",
  expiresAt: "2099-01-01T00:00:00Z",
  policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION - 1,
  capabilities: ["projects:read", "tasks:create"],
  projects: [{ projectId: "project-a", title: "Alpha project" }],
};
const reapplied: DesktopHostedSynaraConnectionState = {
  ...connected,
  integrationId: "mcp_int_new",
  policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION,
};

let mounted: Awaited<ReturnType<typeof render>> | null = null;
const previousBridge = window.desktopBridge;
const api = {
  getState: vi.fn<() => Promise<DesktopHostedSynaraConnectionState>>(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  reapply: vi.fn<() => Promise<DesktopHostedSynaraConnectionState>>(),
};

function access(tool: string) {
  return document.querySelector(`[data-tool="${tool}"]`)?.getAttribute("data-access");
}

describe("HostedBotsPermissions", () => {
  beforeEach(() => {
    api.getState.mockReset().mockResolvedValue(connected);
    api.reapply.mockReset().mockResolvedValue(reapplied);
    window.desktopBridge = {
      hostedWorkspace: { synaraConnection: api },
    } as unknown as DesktopBridge;
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    if (previousBridge) window.desktopBridge = previousBridge;
    else delete window.desktopBridge;
    vi.restoreAllMocks();
  });

  it("shows the current grant and reapplies the policy through the bridge", async () => {
    mounted = await render(<HostedBotsPermissions />);
    await expect.element(page.getByText("Alpha project")).toBeVisible();
    await expect.element(page.getByText(/Valid until/)).toBeVisible();
    await expect.element(page.getByText(/is outdated/)).toBeVisible();
    expect(access("synara_overview")).toBe("read");
    expect(access("synara_create_task")).toBe("approval");
    // Not granted by the connection's capabilities, so off even though the table allows it.
    expect(access("synara_read_task")).toBe("off");
    expect(access("synara_send_message")).toBe("off");
    expect(document.body.textContent).not.toContain("remote.example");

    await page.getByRole("button", { name: "Reapply policy" }).click();
    expect(api.reapply).toHaveBeenCalledOnce();
    await expect.element(page.getByText(/\(current\)/)).toBeVisible();
  });

  it("marks an expired grant and keeps reapply available", async () => {
    api.getState.mockResolvedValue({
      status: "disconnected",
      origin: "https://workspace.example",
      endpoint: null,
      integrationId: null,
      expiresAt: "2000-01-01T00:00:00Z",
      policyVersion: null,
      capabilities: [],
      projects: [],
    });
    mounted = await render(<HostedBotsPermissions />);
    await expect.element(page.getByText(/Expired on/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Reapply policy" })).toBeVisible();
    expect(access("synara_overview")).toBe("off");
  });

  it("surfaces a failed reapply", async () => {
    api.reapply.mockRejectedValue(new Error("Add a project in Synara before connecting."));
    mounted = await render(<HostedBotsPermissions />);
    await page.getByRole("button", { name: "Reapply policy" }).click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Add a project");
  });

  it("is read-only outside the desktop app", async () => {
    delete window.desktopBridge;
    mounted = await render(<HostedBotsPermissions />);
    await expect.element(page.getByText(/live in the Synara desktop app/)).toBeVisible();
    expect(page.getByRole("button", { name: "Reapply policy" }).elements()).toHaveLength(0);
    expect(access("synara_overview")).toBe("read");
    expect(access("synara_send_message")).toBe("approval");
  });
});
