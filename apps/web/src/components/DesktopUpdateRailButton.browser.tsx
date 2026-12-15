import "../index.css";

import {
  DEFAULT_SERVER_SETTINGS_VIEW,
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
  type DesktopUpdateState,
  type EnvironmentId,
  type MaintenanceInventory,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { page, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const desktopUpdateStatus = vi.hoisted(() => ({
  read: null as null | (() => Promise<unknown>),
  prepareQuitResume: null as null | ((input: unknown) => Promise<unknown>),
}));
vi.mock("~/nativeApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/nativeApi")>();
  return {
    ...actual,
    readNativeApi: () => {
      const read = desktopUpdateStatus.read;
      if (!read) return actual.readNativeApi();
      return {
        server: { getDesktopUpdateStatus: read },
      };
    },
  };
});

// Restart always prepares the controller's local chats, including when the
// renderer is displaying a remote workspace.
vi.mock("~/lib/hosts/connectionClients", async (original) => {
  const actual = await original<typeof import("~/lib/hosts/connectionClients")>();
  return {
    ...actual,
    getConnectionClients: () => {
      if (!desktopUpdateStatus.prepareQuitResume) return actual.getConnectionClients();
      return {
        controller: {
          request: async (method: string, input: unknown) => {
            if (method === ORCHESTRATION_WS_METHODS.getShellSnapshot) {
              return { threads: Object.values(useStore.getState().sidebarThreadSummaryById) };
            }
            if (method === ORCHESTRATION_WS_METHODS.prepareQuitResume) {
              return desktopUpdateStatus.prepareQuitResume?.(input);
            }
          },
        },
      };
    },
  };
});

const settings = vi.hoisted(() => ({
  codexHomePath: "",
  railUsageProviders: ["codex", "claudeAgent"],
  railUsageWindow: "both",
}));
vi.mock("~/appSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/appSettings")>()),
  useAppSettings: () => ({ settings }),
}));

import { buildRailItemOrder, RAIL_ORDERABLE_ITEM_IDS } from "~/appRail.logic";
import { getAppTypographyScale } from "~/lib/appTypography";
import { CircleQuestionIcon } from "~/lib/icons";
import { serverQueryKeys } from "~/lib/serverReactQuery";
import { resolveTasksSurfaceSlot } from "~/sidebarNavOrdering";
import { useDesktopUpdateInstallWhenIdle } from "~/hooks/useDesktopUpdateInstallWhenIdle";
import type { SidebarThreadSummary } from "~/types";
import { QUIT_RESUME_PREPARE_TIMEOUT_MS } from "~/lib/runningChatsQuitConfirmation";
import { useStore } from "~/store";
import {
  AppRail,
  appRailButtonClassName,
  railItemGlyphs,
  RAIL_MORE_GLYPHS,
  type AppRailItem,
} from "./AppRail";
import { AppRailUsage } from "./AppRailUsage";
import { DesktopUpdateRailButton } from "./DesktopUpdateRailButton";
import { shouldOpenUpdateFleetDialog } from "./desktopUpdate.logic";
import { UpdateFleetDialog } from "./UpdateFleetDialog";
import { useUpdateFleetEntry } from "~/hooks/useUpdateFleetEntry";
import type { PeerEnvironment } from "~/lib/peers/environmentRegistry";
import type { FleetSourceDeps } from "~/lib/updateFleet/sources";
import { restartWithRunningChatsResume } from "./RunningChatsQuitCoordinator";
import { SidebarIconButton } from "./SidebarIconButton";

const initial: DesktopUpdateState = {
  enabled: true,
  status: "downloading",
  currentVersion: "0.9.2",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: "0.9.3",
  downloadedVersion: null,
  downloadPercent: 100,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  installFailureCount: 0,
  flavor: "production",
  releaseUrl: null,
};

const previousFont = document.documentElement.style.getPropertyValue("--app-font-size-ui-2xs");
afterEach(() => {
  desktopUpdateStatus.read = null;
  desktopUpdateStatus.prepareQuitResume = null;
  useStore.setState(useStore.getInitialState(), true);
  vi.restoreAllMocks();
  if (previousFont)
    document.documentElement.style.setProperty("--app-font-size-ui-2xs", previousFont);
  else document.documentElement.style.removeProperty("--app-font-size-ui-2xs");
});

