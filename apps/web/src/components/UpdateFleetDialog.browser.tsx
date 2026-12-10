import "../index.css";

import type { MaintenanceInventory, MaintenanceInventoryProvider } from "@synara/contracts";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import type { FleetMachine, FleetPlan, FleetPlanRow } from "~/lib/updateFleet/plan";
import { UpdateFleetDialog } from "./UpdateFleetDialog";

// Fixtures only: the dialog reads appVersion and activeThreadCount from the inventory.
function machine(
  id: string,
  label: string,
  inventory: Partial<MaintenanceInventory> | null,
  reachability: FleetMachine["reachability"] = "online",
): FleetMachine {
  return inventory
    ? { id, label, reachability, inventory: inventory as MaintenanceInventory }
    : { id, label, reachability };
}

function provider(name: string, latestVersion: string): MaintenanceInventoryProvider {
  return {
    provider: name,
    instanceId: `${name}-1`,
    currentVersion: "0.1.0",
    latestVersion,
    oneClick: true,
  } as MaintenanceInventoryProvider;
}

function row(
  target: FleetMachine,
  options: Partial<Omit<FleetPlanRow, "machine">> = {},
): FleetPlanRow {
  const appTargetVersion =
    options.appTargetVersion === undefined ? "1.5.0" : options.appTargetVersion;
  return {
    machine: target,
    isLocal: options.isLocal ?? false,
    appTargetVersion,
    providers: options.providers ?? [],
    restarts: options.restarts ?? appTargetVersion !== null,
    restartsLast: options.restartsLast ?? false,
  };
}

function plan(rows: FleetPlanRow[], skipped: FleetPlan["skipped"] = []): FleetPlan {
  let restartingMachines = 0;
  let runningThreads = 0;
  let resumableThreads = 0;
  for (const entry of rows) {
    if (!entry.restarts) continue;
    restartingMachines += 1;
    const active = entry.machine.inventory?.activeThreadCount ?? 0;
    runningThreads += active;
    if (entry.machine.inventory?.continuesThreads) resumableThreads += active;
  }
  return {
    rows,
    skipped,
    restartingMachines,
    runningThreads,
    resumableThreads,
    providerUpdateCount: rows.reduce((sum, entry) => sum + entry.providers.length, 0),
  };
}

async function renderDialog(fleetPlan: FleetPlan, checkingMore = false, canUpdateNow = false) {
  const onUpdate = vi.fn();
  const onOpenChange = vi.fn();
  const screen = await render(
    <UpdateFleetDialog
      open
      onOpenChange={onOpenChange}
      plan={fleetPlan}
      checkingMore={checkingMore}
      onUpdate={onUpdate}
      canUpdateNow={canUpdateNow}
    />,
  );
  return { screen, onUpdate, onOpenChange };
}

