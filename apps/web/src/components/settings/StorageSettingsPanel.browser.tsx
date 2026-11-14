import "../../index.css";

import type { ServerStorageUsageResult } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const api = vi.hoisted(() => ({
  getStorageUsage: vi.fn(),
  cleanupStorage: vi.fn(),
  listWorktrees: vi.fn(),
}));
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ server: api }),
  readNativeApi: () => ({ server: api }),
}));

import { StorageSettingsPanel } from "./StorageSettingsPanel";
import { WorktreesSettingsPanel } from "./ConversationStorageSettingsPanels";

const usage: ServerStorageUsageResult = {
  scanId: "scan-1",
  scannedAt: "2026-11-14T12:00:00.000Z",
  inactiveDays: 30,
  rootPath: "/home/me/.synara",
  totalBytes: 8_000_000,
  reclaimableBytes: 3_000_000,
  categories: [
    { id: "worktrees", totalBytes: 4_000_000, reclaimableBytes: 2_000_000, itemCount: 2 },
    { id: "conversations", totalBytes: 2_000_000, reclaimableBytes: 0, itemCount: 1 },
    { id: "logs", totalBytes: 1_000_000, reclaimableBytes: 1_000_000, itemCount: 1 },
    { id: "caches", totalBytes: 1_000_000, reclaimableBytes: 0, itemCount: 1 },
    { id: "snapshots", totalBytes: 0, reclaimableBytes: 0, itemCount: 0 },
    { id: "other", totalBytes: 0, reclaimableBytes: 0, itemCount: 0 },
  ],
  items: [
    {
      id: "old-tree",
      category: "worktrees",
      name: "Archived project",
      path: "/home/me/.synara/worktrees/old",
      bytes: 2_000_000,
      lastModifiedAt: "2026-09-01T12:00:00.000Z",
      canDelete: true,
      reason: null,
    },
    {
      id: "active-tree",
      category: "worktrees",
      name: "Active project",
      path: "/home/me/.synara/worktrees/active",
      bytes: 2_000_000,
      lastModifiedAt: "2026-11-14T12:00:00.000Z",
      canDelete: false,
      reason: "active",
    },
    {
      id: "old-log",
      category: "logs",
      name: "server.log.3",
      path: "/home/me/.synara/userdata/logs/server.log.3",
      bytes: 1_000_000,
      lastModifiedAt: "2026-09-01T12:00:00.000Z",
      canDelete: true,
      reason: null,
    },
  ],
  truncated: false,
};

const clients: QueryClient[] = [];
const originalTheme = document.documentElement.className;

beforeEach(() => {
  document.documentElement.classList.add("dark");
  api.getStorageUsage
    .mockReset()
    .mockImplementation(async (input) => ({ ...usage, inactiveDays: input.inactiveDays }));
  api.cleanupStorage
    .mockReset()
    .mockResolvedValue({ deletedIds: ["old-tree"], skippedIds: [], freedBytes: 2_000_000 });
  api.listWorktrees.mockReset();
});

afterEach(() => {
  clients.splice(0).forEach((client) => client.clear());
  document.body.innerHTML = "";
  document.documentElement.className = originalTheme;
});

async function mount(active = true, includeInactiveWorktrees = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <div className="dark bg-background p-6 text-foreground">
        <StorageSettingsPanel active={active} />
        {includeInactiveWorktrees ? <WorktreesSettingsPanel active={false} /> : null}
      </div>
    </QueryClientProvider>,
  );
}

it("does not scan while another settings section is selected", async () => {
  await mount(false);
  expect(api.getStorageUsage).not.toHaveBeenCalled();
  expect(api.cleanupStorage).not.toHaveBeenCalled();
  expect(api.listWorktrees).not.toHaveBeenCalled();
});

it("does not prune worktrees from an inactive sibling panel while viewing or cleaning storage", async () => {
  await mount(true, true);
  await expect.element(page.getByRole("button", { name: "Free up space…" })).toBeEnabled();
  expect(api.getStorageUsage).toHaveBeenCalledOnce();
  expect(api.listWorktrees).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Free up space…" }).click();
  await page.getByRole("checkbox", { name: "I understand this cleanup cannot be undone." }).click();
  await page.getByRole("button", { name: "Remove 2 items" }).click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(api.getStorageUsage).toHaveBeenCalledTimes(2));
  expect(api.listWorktrees).not.toHaveBeenCalled();
});

