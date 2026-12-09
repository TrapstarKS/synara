import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import type { HostedBotsOverview, McpConnectorStatus } from "@synara/contracts";
import { BotsDashboard } from "~/components/BotsDashboard";
import { RouteInsetSurface } from "~/components/RouteInsetSurface";
import { RouteSurface, RouteSurfaceHeader } from "~/components/RouteSurface";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useTranslation } from "~/i18n";
import { hostedBotsQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import {
  HostedBotsState,
  resolveHostedBotsScreenState,
  useHostedBotsNotices,
} from "./HostedBotsState";
import { useHostedBotsConnector } from "./useHostedBotsConnector";

type HostedBotsPane = "overview" | "settings";

/** Native Bots screen: reads the hosted workspace over `server.readHostedBots`, no webview. */
export function HostedBotsView() {
  const { t } = useTranslation();
  const { savedUrl, connectorId, connectorStatus, connectorsPending, connectorsError } =
    useHostedBotsConnector();
  const [chosenPane, setPane] = useState<HostedBotsPane | null>(null);
  // Without a saved address there is nothing to read; setup is the only useful pane.
  const pane = chosenPane ?? (savedUrl ? "overview" : "settings");

  return (
    <RouteInsetSurface>
      <RouteSurface>
        <RouteSurfaceHeader>
          <h1 className="min-w-0 flex-1 truncate text-ui-lg font-semibold">{t("bots:title")}</h1>
          {pane === "overview" ? (
            <Button size="sm" variant="ghost" onClick={() => setPane("settings")}>
              {t("bots:hostedBotsSettings")}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setPane("overview")}>
              {t("bots:hostedWorkspaceBack")}
            </Button>
          )}
        </RouteSurfaceHeader>
        <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {pane === "settings" ? (
            <BotsDashboard />
          ) : (
            <div className="mx-auto w-full max-w-5xl p-4 sm:p-6">
              <HostedBotsOverviewPane
                savedUrl={savedUrl}
                connectorId={connectorId}
                connectorStatus={connectorStatus}
                connectorsPending={connectorsPending}
                connectorsError={connectorsError}
                onOpenSettings={() => setPane("settings")}
              />
            </div>
          )}
        </main>
      </RouteSurface>
    </RouteInsetSurface>
  );
}

function HostedBotsOverviewPane({
  savedUrl,
  connectorId,
  connectorStatus,
  connectorsPending,
  connectorsError,
  onOpenSettings,
}: {
  savedUrl: string | null;
  connectorId: string | null;
  connectorStatus: McpConnectorStatus | null;
  connectorsPending: boolean;
  connectorsError: unknown;
  onOpenSettings: () => void;
}) {
  const overview = useQuery(hostedBotsQueryOptions.overview(connectorId));
  const notices = useHostedBotsNotices(savedUrl);

  if (!connectorId && connectorsPending) return <HostedBotsLoading />;
  if (connectorId && overview.isPending) return <HostedBotsLoading />;
  const state = resolveHostedBotsScreenState({
    connectorId,
    connectorStatus,
    connectorsError,
    overviewError: overview.error,
    overview: overview.data,
  });
  return (
    <div className="flex flex-col gap-4">
      {notices.map((notice) => (
        <HostedBotsState
          key={notice}
          state={notice}
          workspaceUrl={savedUrl}
          onOpenSettings={onOpenSettings}
        />
      ))}
      {state ? (
        <HostedBotsState
          state={state}
          workspaceUrl={savedUrl}
          retrying={overview.isFetching}
          onOpenSettings={onOpenSettings}
          onRetry={() => void overview.refetch()}
        />
      ) : overview.data ? (
        <HostedBotsLayout overview={overview.data} />
      ) : null}
    </div>
  );
}

function HostedBotsLoading() {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex items-center gap-2 text-ui-sm">
      <Spinner className="size-4" />
      {t("bots:hostedWorkspaceLoading")}
    </div>
  );
}

/** Slots for the board (BOT-58), agents and channels (BOT-59) and detail (BOT-60). */
function HostedBotsLayout({ overview }: { overview: HostedBotsOverview }) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <HostedBotsSlot slot="board" className="lg:col-span-2" title={t("bots:hostedTasks")}>
        {overview.tasks.length}
      </HostedBotsSlot>
      <HostedBotsSlot slot="agents" title={t("bots:hostedAgents")}>
        {overview.agents.length}
      </HostedBotsSlot>
      <HostedBotsSlot slot="channels" title={t("bots:hostedChannels")}>
        {overview.channels.length}
      </HostedBotsSlot>
    </div>
  );
}

function HostedBotsSlot({
  slot,
  title,
  className,
  children,
}: {
  slot: string;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      data-slot={`hosted-bots-${slot}`}
      aria-label={title}
      className={cn("rounded-2xl border border-border/70 bg-background/45 p-4", className)}
    >
      <h2 className="text-ui font-medium">{title}</h2>
      <p className="mt-2 text-ui-lg font-semibold tabular-nums">{children}</p>
    </section>
  );
}
