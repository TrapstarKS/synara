import { useQuery } from "@tanstack/react-query";
import { useAppSettings } from "~/appSettings";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";
import { useTranslation } from "~/i18n";
import { mcpConnectorsQueryOptions } from "~/lib/mcpConnectorsReactQuery";
import { canEmbedHostedWorkspace, normalizeHostedWorkspaceUrl } from "~/lib/hostedWorkspaceUrl";
import { ensureNativeApi } from "~/nativeApi";

export function HostedWorkspaceOverview() {
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const currentUrl = useHostedWorkspaceStore((state) => state.currentUrl);
  const saved = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const connectors = useQuery(mcpConnectorsQueryOptions());
  const connector = connectors.data?.find(
    (entry) =>
      entry.transport !== "stdio" &&
      (entry.url === (saved ? new URL("/mcp", saved).href : null) ||
        entry.url === (saved ? new URL(saved).origin : null)) &&
      entry.status === "connected",
  );
  const overview = useQuery({
    queryKey: ["hostedWorkspace", connector?.connectorId],
    enabled: Boolean(connector),
    queryFn: () =>
      ensureNativeApi().server.readHostedWorkspace({ connectorId: connector!.connectorId }),
    staleTime: 30_000,
    retry: false,
  });
  if (!saved || !connector) return null;
  const firstUrl = [...(overview.data?.channels ?? []), ...(overview.data?.tasks ?? [])].find(
    (entry) => entry.url,
  )?.url;
  const workspaceUrl =
    firstUrl ??
    (currentUrl && new URL(currentUrl).origin === new URL(saved).origin ? currentUrl : saved);
  const org = /^\/org\/([\w-]+)(?:\/|$)/.exec(new URL(workspaceUrl).pathname)?.[1];
  const open = (url: string) => {
    if (canEmbedHostedWorkspace(url)) useHostedWorkspaceStore.getState().show(url);
    else void ensureNativeApi().shell.openExternal(url);
  };
  const agentUrl = (id: string) =>
    org ? new URL(`/org/${org}/dm/agent/${id}`, saved).href : saved;

  return (
    <section
      className="rounded-2xl border border-border/70 bg-background/45 p-4 sm:p-5"
      aria-labelledby="hosted-overview-title"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 id="hosted-overview-title" className="text-ui-lg font-semibold">
          {t("bots:hostedOverviewTitle")}
        </h2>
        <Button
          size="sm"
          variant="ghost"
          disabled={overview.isFetching}
          onClick={() => void overview.refetch()}
        >
          {t("bots:hostedWorkspaceReload")}
        </Button>
      </div>
      {overview.isPending ? (
        <div role="status" className="mt-4 flex gap-2 text-ui-sm">
          <Spinner className="size-4" />
          {t("bots:hostedWorkspaceLoading")}
        </div>
      ) : overview.isError ? (
        <p role="alert" className="mt-3 text-ui-sm text-destructive">
          {t("bots:hostedOverviewFailed")}
        </p>
      ) : (
        <div className="mt-4 grid gap-5 lg:grid-cols-3">
          <div>
            <h3 className="text-ui font-medium">{t("bots:hostedAgents")}</h3>
            <div className="mt-2 space-y-2">
              {overview.data.agents.map((agent) => (
                <button
                  key={agent.id}
                  disabled={!agent.canMessage}
                  className="block w-full rounded-xl border border-border/60 px-3 py-2 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  onClick={() => open(agentUrl(agent.id))}
                >
                  <span className="block text-ui-sm font-medium">{agent.name}</span>
                  <span className="block truncate text-ui-xs text-muted-foreground">
                    {agent.role || `@${agent.handle}`}
                  </span>
                </button>
              ))}
              {!overview.data.agents.length && (
                <p className="text-ui-sm text-muted-foreground">{t("bots:hostedOverviewEmpty")}</p>
              )}
            </div>
          </div>
          <div>
            <h3 className="text-ui font-medium">{t("bots:hostedChannels")}</h3>
            <div className="mt-2 space-y-2">
              {overview.data.channels.map((channel) => (
                <Button
                  key={channel.id}
                  className="w-full justify-start"
                  size="sm"
                  variant="outline"
                  disabled={!channel.url}
                  onClick={() => channel.url && open(channel.url)}
                >
                  #{channel.name}
                </Button>
              ))}
              {!overview.data.channels.length && (
                <p className="text-ui-sm text-muted-foreground">{t("bots:hostedOverviewEmpty")}</p>
              )}
            </div>
          </div>
          <div>
            <h3 className="text-ui font-medium">{t("bots:hostedTasks")}</h3>
            <div className="mt-2 space-y-2">
              {overview.data.tasks.slice(0, 10).map((task) => (
                <button
                  key={task.id}
                  disabled={!task.url}
                  className="block w-full rounded-xl border border-border/60 px-3 py-2 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  onClick={() => task.url && open(task.url)}
                >
                  <span className="block text-ui-sm font-medium">
                    {task.agentName || t("bots:hostedTasks")}
                  </span>
                  <span className="block text-ui-xs text-muted-foreground">{task.status}</span>
                </button>
              ))}
              {!overview.data.tasks.length && (
                <p className="text-ui-sm text-muted-foreground">{t("bots:hostedOverviewEmpty")}</p>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
