import {
  HOSTED_WORKSPACE_PARTITION,
  normalizeHostedWorkspaceUrl,
} from "@synara/shared/hostedWorkspace";
import { useEffect, useRef, useState } from "react";

import { useAppSettings } from "~/appSettings";
import { RouteInsetSurface } from "~/components/RouteInsetSurface";
import { RouteSurface, RouteSurfaceHeader } from "~/components/RouteSurface";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { isElectron } from "~/env";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";
import { useTranslation } from "~/i18n";
import { ComposerPickerMenuPopup } from "~/components/chat/ComposerPickerMenuPopup";
import { Menu, MenuItem, MenuTrigger } from "~/components/ui/menu";
import { hostedWorkspaceDevicesUrl } from "~/lib/hostedWorkspaceUrl";
import { ensureNativeApi } from "~/nativeApi";
import { HostedWorkspaceSettingsDialog } from "./HostedWorkspaceSettings";

interface WorkspaceWebview extends HTMLElement {
  getURL(): string;
  loadURL(url: string): Promise<void>;
  reload(): void;
}

export function HostedWorkspacePanel() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const targetUrl = useHostedWorkspaceStore((state) => state.targetUrl);
  const navigationVersion = useHostedWorkspaceStore((state) => state.navigationVersion);
  const savedUrl = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const previousUrl = useHostedWorkspaceStore((state) => state.currentUrl);
  const sameOrigin = (url: string | null) =>
    url && savedUrl && new URL(url).origin === new URL(savedUrl).origin ? url : null;
  const initialUrl = useRef(
    sameOrigin(normalizeHostedWorkspaceUrl(targetUrl ?? "")) ?? sameOrigin(previousUrl) ?? savedUrl,
  );
  const host = useRef<HTMLDivElement>(null);
  const guest = useRef<WorkspaceWebview | null>(null);
  const [currentUrl, setCurrentUrl] = useState(initialUrl.current);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const devicesUrl =
    currentUrl && savedUrl && new URL(currentUrl).origin === new URL(savedUrl).origin
      ? hostedWorkspaceDevicesUrl(currentUrl)
      : null;
  const workspaceBase = devicesUrl ? devicesUrl.replace(/\/settings\/devices$/, "") : null;
  const navigateWorkspace = (url: string) => {
    guest.current?.setAttribute("src", url);
  };
  const destinations = [
    ["home", "hostedHome"],
    ["team", "hostedAgents"],
    ["threads", "hostedConversations"],
    ["issues", "hostedTasks"],
    ["wiki", "hostedWiki"],
    ["drive", "hostedFiles"],
    ["calendar", "hostedCalendar"],
    ["routines", "hostedRoutines"],
    ["approvals", "hostedApprovals"],
    ["notifications", "hostedNotifications"],
    ["settings/connectors", "hostedConnections"],
    ["settings/usage", "hostedAccounts"],
    ["settings/devices", "hostedDevices"],
  ] as const;

  useEffect(() => {
    const container = host.current;
    const url = initialUrl.current;
    if (!isElectron || !container || !url) return;
    const view = document.createElement("webview") as WorkspaceWebview;
    guest.current = view;
    view.className = "h-full w-full flex-1";
    view.style.display = "flex";
    view.setAttribute("partition", HOSTED_WORKSPACE_PARTITION);
    view.setAttribute("allowpopups", "");
    view.setAttribute("aria-label", "agentes.chat");
    const started = () => {
      setLoading(true);
      setFailed(false);
    };
    const finished = () => {
      setLoading(false);
      const url = normalizeHostedWorkspaceUrl(view.getURL());
      if (url) {
        setCurrentUrl(url);
        useHostedWorkspaceStore.getState().remember(url);
      }
    };
    const failure = (event: Event) => {
      if ((event as Event & { errorCode?: number }).errorCode === -3) return;
      setLoading(false);
      setFailed(true);
    };
    view.addEventListener("did-start-loading", started);
    view.addEventListener("did-stop-loading", finished);
    view.addEventListener("did-navigate", finished);
    view.addEventListener("did-navigate-in-page", finished);
    view.addEventListener("did-fail-load", failure);
    view.addEventListener("render-process-gone", failure);
    container.append(view);
    view.setAttribute("src", url);
    return () => {
      view.removeEventListener("did-start-loading", started);
      view.removeEventListener("did-stop-loading", finished);
      view.removeEventListener("did-navigate", finished);
      view.removeEventListener("did-navigate-in-page", finished);
      view.removeEventListener("did-fail-load", failure);
      view.removeEventListener("render-process-gone", failure);
      view.remove();
      guest.current = null;
    };
  }, []);

  useEffect(() => {
    const url = targetUrl && normalizeHostedWorkspaceUrl(targetUrl);
    if (url && savedUrl && new URL(url).origin === new URL(savedUrl).origin && guest.current) {
      guest.current.setAttribute("src", url);
    }
  }, [targetUrl, savedUrl, navigationVersion]);

  useEffect(() => {
    // A native webview paints above DOM popups; move it out of their way.
    if (guest.current)
      guest.current.style.transform = menuOpen || settingsOpen ? "translateX(-200vw)" : "";
  }, [menuOpen, settingsOpen]);

  const openExternal = () => {
    const url = currentUrl ?? savedUrl;
    if (url) void ensureNativeApi().shell.openExternal(url);
  };

  return (
    <>
      <RouteInsetSurface>
        <RouteSurface>
          <RouteSurfaceHeader>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
              <Button size="sm" variant="ghost" onClick={() => setSettingsOpen(true)}>
                {t("bots:hostedSettingsTitle")}
              </Button>
              <h2 className="mr-auto truncate text-ui-lg font-semibold">
                {t("bots:hostedWorkspaceTitle")}
              </h2>
              <label className="flex items-center gap-2 text-ui-sm">
                <Switch
                  checked={settings.hostedWorkspaceNotifications}
                  onCheckedChange={(checked) =>
                    updateSettings({ hostedWorkspaceNotifications: checked })
                  }
                />
                {t("bots:hostedWorkspaceNotifications")}
              </label>
              {workspaceBase ? (
                <Menu onOpenChange={setMenuOpen}>
                  <MenuTrigger render={<Button size="sm" variant="outline" />}>
                    {t("bots:hostedNavigate")}
                  </MenuTrigger>
                  <ComposerPickerMenuPopup>
                    {destinations.map(([path, key]) => (
                      <MenuItem
                        key={path}
                        onClick={() => navigateWorkspace(`${workspaceBase}/${path}`)}
                      >
                        {t(`bots:${key}`)}
                      </MenuItem>
                    ))}
                  </ComposerPickerMenuPopup>
                </Menu>
              ) : null}
              {devicesUrl ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void guest.current?.loadURL(devicesUrl).catch(() => setFailed(true))
                  }
                >
                  {t("bots:hostedWorkspaceConnectComputer")}
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={() => guest.current?.reload()}>
                {t("bots:hostedWorkspaceReload")}
              </Button>
              <Button size="sm" variant="ghost" onClick={openExternal}>
                {t("bots:hostedWorkspaceOpen")}
              </Button>
            </div>
          </RouteSurfaceHeader>
          <div className="flex min-h-0 flex-1 flex-col">
            {loading ? (
              <div
                role="status"
                className="flex items-center gap-2 border-b border-border px-4 py-2 text-ui-sm"
              >
                <Spinner className="size-4" />
                {t("bots:hostedWorkspaceLoading")}
              </div>
            ) : null}
            {failed ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 border-b border-border px-4 py-3 text-ui-sm"
              >
                <span>{t("bots:hostedWorkspaceLoadFailed")}</span>
                <Button size="sm" variant="outline" onClick={() => guest.current?.reload()}>
                  {t("bots:hostedWorkspaceReload")}
                </Button>
              </div>
            ) : null}
            <div ref={host} className="flex min-h-0 flex-1" />
          </div>
        </RouteSurface>
      </RouteInsetSurface>
      <HostedWorkspaceSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </>
  );
}
