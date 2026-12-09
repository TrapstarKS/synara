import "../../index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  listExternalMcpPushDestinations: vi.fn(),
  listExternalMcpIntegrations: vi.fn(),
  createExternalMcpPushDestination: vi.fn(),
  rotateExternalMcpPushDestinationSecret: vi.fn(),
  removeExternalMcpPushDestination: vi.fn(),
  readExternalMcpPushDeliveryStatus: vi.fn(),
  getShellSnapshot: vi.fn(),
}));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    server: {
      listExternalMcpPushDestinations: harness.listExternalMcpPushDestinations,
      listExternalMcpIntegrations: harness.listExternalMcpIntegrations,
      createExternalMcpPushDestination: harness.createExternalMcpPushDestination,
      rotateExternalMcpPushDestinationSecret: harness.rotateExternalMcpPushDestinationSecret,
      removeExternalMcpPushDestination: harness.removeExternalMcpPushDestination,
      readExternalMcpPushDeliveryStatus: harness.readExternalMcpPushDeliveryStatus,
    },
    orchestration: { getShellSnapshot: harness.getShellSnapshot },
  }),
}));

import { HostedBotsDestinations } from "./HostedBotsDestinations";

// Fake credentials only; they must never appear in the rendered page after saving.
const FAKE_URL = "https://workspace.example/hooks/fake-push";
const FAKE_SECRET = "fake-signing-secret-0123456789";
const HTTP_REFUSED = "The push URL must be https and on the hosted workspace host.";
const NOW = "2026-12-09T08:00:00.000Z";

const integration = {
  integrationId: "i1",
  name: "Lodi bot",
  audience: "synara-external-mcp",
  capabilities: ["projects:read"],
  projectScope: "selected",
  allowedProjects: [{ projectId: "p1", title: "Synara" }],
  createdAt: NOW,
  expiresAt: "2099-01-01T00:00:00.000Z",
  lastUsedAt: null,
  pairedAt: NOW,
  revokedAt: null,
  rateLimitPerMinute: 60,
  concurrencyLimit: 2,
  clientKind: "generic",
  stdio: { command: "synara", args: [] },
};

function destination(status: "active" | "needs-reconfigure" = "active") {
  return {
    destinationId: "d1",
    integrationId: "i1",
    projectIds: ["p1"],
    originFilter: "own-threads",
    status,
    bindingId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function deliveryStatus(status: "active" | "needs-reconfigure" = "active") {
  return {
    destinationId: "d1",
    status,
    counts: { pending: 1, sending: 0, received: 2, done: 3, failed: 0, canceled: 0, expired: 0 },
    lastDeliveredAt: NOW,
    oldestPendingAt: NOW,
  };
}

let stored: ReturnType<typeof destination>[] = [];
let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedBotsDestinations />
    </QueryClientProvider>,
  );
}

async function fillCreateDialog(url: string) {
  await page.getByRole("button", { name: "Add destination" }).click();
  await page.getByRole("checkbox").click();
  await page.getByLabelText("Webhook address (HTTPS)").fill(url);
  await page.getByLabelText("Signing secret").fill(FAKE_SECRET);
}

