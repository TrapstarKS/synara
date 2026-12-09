import "../../index.css";
import type { HostedBotsTask } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string) => {}),
  copy: vi.fn((_value: string, _labels: unknown) => {}),
}));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ shell: { openExternal: harness.openExternal } }),
}));

vi.mock("~/hooks/useCopyToClipboard", () => ({
  useCopyWithToasts: () => harness.copy,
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
    harness.copy.mockReset();
    harness.copy.mockImplementation(() => {});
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

  it("menu only with 2+ actions: a row with one action shows it as a plain button", async () => {
    mounted = await render(<HostedBotsBoard tasks={tasks} />);
    // Only the linked task has 2+ actions, so it is the only row with a menu.
    const menus = page.getByRole("button", { name: /^Actions for / });
    await expect.element(menus).toBeVisible();
    expect(menus.elements()).toHaveLength(1);
    await expect
      .element(page.getByRole("button", { name: "Actions for <b>Approve</b> deploy" }))
      .toBeVisible();
    // Tasks without a link keep their one action (copy ID) as a plain button, no menu.
    const copyButtons = page.getByRole("button", { name: /^Copy the task ID of / });
    expect(copyButtons.elements()).toHaveLength(2);
    expect(page.getByRole("button", { name: "Actions for Scan the news" }).elements()).toHaveLength(
      0,
    );
    await page.getByRole("button", { name: "Copy the task ID of Scan the news" }).click();
    expect(harness.copy).toHaveBeenCalledWith("t2", expect.anything());
  });

  it("opens the task link outside the app from the menu", async () => {
    mounted = await render(<HostedBotsBoard tasks={tasks} />);
    await page.getByRole("button", { name: "Actions for <b>Approve</b> deploy" }).click();
    await page.getByRole("menuitem", { name: "Open in agentes.chat" }).click();
    expect(harness.openExternal).toHaveBeenCalledWith(LINK);
  });

  it("keeps the copy variants in a submenu", async () => {
    mounted = await render(<HostedBotsBoard tasks={tasks} />);
    await page.getByRole("button", { name: "Actions for <b>Approve</b> deploy" }).click();
    // The variants are not top-level rows.
    expect(page.getByRole("menuitem", { name: "Link" }).elements()).toHaveLength(0);
    await page.getByRole("menuitem", { name: "Copy" }).click();
    await page.getByRole("menuitem", { name: "Link" }).click();
    expect(harness.copy).toHaveBeenCalledWith(LINK, expect.anything());
  });

  it("shows the empty text without tasks", async () => {
    mounted = await render(<HostedBotsBoard tasks={[]} />);
    await expect.element(page.getByText("Nothing here yet.")).toBeVisible();
  });
});
