import "../../index.css";
import type { HostedBotsTask } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ openExternal: vi.fn(async (_url: string) => {}) }));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ shell: { openExternal: harness.openExternal } }),
}));

import { HostedBotsBoard } from "./HostedBotsBoard";

const LINK = "https://workspace.example/org/acme/tasks/t1";

const tasks: HostedBotsTask[] = [
  {
    id: "t3",
    agentId: null,
    agentName: "Lodi",
    title: "Ship the release",
    status: "done",
    url: null,
    createdAt: null,
    updatedAt: null,
  },
  {
    id: "t1",
    agentId: "lodi",
    agentName: "Lodi",
    title: "<b>Approve</b> deploy",
    status: "waiting_approval",
    url: LINK,
    createdAt: null,
    updatedAt: null,
  },
  {
    id: "t2",
    agentId: null,
    agentName: "Radar",
    title: "Scan the news",
    status: "still_running",
    url: null,
    createdAt: null,
    updatedAt: null,
  },
];

let mounted: { unmount(): void | Promise<void> } | null = null;

describe("HostedBotsBoard", () => {
  beforeEach(() => {
    harness.openExternal.mockReset();
    harness.openExternal.mockImplementation(async () => {});
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  it("shows the sections in order and leaves empty ones out", async () => {
    mounted = await render(<HostedBotsBoard tasks={tasks} />);
    await expect.element(page.getByRole("region", { name: "Needs you" })).toBeVisible();
    const keys = [...document.querySelectorAll("[data-section]")].map((node) =>
      node.getAttribute("data-section"),
    );
    expect(keys).toEqual(["needs", "running", "done"]);
    expect(page.getByRole("region", { name: "Waiting" }).elements()).toHaveLength(0);
    // Workspace text stays plain text.
    await expect.element(page.getByText("<b>Approve</b> deploy")).toBeVisible();
    expect(document.querySelector("[data-slot='hosted-bots-board'] b")).toBeNull();
  });

  it("opens the task link outside the app, only when there is one", async () => {
    mounted = await render(<HostedBotsBoard tasks={tasks} />);
    const open = page.getByRole("button", { name: /in agentes\.chat/ });
    await expect.element(open).toBeVisible();
    expect(open.elements()).toHaveLength(1);
    await open.click();
    expect(harness.openExternal).toHaveBeenCalledWith(LINK);
  });

  it("shows the empty text without tasks", async () => {
    mounted = await render(<HostedBotsBoard tasks={[]} />);
    await expect.element(page.getByText("Nothing here yet.")).toBeVisible();
  });
});