describe("HostedBotsDestinations", () => {
  beforeEach(() => {
    stored = [];
    harness.listExternalMcpPushDestinations.mockReset();
    harness.listExternalMcpPushDestinations.mockImplementation(async () => stored);
    harness.listExternalMcpIntegrations.mockReset();
    harness.listExternalMcpIntegrations.mockResolvedValue([integration]);
    harness.readExternalMcpPushDeliveryStatus.mockReset();
    harness.readExternalMcpPushDeliveryStatus.mockImplementation(async () =>
      deliveryStatus(stored[0]?.status),
    );
    harness.getShellSnapshot.mockReset();
    harness.getShellSnapshot.mockResolvedValue({ projects: [] });
    harness.createExternalMcpPushDestination.mockReset();
    harness.createExternalMcpPushDestination.mockImplementation(async () => {
      stored = [destination()];
      return stored[0];
    });
    harness.rotateExternalMcpPushDestinationSecret.mockReset();
    harness.rotateExternalMcpPushDestinationSecret.mockImplementation(async () => {
      stored = [destination("active")];
      return stored[0];
    });
    harness.removeExternalMcpPushDestination.mockReset();
    harness.removeExternalMcpPushDestination.mockImplementation(async () => {
      stored = [];
      return { removed: true };
    });
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  it("segredo não reaparece: saving never shows the URL or secret again", async () => {
    await mount();
    await expect.element(page.getByText("No event destinations yet.")).toBeVisible();
    await fillCreateDialog(FAKE_URL);
    await page.getByRole("button", { name: "Save destination" }).click();

    expect(harness.createExternalMcpPushDestination).toHaveBeenCalledWith({
      integrationId: "i1",
      projectIds: ["p1"],
      url: FAKE_URL,
      secret: FAKE_SECRET,
    });
    const row = page.getByRole("listitem", { name: "Lodi bot" });
    await expect.element(row).toBeVisible();
    await expect.element(row).toHaveTextContent("Synara");
    await expect.element(row).toHaveTextContent("1 pending · 5 delivered · 0 failed");
    expect(document.body.textContent).not.toContain(FAKE_URL);
    expect(document.body.textContent).not.toContain(FAKE_SECRET);

    // Reopening the dialog starts empty: the local credential state was dropped on close.
    await page.getByRole("button", { name: "Add destination" }).click();
    await expect.element(page.getByLabelText("Webhook address (HTTPS)")).toHaveValue("");
    await expect.element(page.getByLabelText("Signing secret")).toHaveValue("");
    const values = [...document.querySelectorAll("input")].map((input) => input.value);
    expect(values).not.toContain(FAKE_URL);
    expect(values).not.toContain(FAKE_SECRET);
  });

  it("http recusado: shows the server's refusal and keeps the list empty", async () => {
    harness.createExternalMcpPushDestination.mockRejectedValue(new Error(HTTP_REFUSED));
    await mount();
    await fillCreateDialog("http://workspace.example/hooks/fake-push");
    await page.getByRole("button", { name: "Save destination" }).click();

    await expect.element(page.getByRole("alert")).toHaveTextContent(HTTP_REFUSED);
    expect(stored).toEqual([]);
  });

  it("revogar: confirming removes the destination from the list", async () => {
    stored = [destination()];
    await mount();
    const row = page.getByRole("listitem", { name: "Lodi bot" });
    await expect.element(row).toBeVisible();
    await row.getByRole("button", { name: "Revoke" }).click();
    await expect.element(page.getByText("Revoke this destination?")).toBeVisible();
    await page.getByRole("alertdialog").getByRole("button", { name: "Revoke" }).click();

    expect(harness.removeExternalMcpPushDestination).toHaveBeenCalledWith({ destinationId: "d1" });
    await expect.element(page.getByText("No event destinations yet.")).toBeVisible();
  });

  it("needs-reconfigure offers rotation, which sends only the new secret", async () => {
    stored = [destination("needs-reconfigure")];
    await mount();
    const row = page.getByRole("listitem", { name: "Lodi bot" });
    await expect.element(row).toHaveTextContent("Needs reconfiguring");
    await row.getByRole("button", { name: "Rotate secret" }).click();
    await page.getByLabelText("Signing secret").fill(FAKE_SECRET);
    await page.getByRole("dialog").getByRole("button", { name: "Rotate secret" }).click();

    expect(harness.rotateExternalMcpPushDestinationSecret).toHaveBeenCalledWith({
      destinationId: "d1",
      secret: FAKE_SECRET,
    });
    await expect.element(row).toHaveTextContent("Active");
    expect(document.body.textContent).not.toContain(FAKE_SECRET);
  });
});
