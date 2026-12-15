import "../../../index.css";

import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import {
  type AppSettings,
  AppSettingsSchema,
  appSettingsPatchToServerSettingsPatch,
} from "~/appSettings";
import { ChatsSettingsView } from "./ChatsSettingsView";

const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
  for (const screen of mounted.splice(0)) screen.unmount();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(overrides: Partial<AppSettings> = {}) {
  const defaults = AppSettingsSchema.makeUnsafe({});
  const updateSettings = vi.fn<(patch: Partial<AppSettings>) => void>();
  const screen = await render(
    <ChatsSettingsView
      settings={{ ...defaults, ...overrides }}
      defaults={defaults}
      updateSettings={updateSettings}
    />,
  );
  mounted.push(screen);
  return { screen, updateSettings };
}

describe("background compaction", () => {
  it("starts off and saves the opt-in", async () => {
    const { updateSettings } = await mount();
    const control = page.getByRole("switch", { name: "Background compaction", exact: true });
    await expect.element(control).not.toBeChecked();
    await control.click();
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ backgroundCompactionEnabled: true });
  });

  it("resets an enabled preference to off", async () => {
    const { updateSettings } = await mount({ backgroundCompactionEnabled: true });
    await expect.element(page.getByRole("switch", { name: "Background compaction" })).toBeChecked();
    await page.getByRole("button", { name: "Reset Background compaction to default" }).click();
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ backgroundCompactionEnabled: false });
  });
});

describe("agent wait deadline setting", () => {
  it("defaults to 30 minutes and saves the chosen value on the server", async () => {
    const { updateSettings } = await mount();
    const select = page.getByRole("combobox", { name: "Agent wait deadline" });
    await expect.element(select).toHaveTextContent("30 min");
    await select.click();
    await page.getByRole("option", { name: "60 min", exact: true }).click();
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ waitDeadlineMinutes: 60 });
    // The value is server-backed: it travels in the server settings patch.
    expect(appSettingsPatchToServerSettingsPatch({ waitDeadlineMinutes: 60 })).toEqual({
      waitDeadlineMinutes: 60,
    });
  });

  it("lists a configured value outside the presets and keeps D4's range", async () => {
    await mount({ waitDeadlineMinutes: 45 });
    const select = page.getByRole("combobox", { name: "Agent wait deadline" });
    await expect.element(select).toHaveTextContent("45 min");
    await select.click();
    await expect.element(page.getByRole("option", { name: "45 min", exact: true })).toBeVisible();
    expect(appSettingsPatchToServerSettingsPatch({ waitDeadlineMinutes: 300 })).toEqual({});
    expect(appSettingsPatchToServerSettingsPatch({ waitDeadlineMinutes: 4 })).toEqual({});
  });
});
