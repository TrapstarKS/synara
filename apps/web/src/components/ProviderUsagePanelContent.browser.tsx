import "../index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";
import type { ServerCodexResetCredits } from "@synara/contracts";

import type { OpenUsageUsageLine } from "~/lib/openUsageRateLimits";
import type { ProviderRateLimit } from "~/lib/rateLimits";
import {
  recordUsageReserve,
  USAGE_RESERVE_MEMORY_STORAGE_KEY,
  usageReserveKey,
} from "~/lib/usageReserveMemory";
import { ProviderUsagePanelContent } from "./ProviderUsagePanelContent";

const APP_SETTINGS_STORAGE_KEY = "synara:app-settings:v1";

const now = Date.now();
const rateLimits: ProviderRateLimit[] = [
  {
    provider: "codex",
    updatedAt: new Date(now).toISOString(),
    usedPercent: 86,
    windowDurationMins: 7 * 24 * 60,
    resetsAt: new Date(now + 21 * 60 * 60 * 1000).toISOString(),
  },
];
const resetCredits: ServerCodexResetCredits = {
  accountId: "panel-account",
  availableCount: 1,
  canUse: true,
  credits: [{ id: "reset-1", status: "available" }],
};
const usageLines: OpenUsageUsageLine[] = [
  { label: "24h", value: "942M tokens", subtitle: "191 recent sessions" },
];

const mount = (props: { rateLimits?: ProviderRateLimit[]; widthClassName?: string } = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <div className={`${props.widthClassName ?? "w-72"} p-3`}>
        <ProviderUsagePanelContent
          provider="codex"
          rateLimits={props.rateLimits ?? rateLimits}
          usageLines={usageLines}
          resetCredits={resetCredits}
          showTitle={false}
        />
      </div>
    </QueryClientProvider>,
  );

beforeEach(() => {
  localStorage.removeItem(APP_SETTINGS_STORAGE_KEY);
  localStorage.removeItem(USAGE_RESERVE_MEMORY_STORAGE_KEY);
});

const LARGE_FONT_VARIABLES = ["--app-font-size-chat-meta", "--app-font-size-ui-sm"] as const;
afterEach(() => {
  for (const variable of LARGE_FONT_VARIABLES) {
    document.documentElement.style.removeProperty(variable);
  }
});

// Weekly window with 21h left: 87.5% of it has elapsed, so 87.5% used is on pace.
const resetsAt = new Date(now + 21 * 60 * 60 * 1000).toISOString();
const weeklyAt = (usedPercent: number): ProviderRateLimit[] => [
  {
    provider: "codex",
    updatedAt: new Date(now).toISOString(),
    usedPercent,
    windowDurationMins: 7 * 24 * 60,
    resetsAt,
  },
];

describe("ProviderUsagePanelContent pace line", () => {
  it("shows the deficit together with the reserve the window reached", async () => {
    recordUsageReserve(usageReserveKey("codex", "Weekly", resetsAt), -3.2);
    await mount({ rateLimits: weeklyAt(95) });
    await expect.element(page.getByText("7.5% in deficit")).toBeVisible();
    await expect.element(page.getByText("reached 3.2% in reserve")).toBeVisible();
  });

  it("shows only the reserve while the window is in reserve", async () => {
    await mount({ rateLimits: weeklyAt(84) });
    await expect.element(page.getByText("3.5% in reserve")).toBeVisible();
    expect(page.getByText(/in deficit|reached/).elements()).toHaveLength(0);
  });

  it("never cuts the pace value with a large UI font on the 16rem card", async () => {
    for (const variable of LARGE_FONT_VARIABLES) {
      document.documentElement.style.setProperty(variable, "18px");
    }
    recordUsageReserve(usageReserveKey("codex", "Weekly", resetsAt), -12.3);
    await mount({ rateLimits: weeklyAt(95), widthClassName: "w-[16rem]" });
    await expect.element(page.getByText("reached 12.3% in reserve")).toBeVisible();
    const value = document.querySelector<HTMLElement>("[data-usage-pace-value]");
    expect(value).not.toBeNull();
    for (const element of [value!, ...value!.querySelectorAll<HTMLElement>("span")]) {
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
    }
  });
});

const tokenTotalElement = () => page.getByText("942M tokens").element();

describe("ProviderUsagePanelContent details", () => {
  it("keeps details collapsed behind the toggle and remembers the choice", async () => {
    await mount();
    const toggle = page.getByRole("button", { name: "Details" });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    // The collapsed region stays mounted but inert, so its contents are unreachable.
    expect(tokenTotalElement().closest("[inert]")).not.toBeNull();

    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => tokenTotalElement().closest("[inert]")).toBeNull();
    await expect
      .poll(() => JSON.parse(localStorage.getItem(APP_SETTINGS_STORAGE_KEY) ?? "{}"))
      .toMatchObject({ usageDetailsDefaultOpen: true });
  });

  it("leaves out the sections turned off in settings", async () => {
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ usageDetailsDefaultOpen: true, usagePopoverShowUsageLines: false }),
    );
    await mount();
    await expect.element(page.getByRole("button", { name: "Use reset" })).toBeInTheDocument();
    expect(page.getByText("942M tokens").elements()).toHaveLength(0);
  });

  it("drops the Details toggle when every section is turned off", async () => {
    localStorage.setItem(
      APP_SETTINGS_STORAGE_KEY,
      JSON.stringify({ usagePopoverShowResetCredits: false, usagePopoverShowUsageLines: false }),
    );
    await mount();
    await expect.element(page.getByText("Weekly")).toBeInTheDocument();
    expect(page.getByRole("button", { name: "Details" }).elements()).toHaveLength(0);
  });

  it("shows details directly when there are no limit rows", async () => {
    await mount({ rateLimits: [] });
    await expect.element(page.getByText("942M tokens")).toBeVisible();
    expect(page.getByRole("button", { name: "Details" }).elements()).toHaveLength(0);
  });
});
