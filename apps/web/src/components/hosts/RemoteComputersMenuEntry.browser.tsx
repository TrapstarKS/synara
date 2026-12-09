import "../../index.css";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fixture.navigate,
}));

import { Menu, MenuPopupBase, MenuTrigger } from "../ui/menu";
import { RemoteComputersMenuEntry } from "./RemoteComputersMenuEntry";

beforeEach(() => {
  vi.resetAllMocks();
  fixture.navigate.mockResolvedValue(undefined);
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

it("opens the Devices route from a plain row", async () => {
  await openHelpMenu();
  await page.getByRole("menuitem", { name: "Remote computers" }).click();
  expect(fixture.navigate.mock.calls).toEqual([[{ to: "/devices" }]]);
});

it("keeps a plain row on desktop now that the separate window is retired", async () => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  await openHelpMenu();
  await page.getByRole("menuitem", { name: "Remote computers" }).click();
  expect(fixture.navigate.mock.calls).toEqual([[{ to: "/devices" }]]);
  await page.getByRole("button", { name: "Help" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Separate window" }))
    .not.toBeInTheDocument();
});