describe("UpdateFleetDialog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("renders one computer with the singular title and no running threads", async () => {
    const local = machine("local", "MacBook", { appVersion: "1.4.0", activeThreadCount: 0 });
    const { screen, onUpdate } = await renderDialog(
      plan([row(local, { isLocal: true, restartsLast: true })]),
    );
    try {
      await expect.element(page.getByRole("dialog", { name: "Update 1 computer?" })).toBeVisible();
      await expect
        .element(page.getByTestId("update-fleet-subtitle"))
        .toHaveTextContent("Synara 1.5.0");
      const table = page.getByRole("table", { name: "Computers that will update" });
      await expect.element(table).toBeVisible();
      await expect
        .element(table.getByRole("rowheader", { name: /MacBook/ }))
        .toHaveTextContent("This computer");
      await expect.element(table.getByText("1.4.0 → 1.5.0")).toBeVisible();
      await expect.element(table.getByText("This app restarts last")).toBeVisible();
      await expect
        .element(page.getByTestId("update-fleet-footnote"))
        .toHaveTextContent("No threads are running");
      await expect.element(page.getByRole("button", { name: /skipped/ })).not.toBeInTheDocument();

      await page.getByRole("button", { name: "Update", exact: true }).click();
      expect(onUpdate).toHaveBeenCalledWith({ mode: "when-idle", plan: expect.anything() });
      // Not the owner: no "Update now".
      await expect.element(page.getByTestId("update-fleet-update-now")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("renders N computers with providers, running counts and checking more", async () => {
    const pc = machine("pc", "PC-4060", { appVersion: "1.4.0", activeThreadCount: 3 });
    const mini = machine("mini", "Mac mini", { appVersion: "1.5.0", activeThreadCount: 2 });
    const local = machine("local", "MacBook", { appVersion: "1.4.0", activeThreadCount: 1 });
    const { screen } = await renderDialog(
      plan([
        row(pc, { providers: [provider("codex", "0.2.0")] }),
        row(mini, { appTargetVersion: null, providers: [provider("claudeAgent", "2.0.0")] }),
        row(local, { isLocal: true, restartsLast: true }),
      ]),
      true,
    );
    try {
      await expect.element(page.getByRole("dialog", { name: "Update 3 computers?" })).toBeVisible();
      await expect
        .element(page.getByTestId("update-fleet-subtitle"))
        .toHaveTextContent("Synara 1.5.0 · 2 provider updates · Checking more…");
      const table = page.getByRole("table");
      expect(table.getByRole("row").all()).toHaveLength(4);
      await expect.element(table.getByText("3 running")).toBeVisible();
      await expect.element(table.getByText("1 running")).toBeVisible();
      // Mac mini only updates providers, so it does not restart and its threads keep running.
      await expect.element(table.getByText("Up to date")).toBeVisible();
      expect(table.getByText("2 running").all()).toHaveLength(0);
      await expect
        .element(page.getByTestId("update-fleet-footnote"))
        .toHaveTextContent("4 threads are running");
    } finally {
      await screen.unmount();
    }
  });

  it("collapses skipped machines and lists each reason when expanded", async () => {
    const local = machine("local", "MacBook", { appVersion: "1.4.0", activeThreadCount: 0 });
    const { screen } = await renderDialog(
      plan(
        [row(local, { isLocal: true, restartsLast: true })],
        [
          { machine: machine("vps", "Hub VPS", null, "hub-only"), reason: "hub-only" },
          { machine: machine("old", "Old laptop", null, "offline"), reason: "offline" },
          { machine: machine("beta", "Beta box", {}), reason: "other-channel" },
        ],
      ),
    );
    try {
      const toggle = page.getByRole("button", { name: "3 skipped" });
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      const list = document.getElementById(toggle.element().getAttribute("aria-controls") ?? "");
      // Closed: the shared disclosure region hides the list from assistive tech and focus.
      expect(list?.closest("[aria-hidden='true']")).not.toBeNull();

      await toggle.click();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      expect(list?.closest("[aria-hidden='true']")).toBeNull();
      await expect.element(page.getByText("Hub VPS")).toBeVisible();
      expect([...(list?.querySelectorAll("li") ?? [])].map((item) => item.textContent)).toEqual([
        "Hub VPS · No Synara, hub only",
        "Old laptop · Offline",
        "Beta box · Other channel",
      ]);
    } finally {
      await screen.unmount();
    }
  });

  it("says it is still checking, not nothing to update, before any row arrives", async () => {
    const { screen } = await renderDialog(plan([]), true);
    try {
      await expect.element(page.getByRole("dialog", { name: "Checking more…" })).toBeVisible();
      await expect.element(page.getByTestId("update-fleet-subtitle")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("disables Update when every machine is skipped and Cancel closes", async () => {
    const { screen, onOpenChange } = await renderDialog(
      plan([], [{ machine: machine("old", "Old laptop", null, "offline"), reason: "offline" }]),
    );
    try {
      await expect.element(page.getByRole("dialog", { name: "Nothing to update" })).toBeVisible();
      await expect.element(page.getByRole("table")).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Update", exact: true }))
        .toBeDisabled();
      await page.getByRole("button", { name: "Cancel" }).click();
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      await screen.unmount();
    }
  });

  it("offers the owner Update now with the interrupt and resume counts", async () => {
    const pc = machine("pc", "PC-4060", {
      appVersion: "1.4.0",
      activeThreadCount: 3,
      continuesThreads: true,
    });
    const local = machine("local", "MacBook", { appVersion: "1.4.0", activeThreadCount: 1 });
    const fleetPlan = plan([row(pc), row(local, { isLocal: true, restartsLast: true })]);
    const { screen, onUpdate } = await renderDialog(fleetPlan, false, true);
    try {
      const now = page.getByTestId("update-fleet-update-now");
      await expect.element(now).toHaveTextContent("Update now (interrupts 4, 3 resume)");
      await now.click();
      expect(onUpdate).toHaveBeenCalledWith({ mode: "now", plan: fleetPlan });
    } finally {
      await screen.unmount();
    }
  });

  it("leaves an unchecked machine out of the plan and the counts", async () => {
    const pc = machine("pc", "PC-4060", { appVersion: "1.4.0", activeThreadCount: 3 });
    const local = machine("local", "MacBook", { appVersion: "1.4.0", activeThreadCount: 0 });
    const { screen, onUpdate } = await renderDialog(
      plan([row(pc), row(local, { isLocal: true, restartsLast: true })]),
      false,
      true,
    );
    try {
      await expect.element(page.getByRole("dialog", { name: "Update 2 computers?" })).toBeVisible();
      await page.getByRole("checkbox", { name: "Update PC-4060" }).click();
      await expect.element(page.getByRole("dialog", { name: "Update 1 computer?" })).toBeVisible();
      await expect
        .element(page.getByTestId("update-fleet-footnote"))
        .toHaveTextContent("No threads are running");
      await expect
        .element(page.getByTestId("update-fleet-update-now"))
        .toHaveTextContent("Update now");
      await page.getByRole("button", { name: "Update", exact: true }).click();
      const sent = (onUpdate.mock.calls[0]?.[0] as { plan: FleetPlan } | undefined)?.plan;
      expect(sent?.rows.map((entry) => entry.machine.id)).toEqual(["local"]);
      expect(sent?.runningThreads).toBe(0);
    } finally {
      await screen.unmount();
    }
  });
});
