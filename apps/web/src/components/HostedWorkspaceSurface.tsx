import { useLocation } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";
import { useAppSettings } from "~/appSettings";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";
import { HostedWorkspacePanel } from "./HostedWorkspacePanel";

/** Keep the guest page alive while the user works in other Synara routes. */
export function HostedWorkspaceSurface({ children }: { children: ReactNode }) {
  const onBots = useLocation({ select: (location) => location.pathname === "/bots" });
  const open = useHostedWorkspaceStore((state) => state.open);
  const { settings } = useAppSettings();
  const active = onBots && open;
  const [visited, setVisited] = useState(active);
  useEffect(() => {
    if (active) setVisited(true);
  }, [active]);
  useEffect(() => {
    const bridge = window.desktopBridge?.hostedWorkspace;
    void bridge?.setVisible(active).catch(() => undefined);
    return () => {
      void bridge?.setVisible(false).catch(() => undefined);
    };
  }, [active]);
  return (
    <>
      <div className={active ? "hidden" : "contents"}>{children}</div>
      {visited || active ? (
        <div
          className={
            active
              ? "flex min-h-0 min-w-0 flex-1"
              : "pointer-events-none absolute -left-[10000px] h-px w-px overflow-hidden opacity-0"
          }
          aria-hidden={!active}
          inert={!active}
        >
          <HostedWorkspacePanel key={settings.hostedWorkspaceUrl} />
        </div>
      ) : null}
    </>
  );
}
