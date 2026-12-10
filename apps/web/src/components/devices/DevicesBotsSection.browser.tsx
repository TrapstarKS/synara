import "../../index.css";

import type {
  DesktopBridge,
  DesktopHostedWorkspaceBotMoveResult,
  DesktopHostedWorkspaceBotsState,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { DevicesBotsSection } from "./DevicesBotsSection";

const MAC = "cccccccc-2222-4333-8444-555555555555";
const PC = "dddddddd-2222-4333-8444-555555555555";
const ADA = "aaaaaaaa-2222-4333-8444-555555555555";

function ready(workMachineId: string | null): DesktopHostedWorkspaceBotsState {
  return {
    status: "ready",
    agents: [{ id: ADA, name: "Ada", handle: "ada", machineId: MAC, workMachineId }],
    machines: [
      { id: MAC, name: "MacBook", online: true, hostname: "MacBook.local" },
      { id: PC, name: "Office PC", online: false, hostname: null },
    ],
    synaraConnectors: [{ label: "Synara · macbook.local", status: "active" }],
  };
}

const api = {
  list: vi.fn<() => Promise<DesktopHostedWorkspaceBotsState>>(),
  move: vi.fn<
    (input: { agentId: string; machineId: string }) => Promise<DesktopHostedWorkspaceBotMoveResult>
  >(),
};
const previousBridge = window.desktopBridge;
let mounted: Awaited<ReturnType<typeof render>> | null = null;

async function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={queryClient}>
      <DevicesBotsSection />
    </QueryClientProvider>,
  );
}

describe("DevicesBotsSection", () => {
  beforeEach(() => {
    api.list.mockReset().mockResolvedValue(ready(null));
    api.move.mockReset().mockResolvedValue({ status: "moved" });
    window.desktopBridge = { hostedWorkspace: { bots: api } } as unknown as DesktopBridge;
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    if (previousBridge) window.desktopBridge = previousBridge;
    else delete window.desktopBridge;
  });

  it("shows each bot's work computer and marks the one with an active Synara connector", async () => {
    await mount();
    await expect.element(page.getByText("Ada", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("@ada · Works on MacBook · Synara connected"))
      .toBeVisible();
  });

  it("moves a bot's work to another computer and reloads the list", async () => {
    await mount();
    await page.getByRole("button", { name: "Computer for Ada" }).click();
    await expect.element(page.getByRole("menuitemradio", { name: /MacBook/ })).toBeChecked();
    api.list.mockResolvedValue(ready(PC));
    await page.getByRole("menuitemradio", { name: "Office PC · offline" }).click();
    expect(api.move).toHaveBeenCalledExactlyOnceWith({ agentId: ADA, machineId: PC });
    await expect.element(page.getByText("@ada · Works on Office PC")).toBeVisible();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it("explains a refused move", async () => {
    api.move.mockResolvedValue({ status: "forbidden" });
    await mount();
    await page.getByRole("button", { name: "Computer for Ada" }).click();
    await page.getByRole("menuitemradio", { name: "Office PC · offline" }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        "Only a workspace admin, or the bot's owner who paired that computer, can move this bot there.",
      );
  });

  it("shows a read-only state when signed out of agentes.chat", async () => {
    api.list.mockResolvedValue({ status: "unavailable", reason: "signed-out" });
    await mount();
    await expect
      .element(page.getByText("Sign in to agentes.chat inside Synara to see and move your bots."))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Computer for Ada" }))
      .not.toBeInTheDocument();
  });

  it("explains the section outside the desktop app", async () => {
    delete window.desktopBridge;
    await mount();
    await expect.element(page.getByText(/appear here in the Synara desktop app/)).toBeVisible();
    expect(api.list).not.toHaveBeenCalled();
  });
});
