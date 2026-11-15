import { useTranslation } from "~/i18n";
import { RouteInsetSurface } from "~/components/RouteInsetSurface";
import { RouteSurface, RouteSurfaceHeader } from "~/components/RouteSurface";
import { HostedWorkspaceSettingsContent } from "~/components/HostedWorkspaceSettings";

/** Setup and browser fallback for the hosted workspace. Desktop opens it directly. */
export function BotsDashboard() {
  const { t } = useTranslation();
  return (
    <RouteInsetSurface>
      <RouteSurface>
        <RouteSurfaceHeader>
          <h1 className="text-ui-lg font-semibold">{t("bots:hostedWorkspaceTitle")}</h1>
        </RouteSurfaceHeader>
        <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
            <HostedWorkspaceSettingsContent />
          </div>
        </main>
      </RouteSurface>
    </RouteInsetSurface>
  );
}
