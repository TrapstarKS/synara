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
import { hostedWorkspaceDevicesUrl } from "~/lib/hostedWorkspaceUrl";
import { ensureNativeApi } from "~/nativeApi";

interface WorkspaceWebview extends HTMLElement {
  getURL(): string;
  loadURL(url: string): Promise<void>;
  reload(): void;
}

export function HostedWorkspacePanel() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const targetUrl = useHostedWorkspaceStore((state) => state.targetUrl);
  const savedUrl = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const initialUrl = useRef(normalizeHostedWorkspaceUrl(targetUrl ?? "") ?? savedUrl);
  const host = useRef<HTMLDivElement>(null);
  const guest = useRef<WorkspaceWebview | null>(null);
  const [currentUrl, setCurrentUrl] = useState(savedUrl);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const devicesUrl = currentUrl ? hostedWorkspaceDevicesUrl(currentUrl) : null;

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
    view.setAttribute("aria-label", t("bots:hostedWorkspaceTitle"));
    const started = () => {
      setLoading(true);
      setFailed(false);
    };
    const finished = () => {
      setLoading(false);
      const url = normalizeHostedWorkspaceUrl(view.getURL());
      if (url) setCurrentUrl(url);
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
      view.remove();
      guest.current = null;
    };
  }, [t]);

  useEffect(() => {
    const url = targetUrl && normalizeHostedWorkspaceUrl(targetUrl);
    if (url && guest.current) {
      guest.current.setAttribute("src", url);
    }
  }, [targetUrl]);

  const openExternal = () => {
    const url = currentUrl ?? savedUrl;
    if (url) void ensureNativeApi().shell.openExternal(url);
  };

  return (
    <RouteInsetSurface>
      <RouteSurface>
        <RouteSurfaceHeader>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 [-webkit-app-region:no-drag]">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => useHostedWorkspaceStore.getState().close()}
            >
              {t("bots:hostedWorkspaceBack")}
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
            {devicesUrl ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void guest.current?.loadURL(devicesUrl).catch(() => setFailed(true))}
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
  );
}
