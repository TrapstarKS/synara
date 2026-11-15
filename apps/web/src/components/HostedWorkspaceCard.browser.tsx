import "../index.css";

import { DEFAULT_SERVER_SETTINGS_VIEW } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string) => {}),
  updateSettings: vi.fn(),
  listMcpConnectors: vi.fn(async () => []),
}));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    shell: { openExternal: harness.openExternal },
    server: {
      updateSettings: harness.updateSettings,
      listMcpConnectors: harness.listMcpConnectors,
      getAuthSession: async () => ({ authenticated: true, role: "owner" }),
    },
  }),
}));

import { APP_SETTINGS_STORAGE_KEY } from "~/appSettingsStorage";
import { serverQueryKeys } from "~/lib/serverReactQuery";
import { HostedWorkspaceCard } from "./HostedWorkspaceCard";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";

let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount(options: { role?: "owner" | "client"; sharedUrl?: string } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  client.setQueryData(serverQueryKeys.settings(), {
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    ...(options.sharedUrl ? { hostedWorkspaceUrl: options.sharedUrl } : {}),
  });
  client.setQueryData(serverQueryKeys.authSession(), {
    authenticated: true,
    role: options.role ?? "owner",
  });
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedWorkspaceCard />
    </QueryClientProvider>,
  );
}

describe("HostedWorkspaceCard", () => {
  beforeEach(() => {
    localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
    localStorage.setItem("synara:server-settings-migrated:v1", "1");
    useHostedWorkspaceStore.getState().close();
    harness.openExternal.mockReset();
    harness.openExternal.mockResolvedValue(undefined);
    harness.updateSettings.mockReset();
    harness.updateSettings.mockImplementation(async (patch) => ({
      ...DEFAULT_SERVER_SETTINGS_VIEW,
      ...patch,
    }));
  });

  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
    localStorage.removeItem("synara:server-settings-migrated:v1");
  });

  it("saves and restores a validated local address and opens it externally", async () => {
    await mount();
    await page.getByRole("textbox", { name: "Workspace address" }).fill("http://workspace.example");
    await page.getByRole("button", { name: "Save address" }).click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Enter an HTTPS address");
    expect(harness.openExternal).not.toHaveBeenCalled();

    await page
      .getByRole("textbox", { name: "Workspace address" })
      .fill(" https://workspace.example/agents ");
    await page.getByRole("button", { name: "Save address" }).click();
    await expect.element(page.getByRole("button", { name: "Open in browser" })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!).hostedWorkspaceUrl).toBe(
      "https://workspace.example/agents",
    );
    await vi.waitFor(() =>
      expect(harness.updateSettings).toHaveBeenCalledWith({
        hostedWorkspaceUrl: "https://workspace.example",
      }),
    );

    await mounted?.unmount();
    await mount();
    await page.getByRole("button", { name: "Open in browser" }).click();
    expect(harness.openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://workspace.example/agents",
    );
    await expect
      .element(page.getByText(/Your account and permissions stay with the workspace/))
      .toBeInTheDocument();
  });

  it("cancels address edits and lets the user remove the saved address", async () => {
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ hostedWorkspaceUrl: "https://workspace.example/" }),
    );
    await mount();
    await page.getByRole("button", { name: "Change address" }).click();
    await page.getByRole("textbox", { name: "Workspace address" }).fill("https://other.example/");
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Open in browser" }).click();
    expect(harness.openExternal).toHaveBeenCalledExactlyOnceWith("https://workspace.example/");

    await page.getByRole("button", { name: "Change address" }).click();
    await page.getByRole("textbox", { name: "Workspace address" }).fill("");
    await page.getByRole("button", { name: "Save address" }).click();
    await expect.element(page.getByRole("textbox", { name: "Workspace address" })).toHaveValue("");
    expect(page.getByRole("button", { name: "Open in browser" }).elements()).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY)!).hostedWorkspaceUrl).toBe("");
  });

  it("reports an external browser failure", async () => {
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ hostedWorkspaceUrl: "https://workspace.example/" }),
    );
    harness.openExternal.mockRejectedValueOnce(new Error("Could not launch browser"));
    await mount();
    await page.getByRole("button", { name: "Open in browser" }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Could not open the workspace.");
    await expect.element(page.getByRole("button", { name: "Open in browser" })).toBeEnabled();
  });

  it("opens the shared workspace for a remote client with empty browser storage", async () => {
    await mount({ role: "client", sharedUrl: "https://workspace.example" });
    await expect
      .element(page.getByRole("button", { name: "Connect to Synara agents" }))
      .toBeDisabled();
    await page.getByRole("button", { name: "Open in browser" }).click();
    expect(harness.openExternal).toHaveBeenCalledExactlyOnceWith("https://workspace.example/");
    expect(page.getByRole("button", { name: "Change address" }).elements()).toHaveLength(0);
    expect(harness.updateSettings).not.toHaveBeenCalled();
  });
});