it("shows categorized storage and details without deleting on scan, refresh or age change", async () => {
  await page.viewport(900, 1000);
  await mount();
  await expect.element(page.getByRole("img", { name: "Disk usage by category" })).toBeVisible();
  await page.getByRole("button", { name: /^Worktrees/ }).click();
  await expect.element(page.getByText("In use — kept")).toBeVisible();
  await expect
    .element(page.getByText("Available to clean up", { exact: true }).first())
    .toBeVisible();
  await page.getByRole("radio", { name: "60 days" }).click();
  await vi.waitFor(() =>
    expect(api.getStorageUsage).toHaveBeenLastCalledWith({ inactiveDays: 60 }),
  );
  await expect.element(page.getByRole("button", { name: "Refresh" })).toBeEnabled();
  await page.getByRole("button", { name: "Refresh" }).click();
  await vi.waitFor(() => expect(api.getStorageUsage).toHaveBeenCalledTimes(3));
  expect(api.cleanupStorage).not.toHaveBeenCalled();
  expect(api.listWorktrees).not.toHaveBeenCalled();
  await page.screenshot({ path: "./__screenshots__/storage-settings.png" });
  await page.viewport(390, 844);
  await expect.element(page.getByRole("button", { name: "Free up space…" })).toBeVisible();
  await page.screenshot({ path: "./__screenshots__/storage-settings-mobile.png" });
  await page.viewport(320, 844);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
});

it("requires acknowledgement and removes only selected eligible IDs from the reviewed scan", async () => {
  await page.viewport(900, 1000);
  await mount();
  await expect.element(page.getByRole("button", { name: "Free up space…" })).toBeEnabled();
  await page.getByRole("button", { name: "Free up space…" }).click();
  const remove = page.getByRole("button", { name: "Remove 2 items" });
  await expect.element(remove).toBeDisabled();
  await vi.waitFor(() =>
    expect(page.getByRole("alertdialog").element().hasAttribute("data-starting-style")).toBe(false),
  );
  await vi.waitFor(() =>
    expect(getComputedStyle(page.getByRole("alertdialog").element()).opacity).toBe("1"),
  );
  await page.screenshot({ path: "./__screenshots__/storage-cleanup-review.png" });
  await page.viewport(320, 844);
  await vi.waitFor(() =>
    expect(getComputedStyle(page.getByRole("alertdialog").element()).opacity).toBe("1"),
  );
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  await page.screenshot({ path: "./__screenshots__/storage-cleanup-review-mobile.png" });
  await expect
    .element(page.getByRole("checkbox", { name: "Select /home/me/.synara/worktrees/active" }))
    .not.toBeInTheDocument();
  await page
    .getByRole("checkbox", { name: "Select /home/me/.synara/userdata/logs/server.log.3" })
    .click();
  await page.getByRole("checkbox", { name: "I understand this cleanup cannot be undone." }).click();
  await page.getByRole("button", { name: "Remove 1 item" }).click();
  await vi.waitFor(() =>
    expect(api.cleanupStorage).toHaveBeenCalledExactlyOnceWith({
      scanId: "scan-1",
      itemIds: ["old-tree"],
    }),
  );
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await expect.element(page.getByText(/Freed 1.9 MB/)).toBeVisible();
  expect(api.listWorktrees).not.toHaveBeenCalled();
});

it("keeps the reviewed selection open after a failed cleanup", async () => {
  api.cleanupStorage.mockRejectedValueOnce(new Error("The scan expired. Refresh and try again."));
  await mount();
  await expect.element(page.getByRole("button", { name: "Free up space…" })).toBeEnabled();
  await page.getByRole("button", { name: "Free up space…" }).click();
  await page.getByRole("checkbox", { name: "I understand this cleanup cannot be undone." }).click();
  await page.getByRole("button", { name: "Remove 2 items" }).click();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("The scan expired. Refresh and try again.");
  await expect
    .element(page.getByRole("checkbox", { name: "Select /home/me/.synara/worktrees/old" }))
    .toBeChecked();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
});
