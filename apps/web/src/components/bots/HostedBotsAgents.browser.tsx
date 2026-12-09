import "../../index.css";
import type { HostedBotsAgent, HostedBotsChannel, HostedBotsTask } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ shell: { openExternal: harness.openExternal } }),
}));

import { HostedBotsAgents, HostedBotsChannels } from "./HostedBotsAgents";

const agent = (id: string, name: string): HostedBotsAgent => ({
  id,
  name,
  handle: id,
  role: "",
  canMessage: true,
});
const task = (id: string, agentId: string, status: HostedBotsTask["status"]): HostedBotsTask => ({
  id,
  agentId,
  agentName: agentId,
  title: "Work",
  status,
  url: null,
  createdAt: null,
  updatedAt: null,
});

const agents = [agent("ana", "Ana"), agent("bia", "Bia"), agent("caio", "Caio")];
const tasks = [
  task("t1", "ana", "still_running"),
  task("t2", "ana", "waiting_approval"),
  task("t3", "bia", "still_running"),
  task("t4", "caio", "done"),
];
const channels: HostedBotsChannel[] = [
  { id: "c1", name: "general", member: true, url: "https://workspace.example/org/x/c/general" },
  { id: "c2", name: "private", member: false, url: null },
];

let mounted: { unmount(): void | Promise<void> } | null = null;

describe("HostedBotsAgents", () => {
  beforeEach(() => {
    harness.openExternal.mockReset();
    harness.openExternal.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  it("shows the state derived from each agent's tasks", async () => {
    mounted = await render(
      <HostedBotsAgents
        agents={agents}
        tasks={tasks}
        selectedAgentId={null}
        onSelectAgent={() => {}}
      />,
    );
    await expect.element(page.getByRole("button", { name: /Ana/ })).toHaveTextContent("Needs you");
    await expect.element(page.getByRole("button", { name: /Bia/ })).toHaveTextContent("Working");
    await expect.element(page.getByRole("button", { name: /Caio/ })).toHaveTextContent("Idle");
  });

  it("selects an agent for the detail and clears it on a second click", async () => {
    const onSelectAgent = vi.fn();
    mounted = await render(
      <HostedBotsAgents
        agents={agents}
        tasks={tasks}
        selectedAgentId="bia"
        onSelectAgent={onSelectAgent}
      />,
    );
    await expect
      .element(page.getByRole("button", { name: /Bia/ }))
      .toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: /Ana/ }).click();
    expect(onSelectAgent).toHaveBeenLastCalledWith("ana");
    await page.getByRole("button", { name: /Bia/ }).click();
    expect(onSelectAgent).toHaveBeenLastCalledWith(null);
  });

  it("lists channels and opens them outside the app", async () => {
    mounted = await render(<HostedBotsChannels channels={channels} />);
    await expect.element(page.getByRole("button", { name: "#private" })).toBeDisabled();
    await page.getByRole("button", { name: "#general" }).click();
    expect(harness.openExternal).toHaveBeenCalledWith("https://workspace.example/org/x/c/general");
  });
});
