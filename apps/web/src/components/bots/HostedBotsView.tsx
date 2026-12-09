import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import type { ExternalMcpBotBinding, HostedBotsOverview } from "@synara/contracts";
import { BotsDashboard } from "~/components/BotsDashboard";
import { RouteInsetSurface } from "~/components/RouteInsetSurface";
import { RouteSurface, RouteSurfaceHeader } from "~/components/RouteSurface";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useTranslation } from "~/i18n";
import { hostedBotsQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { HostedBotsAgentDetail } from "./HostedBotsAgentDetail";
import { HostedBotsAgents, HostedBotsChannels } from "./HostedBotsAgents";
import { HostedBotsBoard } from "./HostedBotsBoard";
import { HostedBotsLinkDialog } from "./HostedBotsLinkDialog";
import { HostedBotsProjectLinks } from "./HostedBotsProjectLinks";
import { HostedBotsDestinations } from "./HostedBotsDestinations";
import { HostedBotsConversation } from "./HostedBotsConversation";
import { HostedBotsKnowledge } from "./HostedBotsKnowledge";
import { HostedBotsSynaraThreads } from "./HostedBotsSynaraThreads";
import { useHostedBotsConnector } from "./useHostedBotsConnector";
import { useHostedBotsSelectedAgent } from "./useHostedBotsSelectedAgent";

type HostedBotsPane = "overview" | "settings";

/** Native Bots screen: reads the hosted workspace over `server.readHostedBots`, no webview. */
export function HostedBotsView() {
  const { t } = useTranslation();
  const { savedUrl, connectorId, connectorsPending } = useHostedBotsConnector();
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
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-4 sm:p-6">
              <HostedBotsOverviewPane
                connectorId={connectorId}
                connectorsPending={connectorsPending}
                onOpenSettings={() => setPane("settings")}
              />
              {/* BOT-67: push destinations are local server state, independent of the connector. */}
              <HostedBotsDestinations />
            </div>
          )}
        </main>
      </RouteSurface>
    </RouteInsetSurface>
  );
}

function HostedBotsOverviewPane({
  connectorId,
  connectorsPending,
  onOpenSettings,
}: {
  connectorId: string | null;
  connectorsPending: boolean;
  onOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  const overview = useQuery(hostedBotsQueryOptions.overview(connectorId));

  // BOT-65 replaces these placeholders with the full empty/error/gate states.
  if (!connectorId) {
    if (connectorsPending) return <HostedBotsLoading />;
    return (
      <div className="flex flex-col items-start gap-3" data-slot="hosted-bots-state">
        <p className="text-ui text-muted-foreground">{t("bots:hostedBotsNoConnector")}</p>
        <Button size="sm" variant="outline" onClick={onOpenSettings}>
          {t("bots:hostedBotsOpenSettings")}
        </Button>
      </div>
    );
  }
  if (overview.isPending) return <HostedBotsLoading />;
  if (overview.isError) {
    return (
      <div className="flex flex-col items-start gap-3" data-slot="hosted-bots-state">
        <p role="alert" className="text-ui-sm text-destructive">
          {t("bots:hostedOverviewFailed")}
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={overview.isFetching}
          onClick={() => void overview.refetch()}
        >
          {t("bots:hostedWorkspaceReload")}
        </Button>
      </div>
    );
  }
  return <HostedBotsLayout connectorId={connectorId} overview={overview.data} />;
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

/** Slots for the board (BOT-58), agents and channels (BOT-59), Synara threads (BOT-63) and detail (BOT-60). */
function HostedBotsLayout({
  overview,
  connectorId,
}: {
  overview: HostedBotsOverview;
  connectorId: string;
}) {
  const { t } = useTranslation();
  const [selectedAgentId, selectAgent] = useHostedBotsSelectedAgent();
  const selectedAgent = overview.agents.find((agent) => agent.id === selectedAgentId) ?? null;
  // The link dialog (BOT-110): null binding creates a link, a binding edits it.
  const [linkDialog, setLinkDialog] = useState<{
    readonly agentId: string;
    readonly binding: ExternalMcpBotBinding | null;
  } | null>(null);
  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <HostedBotsBoard tasks={overview.tasks} className="lg:col-span-2" />
      <HostedBotsSlot slot="agents" title={t("bots:hostedAgents")}>
        <HostedBotsAgents
          agents={overview.agents}
          tasks={overview.tasks}
          selectedAgentId={selectedAgentId}
          onSelectAgent={selectAgent}
        />
      </HostedBotsSlot>
      <HostedBotsSlot slot="channels" title={t("bots:hostedChannels")}>
        <HostedBotsChannels channels={overview.channels} />
      </HostedBotsSlot>
      <HostedBotsSlot
        slot="synara-threads"
        title={t("bots:hostedSynaraThreads")}
        className="lg:col-span-3"
      >
        <HostedBotsSynaraThreads connectorId={connectorId} />
      </HostedBotsSlot>
      {selectedAgent ? (
        <HostedBotsAgentDetail
          key={selectedAgent.id}
          agent={selectedAgent}
          tasks={overview.tasks}
          projectLinks={
            <HostedBotsProjectLinks
              agentId={selectedAgent.id}
              onLinkProject={() => setLinkDialog({ agentId: selectedAgent.id, binding: null })}
              onEditLink={(binding) => setLinkDialog({ agentId: selectedAgent.id, binding })}
            />
          }
          tabs={[
            {
              key: "conversations",
              label: t("bots:hostedAgentDetailConversations"),
              panel: (
                <HostedBotsConversation
                  connectorId={connectorId}
                  agentName={selectedAgent.name}
                  channels={overview.channels}
                />
              ),
            },
            {
              key: "knowledge",
              label: t("bots:hostedAgentDetailKnowledge"),
              panel: <HostedBotsKnowledge connectorId={connectorId} />,
            },
          ]}
          className="lg:col-span-3"
        />
      ) : null}
      {selectedAgent ? (
        <HostedBotsLinkDialog
          open={linkDialog?.agentId === selectedAgent.id}
          onOpenChange={(open) => {
            if (!open) setLinkDialog(null);
          }}
          agent={{ id: selectedAgent.id, name: selectedAgent.name }}
          binding={linkDialog?.binding ?? null}
        />
      ) : null}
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
      <div className="mt-2">{children}</div>
    </section>
  );
}
