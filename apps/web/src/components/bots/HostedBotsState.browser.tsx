import "../../index.css";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ shell: { openExternal: harness.openExternal } }),
}));

import { HOSTED_BOTS_STATES, HostedBotsState } from "./HostedBotsState";

const WORKSPACE = "https://workspace.example";

/** Fixture per state: visible copy and the single action it offers (null = none). */
const FIXTURES: Record<
  (typeof HOSTED_BOTS_STATES)[number],
  { text: string; action: string | null; handler: "settings" | "retry" | "open" | null }
> = {
  noConnector: {
    text: "Connect the workspace's MCP in Settings to see your bots here.",
    action: "Open settings",
    handler: "settings",
  },
  oauthExpired: {
    text: "The workspace sign-in expired. Reconnect its MCP in Settings to see your bots again.",
    action: "Reconnect",
    handler: "settings",
  },
  connectorUnreachable: {
    text: "The workspace's MCP is not reachable right now. Check its connection in Settings.",
    action: "Open settings",
    handler: "settings",
  },
  connectorsUnavailable: {
    text: "Connectors are turned off on this server, so the Bots screen cannot read the workspace.",
    action: null,
    handler: null,
  },
  readTimeout: {
    text: "The workspace did not answer in time. Try again.",
    action: "Reload",
    handler: "retry",
  },
  readError: {
    text: "Could not read the workspace. Check its connection and try again.",
    action: "Reload",
    handler: "retry",
  },
  empty: {
    text: "No agents, channels or tasks yet. Create them in agentes.chat.",
    action: "Open agentes.chat",
    handler: "open",
  },
  gatePublicUrl: {
    text: "Bots cannot send work to this Synara: the server is exposed through a public URL. Inbound access works only on a loopback-only instance.",
    action: null,
    handler: null,
  },
  gateNonLoopback: {
    text: "Bots cannot send work to this Synara: the server listens beyond this computer. Inbound access works only on a loopback-only instance.",
    action: null,
    handler: null,
  },
  integrationExpired: {
    text: "The Synara connection for this workspace expired after 30 days. Reconnect it so bots can send work again.",
    action: "Reconnect",
    handler: "settings",
  },
};

let mounted: { unmount(): void | Promise<void> } | null = null;

describe("HostedBotsState", () => {
  beforeEach(() => {
    harness.openExternal.mockReset();
    harness.openExternal.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  for (const state of HOSTED_BOTS_STATES) {
    it(`renders the ${state} state with one action and no URL or token`, async () => {
      const fixture = FIXTURES[state];
      const onOpenSettings = vi.fn();
      const onRetry = vi.fn();
      mounted = await render(
        <HostedBotsState
          state={state}
          workspaceUrl={WORKSPACE}
          onOpenSettings={onOpenSettings}
          onRetry={onRetry}
        />,
      );
      await expect.element(page.getByText(fixture.text)).toBeVisible();
      const buttons = page.getByRole("button").elements();
      expect(buttons).toHaveLength(fixture.action ? 1 : 0);
      const root = document.querySelector(`[data-state="${state}"]`);
      expect(root).not.toBeNull();
      expect(document.body.textContent).not.toContain("workspace.example");
      expect(document.body.innerHTML).not.toMatch(/https?:\/\/|token|syn_mcp/i);

      if (!fixture.action) return;
      await page.getByRole("button", { name: fixture.action }).click();
      if (fixture.handler === "settings") expect(onOpenSettings).toHaveBeenCalledOnce();
      if (fixture.handler === "retry") expect(onRetry).toHaveBeenCalledOnce();
      if (fixture.handler === "open") {
        await vi.waitFor(() => expect(harness.openExternal).toHaveBeenCalledWith(WORKSPACE));
      }
    });
  }
});
