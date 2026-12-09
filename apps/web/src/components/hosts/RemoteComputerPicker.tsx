import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "~/i18n";
import {
  fetchRemoteComputers,
  isRemoteComputerPage,
  readRemoteComputerDirectory,
  remoteComputerUrl,
} from "~/lib/hosts/remoteComputers";
import { prepareRemoteComputerNavigation } from "~/lib/hosts/remoteComputerNavigation";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ComputerPicker } from "./ComputerPicker";
import { PeerThreadPicker, type PeerThreadSourceProject } from "./PeerThreadPicker";

/**
 * The proxied page and the desktop directory keep switching computers as before.
 * Outside the proxied page, the native variant starts threads on paired peers in
 * this same window (DEV-56).
 */
export function RemoteComputerPicker({
  sourceProject = null,
}: {
  sourceProject?: PeerThreadSourceProject | null;
}) {
  return (
    <>
      <DirectoryRemoteComputerPicker />
      {isRemoteComputerPage() ? null : <PeerThreadPicker sourceProject={sourceProject} />}
    </>
  );
}

function DirectoryRemoteComputerPicker() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState(false);
  const proxied = isRemoteComputerPage();
  const bridge = window.desktopBridge;
  const enabled = proxied || Boolean(bridge?.getRemoteComputers);
  const directory = useQuery({
    queryKey: ["remote-computers", proxied ? "proxy" : "desktop"],
    enabled,
    staleTime: 5_000,
    refetchInterval: 10_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async ({ signal }) =>
      proxied
        ? fetchRemoteComputers(signal)
        : readRemoteComputerDirectory(await bridge!.getRemoteComputers!()),
  });
  if (!enabled || (!proxied && !directory.data && !directory.isError)) return null;
  if (!proxied && directory.data && directory.data.hosts.length <= 1) return null;

  const currentId = directory.data?.host ?? "local";
  const selected = directory.data?.hosts.find((host) => host.id === currentId);
  const select = async (computerId: string) => {
    if (switching || directory.isError || computerId === currentId) return;
    if (!directory.data?.hosts.some((host) => host.id === computerId && host.online)) return;
    setSwitching(true);
    setSwitchError(false);
    try {
      if (proxied) {
        if (!(await prepareRemoteComputerNavigation(queryClient))) {
          toastManager.add({
            type: "error",
            title: t("common:couldNotSaveEditorChanges"),
            description: t("common:yourDraftIsPreservedResolveTheSaveErrorIn"),
          });
          return;
        }
        window.location.assign(remoteComputerUrl(computerId));
      } else {
        // DEV-70: the desktop app opens the Devices page instead of the separate window.
        await navigate({ to: "/devices" });
      }
    } catch {
      setSwitchError(true);
    } finally {
      setSwitching(false);
    }
  };
  const computers = directory.data?.hosts.map((host) => ({
    id: host.id,
    label: host.name,
    detail: [host.os, host.online ? t("chat:connected") : t("workspace:remoteComputers_offline")]
      .filter(Boolean)
      .join(" · "),
    available: host.online && !directory.isError,
  }));

  return (
    <div
      data-synara-computer-picker="true"
      className="min-w-0 border-b px-2 py-2 [-webkit-app-region:no-drag]"
    >
      {computers?.length ? (
        <>
          <ComputerPicker
            computers={computers}
            value={currentId}
            disabled={switching}
            onChange={(id) => void select(id)}
            purpose={t("workspace:activityGroup_computer")}
            unavailableLabel={t("workspace:remoteComputers_unavailable")}
            className="w-full max-w-none text-left sm:max-w-none"
          />
          {selected ? (
            <p className="px-1.5 text-ui-xs text-muted-foreground">
              {directory.isError
                ? t("workspace:remoteComputers_unavailable")
                : selected.online
                  ? t("chat:connected")
                  : t("workspace:remoteComputers_offline")}
            </p>
          ) : null}
        </>
      ) : (
        <p role="status" className="px-1.5 text-ui-sm text-muted-foreground">
          {directory.isPending
            ? t("workspace:remoteComputers_loading")
            : t("workspace:remoteComputers_unavailable")}
        </p>
      )}
      {directory.isError || switchError ? (
        <div role="alert" className="px-1.5 pt-1 text-ui-xs text-muted-foreground">
          <p>
            {t(
              switchError
                ? "workspace:remoteComputers_switchError"
                : "workspace:remoteComputers_loadError",
            )}
          </p>
          {directory.isError ? (
            <Button
              variant="ghost"
              size="xs"
              disabled={directory.isFetching}
              onClick={() => void directory.refetch()}
            >
              {t("common:common_retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
