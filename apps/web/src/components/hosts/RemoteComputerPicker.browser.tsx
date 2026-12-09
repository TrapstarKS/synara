import "../../index.css";
import type { PeersStreamEvent, RemoteComputerDirectory } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  proxied: false,
  list: vi.fn(),
  open: vi.fn(),
  prepare: vi.fn(),
  toast: vi.fn(),
  peerListeners: new Set<(event: PeersStreamEvent | null) => void>(),
}));
vi.mock("~/nativeApi", async (original) => ({
  ...(await original<typeof import("~/nativeApi")>()),
  readNativeApi: () => ({
    peers: {
      onStateChange: (listener: (event: PeersStreamEvent | null) => void) => {
        fixture.peerListeners.add(listener);
        return () => fixture.peerListeners.delete(listener);
      },
    },
  }),
}));
vi.mock("~/lib/hosts/remoteComputers", async (original) => ({
  ...(await original<typeof import("~/lib/hosts/remoteComputers")>()),
  isRemoteComputerPage: () => fixture.proxied,
  fetchRemoteComputers: (...args: unknown[]) => fixture.list(...args),
}));
vi.mock("~/lib/hosts/remoteComputerNavigation", () => ({
  prepareRemoteComputerNavigation: fixture.prepare,
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: fixture.toast },
}));
vi.mock("~/hooks/useHandleNewChat", () => ({ useHandleNewChat: () => ({}) }));

import { RemoteComputerPicker } from "./RemoteComputerPicker";

const directory: RemoteComputerDirectory = {
  host: "local",
  hosts: [
    { id: "local", name: "Work Mac", os: "macOS", online: true },
    { id: "offline", name: "Sleeping PC", os: "Windows", online: false },
    { id: "remote", name: "Build Linux", os: "Linux", online: true },
  ],
};
let queryClient: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  fixture.proxied = false;
  fixture.peerListeners.clear();
  fixture.list.mockResolvedValue(directory);
  fixture.open.mockResolvedValue(undefined);
  fixture.prepare.mockResolvedValue(true);
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { getRemoteComputers: fixture.list, openRemoteComputers: fixture.open },
  });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  queryClient.clear();
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
});

async function renderPicker() {
  return render(
    <QueryClientProvider client={queryClient}>
      <RemoteComputerPicker />
    </QueryClientProvider>,
  );
}

it("shows the selected computer and prevents selecting offline choices with the keyboard", async () => {
  await renderPicker();
  await page.getByRole("button", { name: "Computer: Work Mac" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: /Work Mac/ }))
    .toHaveAttribute("aria-current", "true");
  await expect
    .element(page.getByRole("menuitem", { name: /Sleeping PC/ }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitem", { name: /Work Mac/ })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitem", { name: /Sleeping PC/ })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(fixture.open).not.toHaveBeenCalled();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitem", { name: /Build Linux/ })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => fixture.open.mock.calls).toEqual([[{ computerId: "remote" }]]);
  expect(fixture.prepare).not.toHaveBeenCalled();
});

it("does not open another window when the selected computer is chosen", async () => {
  await renderPicker();
  await page.getByRole("button", { name: "Computer: Work Mac" }).click();
  await page.getByRole("menuitem", { name: /Work Mac/ }).click();
  expect(fixture.open).not.toHaveBeenCalled();
});

it("hides the picker for a local-only installation", async () => {
  fixture.list.mockResolvedValue({ host: "local", hosts: [directory.hosts[0]] });
  const result = await renderPicker();
  await expect.poll(() => fixture.list.mock.calls.length).toBe(1);
  await expect.element(result.container).toHaveTextContent("");
});

it("reports a failed switch while keeping the current computer selected", async () => {
  fixture.open.mockRejectedValue(new Error("Connection unavailable"));
  await renderPicker();
  await page.getByRole("button", { name: "Computer: Work Mac" }).click();
  await page.getByRole("menuitem", { name: /Build Linux/ }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("Could not switch computers.");
  await expect.element(page.getByRole("button", { name: "Computer: Work Mac" })).toBeVisible();
});

it("shows proxy loading and lets the user retry a directory failure", async () => {
  fixture.proxied = true;
  fixture.list.mockRejectedValue(new Error("Offline"));
  await renderPicker();
  await expect.element(page.getByRole("status")).toHaveTextContent("Loading computers…");
  await expect.element(page.getByRole("alert")).toHaveTextContent("Could not refresh computers.");
  fixture.list.mockResolvedValue(directory);
  await page.getByRole("button", { name: "Retry" }).click();
  await expect.element(page.getByRole("button", { name: "Computer: Work Mac" })).toBeVisible();
});

it("blocks a proxy switch when editor drafts cannot be saved", async () => {
  fixture.proxied = true;
  fixture.prepare.mockResolvedValue(false);
  await renderPicker();
  await page.getByRole("button", { name: "Computer: Work Mac" }).click();
  await page.getByRole("menuitem", { name: /Build Linux/ }).click();
  await expect.poll(() => fixture.toast.mock.calls.length).toBe(1);
  expect(fixture.toast.mock.calls[0]?.[0]).toMatchObject({
    type: "error",
    title: "Could not save editor changes",
  });
  expect(fixture.open).not.toHaveBeenCalled();
  await expect.element(page.getByRole("button", { name: "Computer: Work Mac" })).toBeVisible();
});

it("renders the computer menu in a narrow sidebar with sanitized fixtures", async () => {
  await page.viewport(440, 460);
  const sidebar = (showPicker: boolean) => (
    <QueryClientProvider client={queryClient}>
      <div className="h-screen w-72 bg-background text-foreground">
        {showPicker ? <RemoteComputerPicker /> : null}
        <p className="px-3 py-3 text-ui-sm text-muted-foreground">Projects</p>
        <p className="px-3 text-ui">Example project</p>
      </div>
    </QueryClientProvider>
  );
  const mounted = await render(sidebar(false));
  await page.screenshot({ path: "./__screenshots__/remote-computer-picker-before.png" });
  await mounted.rerender(sidebar(true));
  await expect.element(page.getByRole("button", { name: "Computer: Work Mac" })).toBeVisible();
  await page.screenshot({ path: "./__screenshots__/remote-computer-picker-after.png" });
  await page.getByRole("button", { name: "Computer: Work Mac" }).click();
  await expect.element(page.getByRole("menuitem", { name: /Build Linux/ })).toBeVisible();
  await page.screenshot({ path: "./__screenshots__/remote-computer-picker.png" });
});

it("polling runs only while the stream is down", async () => {
  await renderPicker();
  await expect.element(page.getByRole("button", { name: "Computer: Work Mac" })).toBeVisible();
  const pollInterval = () =>
    queryClient.getQueryCache().find({ queryKey: ["remote-computers", "desktop"] })?.observers[0]
      ?.options.refetchInterval;
  expect(pollInterval()).toBe(10_000);
  expect(fixture.peerListeners.size).toBe(1);

  const emit = (event: PeersStreamEvent | null) => {
    for (const listener of fixture.peerListeners) listener(event);
  };
  const callsBefore = fixture.list.mock.calls.length;
  emit({ type: "snapshot", cursor: "epoch:1", peers: [] });
  await expect.poll(pollInterval).toBe(false);
  await expect.poll(() => fixture.list.mock.calls.length).toBe(callsBefore + 1);

  emit({ type: "resumed", cursor: "epoch:1" });
  expect(fixture.list.mock.calls.length).toBe(callsBefore + 1);

  emit(null);
  await expect.poll(pollInterval).toBe(10_000);
});
