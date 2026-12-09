import "../../index.css";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { HostedBotsLinkPolicyFields } from "./HostedBotsLinkPolicyFields";
import { defaultLinkPolicy, type HostedBotsLinkPolicy } from "./hostedBotsLinkPolicy.logic";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

let mounted: { unmount(): void | Promise<void> } | null = null;
let latest: HostedBotsLinkPolicy | null = null;

function Harness({ initial }: { initial: HostedBotsLinkPolicy }) {
  const [value, setValue] = useState(initial);
  return (
    <HostedBotsLinkPolicyFields
      value={value}
      defaultAdvancedOpen
      now={() => NOW}
      onChange={(next) => {
        latest = next;
        setValue(next);
      }}
    />
  );
}

async function mount(initial: HostedBotsLinkPolicy = defaultLinkPolicy()) {
  latest = null;
  mounted = await render(<Harness initial={initial} />);
}

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  latest = null;
  vi.restoreAllMocks();
});

describe("HostedBotsLinkPolicyFields", () => {
  it("turns a grant on for 7 days, shows its end date and the approval reminder", async () => {
    await mount();
    await expect.element(page.getByText(/Always approve/)).not.toBeInTheDocument();

    await page.getByRole("switch", { name: "Tasks" }).click();

    expect(latest?.writeGrants.tasks).toEqual({
      state: "on",
      expiresAt: "2026-12-16T12:00:00.000Z",
    });
    await expect.element(page.getByText(/Always approve/)).toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: "How long Tasks stays on" }))
      .toHaveTextContent(/2026/);
  });

  it("changes a grant's validity to 30 days", async () => {
    await mount();
    await page.getByRole("switch", { name: "Memory" }).click();
    await page.getByRole("combobox", { name: "How long Memory stays on" }).click();
    await page.getByRole("option", { name: "30 days" }).click();

    expect(latest?.writeGrants.memory).toEqual({
      state: "on",
      expiresAt: "2027-01-08T12:00:00.000Z",
    });
  });

  it("turns on the Decisions grant of a binding stored before it existed", async () => {
    const { decisions: _absent, ...stored } = defaultLinkPolicy().writeGrants;
    await mount({ ...defaultLinkPolicy(), writeGrants: stored });
    await expect.element(page.getByRole("switch", { name: "Decisions" })).not.toBeChecked();

    await page.getByRole("switch", { name: "Decisions" }).click();

    expect(latest?.writeGrants.decisions).toEqual({
      state: "on",
      expiresAt: "2026-12-16T12:00:00.000Z",
    });
  });

  it("shows an expired grant as off", async () => {
    const policy = defaultLinkPolicy();
    await mount({
      ...policy,
      writeGrants: {
        ...policy.writeGrants,
        interrupt: { state: "on", expiresAt: "2026-12-01T00:00:00.000Z" },
      },
    });
    await expect.element(page.getByRole("switch", { name: "Interrupt" })).not.toBeChecked();
  });

  it("edits the doc path list and flags paths outside the project", async () => {
    await mount({ ...defaultLinkPolicy(), docPaths: ["AGENTS.md"] });

    await page.getByRole("button", { name: "Add file" }).click();
    await page.getByRole("textbox", { name: "Doc path 2" }).fill("../secrets.md");
    expect(latest?.docPaths).toEqual(["AGENTS.md", "../secrets.md"]);
    await expect.element(page.getByText(/can't leave the project/)).toBeVisible();

    await page.getByRole("button", { name: "Remove ../secrets.md" }).click();
    expect(latest?.docPaths).toEqual(["AGENTS.md"]);
  });

  it("requires {key} in the thread title", async () => {
    await mount();
    await page.getByRole("textbox", { name: "Thread title" }).fill("BCB");
    await expect.element(page.getByText("The title must contain {key}.")).toBeVisible();
    await page.getByRole("textbox", { name: "Thread title" }).fill("BCB {key}");
    expect(latest?.threadTitleTemplate).toBe("BCB {key}");
  });

  it("counts owner notes against the 4096 limit", async () => {
    await mount();
    await page.getByRole("textbox", { name: "Owner notes" }).fill("Publish only with approval.");
    await expect.element(page.getByText("27 / 4096")).toBeVisible();
    expect(latest?.ownerNotes).toBe("Publish only with approval.");
  });
});
