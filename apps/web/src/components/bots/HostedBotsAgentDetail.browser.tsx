import "../../index.css";
import type { HostedBotsAgent, HostedBotsTask } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ shell: { openExternal: harness.openExternal } }),
}));

import { HostedBotsAgentDetail } from "./HostedBotsAgentDetail";

const agent: HostedBotsAgent = {
  id: "ana",
  name: "Ana",
  handle: "ana",
  role: "Release bot",
  canMessage: true,
};

const task = (
  id: string,
  agentId: string,
  title: string,
  status: HostedBotsTask["status"],
  url: string | null = null,
): HostedBotsTask => ({
  id,
  agentId,
  agentName: agentId,
  title,
  status,
  url,
  createdAt: null,
  updatedAt: null,
});

const tasks = [
  task("t1", "ana", "Ship build", "still_running"),
  task("t2", "ana", "Approve deploy", "waiting_approval", "https://workspace.example/t/2"),
  task("t3", "ana", "Fix flaky test", "done"),
  task("t4", "bia", "Someone else's job", "still_running"),
];

let mounted: { unmount(): void | Promise<void> } | null = null;

function section(key: string): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-section='${key}']`)!;
}

describe("HostedBotsAgentDetail", () => {
  beforeEach(() => {
    harness.openExternal.mockReset();
    harness.openExternal.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  it("shows the agent's work now and recent work, and links needs-you items out", async () => {
    mounted = await render(<HostedBotsAgentDetail agent={agent} tasks={tasks} />);
    await expect.element(page.getByRole("region", { name: "Ana" })).toBeVisible();
    expect(section("now").textContent).toContain("Ship build");
    expect(section("recent").textContent).toContain("Fix flaky test");
    expect(section("needs").textContent).toContain("Approve deploy");
    expect(document.body.textContent).not.toContain("Someone else's job");
    // Needs you only links out: no approve control in Synara.
    expect(page.getByRole("button", { name: /approve$/i }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "Open Approve deploy in agentes.chat" }).click();
    expect(harness.openExternal).toHaveBeenCalledWith("https://workspace.example/t/2");
    // Routines and Presence say the MCP cannot provide them.
    await page.getByRole("button", { name: "Routines" }).click();
    await expect.element(page.getByText("Not available over MCP.").first()).toBeVisible();
  });

  it("shows Linked projects only when the section body is supplied", async () => {
    mounted = await render(<HostedBotsAgentDetail agent={agent} tasks={tasks} />);
    await expect.element(page.getByRole("region", { name: "Ana" })).toBeVisible();
    expect(section("projects")).toBeNull();
    await mounted.unmount();
    mounted = await render(
      <HostedBotsAgentDetail agent={agent} tasks={tasks} projectLinks={<p>ABC link</p>} />,
    );
    await expect.element(page.getByRole("button", { name: "Linked projects" })).toBeVisible();
    expect(section("projects").textContent).toContain("ABC link");
  });

  it("offers extra tabs only when a panel is supplied", async () => {
    mounted = await render(
      <HostedBotsAgentDetail
        agent={agent}
        tasks={tasks}
        tabs={[{ key: "conversations", label: "Conversations", panel: <p>Chat log</p> }]}
      />,
    );
    await page.getByRole("tab", { name: "Conversations" }).click();
    await expect.element(page.getByText("Chat log")).toBeVisible();
    expect(section("now")).toBeNull();
    await page.getByRole("tab", { name: "Overview" }).click();
    await expect.element(page.getByText("Ship build")).toBeInTheDocument();
  });

  it("collapses sections with the shared disclosure motion and no animation under reduced motion", async () => {
    const protocol = cdp() as {
      send(
        method: "Emulation.setEmulatedMedia",
        params: { features: { name: string; value: string }[] },
      ): Promise<void>;
    };
    await protocol.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      mounted = await render(<HostedBotsAgentDetail agent={agent} tasks={tasks} />);
      const panel = section("now").querySelector<HTMLElement>("[data-slot='collapsible-panel']")!;
      expect(panel.className).toContain("motion-reduce:transition-none");
      await page.getByRole("button", { name: /Working now/ }).click();
      expect(panel.getAnimations()).toHaveLength(0);
      expect(getComputedStyle(panel).transitionProperty).toBe("none");
      await expect
        .poll(() => section("now").querySelector("[data-slot='collapsible-panel']"))
        .toBeNull();
    } finally {
      await protocol.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });
});