function item(id: Parameters<typeof railItemGlyphs>[0]): AppRailItem {
  return {
    id,
    glyphs: railItemGlyphs(id),
    label: id === "settings" ? "Settings" : id === "home" ? "Home" : id,
    badge: null,
    active: false,
    onSelect: vi.fn(),
  };
}

function RailFixture({
  rail,
  extraShortcuts = 0,
}: {
  rail: "compact" | "full";
  extraShortcuts?: number;
}) {
  const [showUpdate, setShowUpdate] = useState(false);
  const [client] = useState(() => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, enabled: false } },
    });
    queryClient.setQueryData(serverQueryKeys.settings(), DEFAULT_SERVER_SETTINGS_VIEW);
    queryClient.setQueryData(
      serverQueryKeys.scopedProviderUsage("other"),
      ["codex", "claudeAgent"].map((provider) => ({
        provider,
        updatedAt: new Date().toISOString(),
        source: "fixture",
        status: "ok",
        usageLines: [],
        limits: [
          { window: "5h", usedPercent: 25 },
          { window: "Weekly", usedPercent: 40 },
        ],
      })),
    );
    return queryClient;
  });
  const ids = buildRailItemOrder({
    order: resolveTasksSurfaceSlot([...RAIL_ORDERABLE_ITEM_IDS], rail === "full"),
    hidden: new Set(),
    activeItem: "home",
    studioAvailable: rail === "full",
    inboxAvailable: rail === "full",
    matesAvailable: false,
  });
  // The compact rail has two fewer fixed destinations. Three compact shortcuts and
  // one full-rail shortcut exercise the same nearly-full real rail before an update.
  const shortcutCount = (rail === "full" ? 1 : 3) + extraShortcuts;
  return (
    <QueryClientProvider client={client}>
      <div style={{ position: "fixed", top: 44, bottom: 0, left: 0, display: "flex" }}>
        <AppRail
          items={ids.map(item)}
          shortcuts={Array.from({ length: shortcutCount }, (_, index) => ({
            ...item("spaces"),
            id: `space:${index}`,
            label: `Space ${index + 1}`,
          }))}
          moreSlot={
            <SidebarIconButton
              icon={RAIL_MORE_GLYPHS.idle}
              label="More"
              size="lg"
              className={appRailButtonClassName(false)}
            />
          }
          bottomItems={[item("settings")]}
          bottomSlot={
            <>
              <AppRailUsage />
              <SidebarIconButton
                icon={CircleQuestionIcon}
                label="Help"
                className={appRailButtonClassName(false)}
              />
              {showUpdate ? (
                <DesktopUpdateRailButton state={initial} installing={false} onClick={vi.fn()} />
              ) : null}
            </>
          }
        />
      </div>
      <button onClick={() => setShowUpdate(true)} style={{ position: "fixed", left: 100 }}>
        Offer update
      </button>
    </QueryClientProvider>
  );
}

