// FILE: DevicesPage.tsx
// Purpose: The Devices route (#10, DEV-59): the companion's paired computers, managed by the
//          shared `DevicesComputersManager` (also in Settings › Devices), and below them every
//          computer's threads by state (DEV-60, `DevicesThreadsSection`), each block headed by
//          its computer with the same remove, rename and pair-again handlers (DEV-61). The rail
//          no longer links here: the sidebar's All devices view lists the threads.
// Layer: Route UI component
// Exports: DevicesPage, peersAddInputFromText

import { RouteInsetSurface } from "~/components/RouteInsetSurface";
import { RouteSurface, RouteSurfaceHeader } from "~/components/RouteSurface";
import { useTranslation } from "~/i18n";
import { DevicesComputersManager } from "./DevicesComputersManager";
import { DevicesThreadsSection, type DevicesThreadOpenTarget } from "./DevicesThreadsSection";

export { peersAddInputFromText } from "./DevicesComputersManager";

export function DevicesPage({
  onOpenThread,
}: {
  onOpenThread: (target: DevicesThreadOpenTarget) => void;
}) {
  const { t } = useTranslation();
  return (
    <RouteInsetSurface>
      <RouteSurface>
        <RouteSurfaceHeader>
          <h1 className="text-ui-lg font-semibold">{t("settings:devicesTitle")}</h1>
        </RouteSurfaceHeader>
        <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 sm:p-6">
            <DevicesComputersManager>
              {(computers) => (
                <DevicesThreadsSection
                  onOpenThread={onOpenThread}
                  removingPeerId={computers.removingPeerId}
                  onRemovePeer={(environment) => computers.removePeer(environment.peerId)}
                  renamingPeerId={computers.renamingPeerId}
                  onRenamePeer={(environment) => computers.renamePeer(environment.peerId)}
                  onPairAgain={(environment) => computers.pairAgain(environment.peerId)}
                />
              )}
            </DevicesComputersManager>
          </div>
        </main>
      </RouteSurface>
    </RouteInsetSurface>
  );
}
