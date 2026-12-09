import "../../index.css";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ navigate: vi.fn(), open: vi.fn() }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fixture.navigate,
}));

import { Menu, MenuPopupBase, MenuTrigger } from "../ui/menu";
import { RemoteComputersMenuEntry } from "./RemoteComputersMenuEntry";

beforeEach(() => {
  vi.resetAllMocks();
  fixture.navigate.mockResolvedValue(undefined);
  fixture.open.mockResolvedValue(undefined);
});

afterEach(() => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
});

async function openHelpMenu() {
  await render(
    <Menu>
      <MenuTrigger>Help</MenuTrigger>
      <MenuPopupBase>
        <RemoteComputersMenuEntry />
      </MenuPopupBase>
    </Menu>,
  );
  await page.getByRole("button", { name: "Help" }).click();
}

it("opens the Devices route from a plain row without the desktop bridge", async () => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: undefined });
  await openHelpMenu();
  await page.getByRole("menuitem", { name: "Remote computers" }).click();
  expect(fixture.navigate.mock.calls).toEqual([[{ to: "/devices" }]]);
});

it("keeps the separate window reachable in a submenu on desktop", async () => {
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: { openRemoteComputers: fixture.open },
  });
  await openHelpMenu();
  await page.getByRole("menuitem", { name: "Remote computers" }).click();
  await page.getByRole("menuitem", { name: "Devices" }).click();
  expect(fixture.navigate.mock.calls).toEqual([[{ to: "/devices" }]]);
  expect(fixture.open).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "Help" }).click();
  await page.getByRole("menuitem", { name: "Remote computers" }).click();
  await page.getByRole("menuitem", { name: "Separate window" }).click();
  expect(fixture.open).toHaveBeenCalledTimes(1);
  expect(fixture.navigate).toHaveBeenCalledTimes(1);
});