describe("desktop update rail control", () => {
  it.each(["compact", "full"] as const)(
    "keeps bottom actions reachable when an update arrives at minimum height (%s rail)",
    async (railLayout) => {
      await page.viewport(1280, 620);
      document.documentElement.style.setProperty(
        "--app-font-size-ui-2xs",
        `${getAppTypographyScale(18).ui2XsPx}px`,
      );
      const screen = await render(<RailFixture rail={railLayout} />);
      try {
        await expect.element(page.getByRole("button", { name: /^Codex usage:/ })).toBeVisible();
        await expect.element(page.getByRole("button", { name: /^Claude usage:/ })).toBeVisible();
        const settingsButton = page
          .getByRole("button", { name: "Settings", exact: true })
          .element();
        const before = settingsButton.getBoundingClientRect().bottom;
        expect(before).toBeLessThanOrEqual(620);
        await page.getByRole("button", { name: "Offer update", exact: true }).click();
        const after = settingsButton.getBoundingClientRect().bottom;
        console.info("minimum rail height", { railLayout, before, after });
        expect(after).toBeLessThanOrEqual(620);
        const rail = page.getByRole("navigation", { name: "Primary" }).element();
        const bottomFirst = page
          .getByRole("button", { name: /^Codex usage:/ })
          .element()
          .getBoundingClientRect();
        const more = page.getByRole("button", { name: "More", exact: true }).element();
        more.focus();
        expect(document.activeElement).toBe(more);
        expect(more.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottomFirst.top);
        expect(rail.getBoundingClientRect().bottom).toBeLessThanOrEqual(620);
        const help = page
          .getByRole("button", { name: "Help", exact: true })
          .element()
          .getBoundingClientRect();
        const update = page
          .getByRole("button", { name: "Preparing update (100%)", exact: true })
          .element()
          .getBoundingClientRect();
        expect(help.bottom).toBeLessThanOrEqual(update.top);
        expect(update.bottom).toBeLessThanOrEqual(settingsButton.getBoundingClientRect().top);
        await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
        const home = page.getByRole("button", { name: "Home", exact: true }).element();
        home.focus();
        expect(home.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          rail.getBoundingClientRect().top,
        );
      } finally {
        await screen.unmount();
      }
    },
  );

  it("keeps the restart latch disabled and releases the control for a retry", async () => {
    const onClick = vi.fn();
    const ready = { ...initial, status: "downloaded" as const, downloadedVersion: "0.9.3" };
    const screen = await render(
      <DesktopUpdateRailButton state={ready} installing={false} onClick={onClick} />,
    );
    try {
      await page
        .getByRole("button", {
          name: "Update 0.9.3 is ready. Click to restart and install.",
          exact: true,
        })
        .click();
      expect(onClick).toHaveBeenCalledOnce();
      await screen.rerender(<DesktopUpdateRailButton state={ready} installing onClick={onClick} />);
      await expect
        .element(page.getByRole("button", { name: "Applying update...", exact: true }))
        .toBeDisabled();
      await screen.rerender(
        <DesktopUpdateRailButton
          state={{ ...ready, errorContext: "install" }}
          installing={false}
          onClick={onClick}
        />,
      );
      const retry = page.getByRole("button", {
        name: "Could not install update 0.9.3. Click to retry.",
        exact: true,
      });
      await expect.element(retry).toBeEnabled();
      retry.element().focus();
      await userEvent.keyboard("{Enter}");
      expect(onClick).toHaveBeenCalledTimes(2);
      await screen.rerender(
        <DesktopUpdateRailButton
          state={{ ...initial, status: "available" }}
          installing={false}
          onClick={onClick}
        />,
      );
      await expect
        .element(page.getByRole("button", { name: "Preparing update 0.9.3", exact: true }))
        .toBeDisabled();
      await screen.rerender(
        <DesktopUpdateRailButton
          state={{ ...initial, status: "available", errorContext: "download" }}
          installing={false}
          onClick={onClick}
        />,
      );
      const downloadRetry = page.getByRole("button", {
        name: "Could not prepare update 0.9.3. Click to retry.",
        exact: true,
      });
      await downloadRetry.click();
      expect(onClick).toHaveBeenCalledTimes(3);
      await screen.rerender(
        <DesktopUpdateRailButton
          state={{ ...initial, downloadPercent: null }}
          installing={false}
          onClick={onClick}
        />,
      );
      const preparing = page.getByRole("button", { name: "Preparing update", exact: true });
      await expect.element(preparing).toBeDisabled();
      expect(preparing.element().querySelector("svg")).not.toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  describe("install when idle", () => {
    const ready = { ...initial, status: "downloaded" as const, downloadedVersion: "0.9.3" };

    function setRunningChats(count: number) {
      const summaries: Record<string, SidebarThreadSummary> = {};
      for (let index = 0; index < count; index += 1) {
        summaries[`thread-${index}`] = {
          id: `thread-${index}`,
          title: `Chat ${index}`,
          session: { status: "running" },
        } as unknown as SidebarThreadSummary;
      }
      useStore.setState({ sidebarThreadSummaryById: summaries });
    }

    function serverReports(busy: boolean, activeThreadCount: number) {
      desktopUpdateStatus.read = vi.fn(async () => ({
        supported: true,
        state: null,
        busy,
        activeThreadCount,
        message: null,
      }));
    }

    function Fixture({
      installNow,
      withResume = false,
    }: {
      installNow: () => void;
      withResume?: boolean;
    }) {
      const idle = useDesktopUpdateInstallWhenIdle(installNow);
      return (
        <DesktopUpdateRailButton
          state={ready}
          installing={false}
          onClick={() => void idle.requestInstall()}
          waitingForAgents={idle.waitingForAgents}
          onRestartNow={
            withResume ? () => void restartWithRunningChatsResume(idle.restartNow) : idle.restartNow
          }
        />
      );
    }

    async function clickInstall() {
      await page
        .getByRole("button", {
          name: "Update 0.9.3 is ready. Click to restart and install.",
          exact: true,
        })
        .click();
    }

    it("does not restart while agents are active and shows the count", async () => {
      const installNow = vi.fn();
      setRunningChats(2);
      serverReports(true, 2);
      const screen = await render(<Fixture installNow={installNow} />);
      try {
        await clickInstall();
        await expect
          .element(
            page.getByRole("button", { name: "Update waits for 2 agents to finish", exact: true }),
          )
          .toBeVisible();
        expect(installNow).not.toHaveBeenCalled();
      } finally {
        await screen.unmount();
      }
    });

    it("installs once agents finish and the server reports idle", async () => {
      const installNow = vi.fn();
      setRunningChats(1);
      serverReports(true, 1);
      const screen = await render(<Fixture installNow={installNow} />);
      try {
        await clickInstall();
        await expect
          .element(
            page.getByRole("button", { name: "Update waits for 1 agent to finish", exact: true }),
          )
          .toBeVisible();
        expect(installNow).not.toHaveBeenCalled();
        serverReports(false, 0);
        setRunningChats(0);
        await vi.waitFor(() => expect(installNow).toHaveBeenCalledOnce());
        expect(desktopUpdateStatus.read).toHaveBeenCalledOnce();
      } finally {
        await screen.unmount();
      }
    });

    it("restart now installs immediately while agents are active", async () => {
      const installNow = vi.fn();
      setRunningChats(3);
      serverReports(true, 3);
      const screen = await render(<Fixture installNow={installNow} />);
      try {
        await clickInstall();
        await page
          .getByRole("button", { name: "Update waits for 3 agents to finish", exact: true })
          .click();
        await page.getByRole("menuitem", { name: "Restart now", exact: true }).click();
        expect(installNow).toHaveBeenCalledOnce();
      } finally {
        await screen.unmount();
      }
    });

    async function clickRestartNow(count: number) {
      await clickInstall();
      await page
        .getByRole("button", { name: `Update waits for ${count} agents to finish`, exact: true })
        .click();
      await page.getByRole("menuitem", { name: "Restart now", exact: true }).click();
    }

    it("restart now prepares resume within timeout", async () => {
      const order: string[] = [];
      const installNow = vi.fn(() => order.push("install"));
      desktopUpdateStatus.prepareQuitResume = vi.fn(async () => {
        order.push("prepare");
      });
      setRunningChats(2);
      serverReports(true, 2);
      const screen = await render(<Fixture installNow={installNow} withResume />);
      try {
        await clickRestartNow(2);
        await vi.waitFor(() => expect(installNow).toHaveBeenCalledOnce());
        expect(order).toEqual(["prepare", "install"]);
        expect(desktopUpdateStatus.prepareQuitResume).toHaveBeenCalledWith(
          expect.objectContaining({ threadIds: ["thread-0", "thread-1"] }),
        );
      } finally {
        await screen.unmount();
      }
    });

    it("restart now installs anyway when the resume prepare hangs", async () => {
      const installNow = vi.fn();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      desktopUpdateStatus.prepareQuitResume = vi.fn(() => new Promise(() => {}));
      setRunningChats(2);
      serverReports(true, 2);
      const screen = await render(<Fixture installNow={installNow} withResume />);
      try {
        await clickRestartNow(2);
        expect(installNow).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(installNow).toHaveBeenCalledOnce(), {
          timeout: QUIT_RESUME_PREPARE_TIMEOUT_MS + 1000,
        });
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        await screen.unmount();
      }
    });
  });

  describe("fleet entry (UPD-28)", () => {
    const ready = { ...initial, status: "downloaded" as const, downloadedVersion: "0.9.3" };

    function inventory(): MaintenanceInventory {
      return {
        flavor: "production",
        appVersion: "0.9.2",
        platform: "darwin",
        updateCapability: "desktop-ipc",
        desktopUpdate: ready,
        activeThreadCount: 0,
        providers: [],
        updating: false,
      };
    }

    const peer: PeerEnvironment = {
      ref: { environmentId: "env-pc" as EnvironmentId },
      peerId: "peer-pc",
      name: "PC-4060",
      os: "win32",
      route: "tailnet",
      state: "online",
      lastSeenAt: null,
    };

    function sourceDeps(peers: readonly PeerEnvironment[], localRefuses = false) {
      const request = (async (method: string) =>
        method === WS_METHODS.serverGetMaintenanceInventory
          ? inventory()
          : undefined) as FleetSourceDeps["local"]["api"]["request"];
      // This app's server refusing the read, as it did for the desktop window's own connection.
      const refused = (async (method: string) => {
        if (method === WS_METHODS.serverGetMaintenanceInventory) {
          throw new Error("Desktop updates require an authenticated owner.");
        }
        return undefined;
      }) as FleetSourceDeps["local"]["api"]["request"];
      const local = localRefuses ? refused : request;
      return (localLabel: string): FleetSourceDeps => ({
        local: { id: "env-local", label: localLabel, api: { request: local } },
        peers,
        peerApi: () => ({ request }),
      });
    }

    function Fixture({
      peers,
      providerUpdateCount,
      installNow,
      localRefuses = false,
    }: {
      peers: readonly PeerEnvironment[];
      providerUpdateCount: number;
      installNow: () => void;
      localRefuses?: boolean;
    }) {
      const [deps] = useState(() => sourceDeps(peers, localRefuses));
      const fleet = useUpdateFleetEntry({
        localLabel: "MacBook",
        installLocal: installNow,
        installLocalOnly: installNow,
        sourceDeps: deps,
      });
      return (
        <>
          <DesktopUpdateRailButton
            state={ready}
            installing={false}
            onClick={() => {
              if (
                shouldOpenUpdateFleetDialog({
                  action: "install",
                  peerCount: peers.length,
                  providerUpdateCount,
                })
              ) {
                fleet.openDialog();
                return;
              }
              installNow();
            }}
          />
          <UpdateFleetDialog
            open={fleet.open}
            onOpenChange={fleet.onOpenChange}
            plan={fleet.plan}
            checkingMore={fleet.checkingMore}
            onUpdate={fleet.onUpdate}
          />
        </>
      );
    }

    async function clickInstall() {
      await page
        .getByRole("button", {
          name: "Update 0.9.3 is ready. Click to restart and install.",
          exact: true,
        })
        .click();
    }

    it("keeps the local install without peers and without provider updates", async () => {
      const installNow = vi.fn();
      const screen = await render(
        <Fixture peers={[]} providerUpdateCount={0} installNow={installNow} />,
      );
      try {
        await clickInstall();
        expect(installNow).toHaveBeenCalledTimes(1);
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      } finally {
        await screen.unmount();
      }
    });

    it("opens the fleet dialog instead of installing when a peer is paired", async () => {
      const installNow = vi.fn();
      const screen = await render(
        <Fixture peers={[peer]} providerUpdateCount={0} installNow={installNow} />,
      );
      try {
        await clickInstall();
        await expect
          .element(page.getByRole("dialog", { name: "Update 2 computers?" }))
          .toBeVisible();
        const table = page.getByRole("table", { name: "Computers that will update" });
        await expect.element(table.getByRole("rowheader", { name: /PC-4060/ })).toBeVisible();
        await expect
          .element(table.getByRole("rowheader", { name: /MacBook/ }))
          .toHaveTextContent("This computer");
        expect(installNow).not.toHaveBeenCalled();
      } finally {
        await screen.unmount();
      }
    });

    it("installs the downloaded local update when the fleet has nothing to update", async () => {
      const installNow = vi.fn();
      const screen = await render(
        <Fixture peers={[peer]} providerUpdateCount={0} installNow={installNow} localRefuses />,
      );
      try {
        await clickInstall();
        await vi.waitFor(() => expect(installNow).toHaveBeenCalledOnce());
        await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      } finally {
        await screen.unmount();
      }
    });

    it("opens the fleet dialog for a provider update on this computer alone", async () => {
      const installNow = vi.fn();
      const screen = await render(
        <Fixture peers={[]} providerUpdateCount={1} installNow={installNow} />,
      );
      try {
        await clickInstall();
        await expect.element(page.getByRole("dialog")).toBeVisible();
        expect(installNow).not.toHaveBeenCalled();
      } finally {
        await screen.unmount();
      }
    });
  });
});
