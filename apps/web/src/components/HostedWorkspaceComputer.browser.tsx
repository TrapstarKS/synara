import "../index.css";

import { DEFAULT_SERVER_SETTINGS_VIEW, type DesktopHostedRunnerState } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  getState: vi.fn(),
  connect: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  stop: vi.fn(),
  disconnect: vi.fn(),
  listener: null as ((state: DesktopHostedRunnerState) => void) | null,
}));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ server: {} }),
}));

import { APP_SETTINGS_STORAGE_KEY } from "~/appSettingsStorage";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";
import { serverQueryKeys } from "~/lib/serverReactQuery";
import { HostedWorkspaceComputer } from "./HostedWorkspaceComputer";

const state = (patch: Partial<DesktopHostedRunnerState> = {}): DesktopHostedRunnerState => ({
  status: "missing",
  paired: false,
  origin: null,
  version: null,
  machineName: null,
  workspace: null,
  error: null,
  pairing: null,
  ...patch,
});

let mounted: { unmount(): void | Promise<void> } | null = null;
const previousBridge = window.desktopBridge;

async function mount(initial = state()) {
  harness.getState.mockResolvedValue(initial);
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client.setQueryData(serverQueryKeys.settings(), DEFAULT_SERVER_SETTINGS_VIEW);
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedWorkspaceComputer />
    </QueryClientProvider>,
  );
}

describe("HostedWorkspaceComputer", () => {
  beforeEach(() => {
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ hostedWorkspaceUrl: "https://workspace.example/" }),
    );
    localStorage.setItem("synara:server-settings-migrated:v1", "1");
    for (const mock of [
      harness.getState,
      harness.connect,
      harness.pause,
      harness.resume,
      harness.stop,
      harness.disconnect,
    ])
      mock.mockReset();
    harness.listener = null;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        hostedWorkspace: {
          runner: {
            ...harness,
            onState: (listener: (value: DesktopHostedRunnerState) => void) => {
              harness.listener = listener;
              return () => {
                harness.listener = null;
              };
            },
          },
        },
      },
    });
    useHostedWorkspaceStore.setState({ open: false, targetUrl: null, currentUrl: null });
  });

  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
    localStorage.removeItem("synara:server-settings-migrated:v1");
    Object.defineProperty(window, "desktopBridge", { configurable: true, value: previousBridge });
  });

  it("starts with all grants off and enables AI only after local commands are selected", async () => {
    await mount();
    await expect.element(page.getByRole("status")).toHaveTextContent("Not connected");
    await page.getByRole("button", { name: "Connect a computer" }).click();
    const commands = page.getByRole("switch", { name: "Allow local commands" });
    const codex = page.getByRole("switch", { name: "Codex", exact: true });
    const claude = page.getByRole("switch", { name: "Claude Code", exact: true });
    await expect.element(commands).not.toBeChecked();
    await expect.element(codex).not.toBeChecked();
    await expect.element(claude).not.toBeChecked();
    await expect.element(codex).toBeDisabled();
    await expect.element(claude).toBeDisabled();
    await commands.click();
    await expect.element(codex).toBeEnabled();
    await codex.click();
    await expect.element(codex).toBeChecked();
    await commands.click();
    await expect.element(codex).not.toBeChecked();
    await expect.element(codex).toBeDisabled();
    expect(harness.connect).not.toHaveBeenCalled();
  });

  it("submits only the selected grants, then shows pairing and opens its authorization page", async () => {
    const pairing = state({
      status: "pairing",
      origin: "https://workspace.example",
      pairing: {
        code: "PAIR-123",
        url: "https://workspace.example/pair",
        expiresAt: "2100-01-01T00:00:00Z",
      },
    });
    harness.connect.mockResolvedValue(pairing);
    await mount();
    await page.getByRole("button", { name: "Connect a computer" }).click();
    await page.getByRole("textbox", { name: "Computer name (optional)" }).fill("  Test PC  ");
    await page.getByRole("switch", { name: "Allow local commands" }).click();
    await page.getByRole("switch", { name: "Codex", exact: true }).click();
    await page.getByRole("button", { name: "Connect this computer", exact: true }).click();
    expect(harness.connect).toHaveBeenCalledExactlyOnceWith({
      url: "https://workspace.example/",
      name: "Test PC",
      tools: { commands: true, codex: true, claude: false },
    });
    await expect.element(page.getByText("PAIR-123", { exact: true })).toBeInTheDocument();
    await page.getByRole("button", { name: "Authorize in workspace" }).click();
    expect(useHostedWorkspaceStore.getState()).toMatchObject({
      open: true,
      targetUrl: "https://workspace.example/pair",
    });
  });

  it("offers pause, resume and disconnect only for a paired computer", async () => {
    harness.pause.mockResolvedValue(state({ status: "paused", paired: true }));
    harness.resume.mockResolvedValue(state({ status: "connected", paired: true }));
    harness.disconnect.mockResolvedValue(state());
    await mount(state({ status: "connected", paired: true, machineName: "My Mac" }));
    await expect.element(page.getByRole("status")).toHaveTextContent("Connected · My Mac");
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    expect(harness.pause).toHaveBeenCalledOnce();
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    expect(harness.resume).toHaveBeenCalledOnce();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    expect(harness.disconnect).toHaveBeenCalledOnce();
    await expect
      .element(page.getByRole("button", { name: "Connect a computer" }))
      .toBeInTheDocument();
    expect(page.getByRole("button", { name: "Resume", exact: true }).elements()).toHaveLength(0);
  });

  it("distinguishes a stopped paired computer from a stopped pairing attempt", async () => {
    await mount(state({ status: "stopped", paired: true, origin: "https://workspace.example" }));
    await expect
      .element(page.getByRole("button", { name: "Resume", exact: true }))
      .toBeInTheDocument();
    expect(page.getByRole("button", { name: "Connect a computer" }).elements()).toHaveLength(0);
    harness.listener?.(
      state({ status: "missing", paired: false, origin: "https://workspace.example" }),
    );
    await expect
      .element(page.getByRole("button", { name: "Connect a computer" }))
      .toBeInTheDocument();
    expect(page.getByRole("button", { name: "Resume", exact: true }).elements()).toHaveLength(0);
  });
});
