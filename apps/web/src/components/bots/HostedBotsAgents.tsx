import type { HostedBotsAgent, HostedBotsChannel, HostedBotsTask } from "@synara/contracts";
import { useMemo } from "react";
import { Button } from "~/components/ui/button";
import { StatusChip } from "~/components/ui/status-chip";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";
import { ensureNativeApi } from "~/nativeApi";
import { deriveHostedAgentStates, type HostedAgentState } from "./hostedBotsAgents.logic";

const STATE_TONE: Record<HostedAgentState, string> = {
  needsYou: "bg-warning/14 text-warning",
  busy: "bg-info/12 text-info",
  idle: "bg-muted text-muted-foreground",
};

const STATE_LABEL_KEY = {
  needsYou: "bots:hostedAgentStateNeedsYou",
  busy: "bots:hostedAgentStateBusy",
  idle: "bots:hostedAgentStateIdle",
} as const satisfies Record<HostedAgentState, string>;

/**
 * Agents of the hosted workspace with a state derived from their tasks. Choosing an agent
 * selects it for the detail pane; choosing it again clears the selection. Every text field
 * is untrusted remote data and renders as plain text.
 */
export function HostedBotsAgents({
  agents,
  tasks,
  selectedAgentId,
  onSelectAgent,
}: {
  agents: readonly HostedBotsAgent[];
  tasks: readonly HostedBotsTask[];
  selectedAgentId: string | null;
  onSelectAgent: (agentId: string | null) => void;
}) {
  const { t } = useTranslation();
  const states = useMemo(() => deriveHostedAgentStates(agents, tasks), [agents, tasks]);
  if (!agents.length) {
    return <p className="text-ui-sm text-muted-foreground">{t("bots:hostedOverviewEmpty")}</p>;
  }
  return (
    <ul className="space-y-2">
      {agents.map((agent) => {
        const state = states.get(agent.id) ?? "idle";
        const selected = agent.id === selectedAgentId;
        return (
          <li key={agent.id}>
            <button
              type="button"
              aria-pressed={selected}
              data-agent-state={state}
              className={cn(
                "flex w-full items-center gap-3 rounded-xl border border-border/60 px-3 py-2 text-left hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                selected && "border-ring bg-muted/50",
              )}
              onClick={() => onSelectAgent(selected ? null : agent.id)}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui-sm font-medium">{agent.name}</span>
                <span className="block truncate text-ui-xs text-muted-foreground">
                  {agent.role || `@${agent.handle}`}
                </span>
              </span>
              <StatusChip variant="pill" pulse={state === "busy"} className={STATE_TONE[state]}>
                {t(STATE_LABEL_KEY[state])}
              </StatusChip>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Channels where the bots take requests; each opens in the workspace, outside Synara. */
export function HostedBotsChannels({ channels }: { channels: readonly HostedBotsChannel[] }) {
  const { t } = useTranslation();
  if (!channels.length) {
    return <p className="text-ui-sm text-muted-foreground">{t("bots:hostedOverviewEmpty")}</p>;
  }
  return (
    <ul className="space-y-2">
      {channels.map((channel) => (
        <li key={channel.id}>
          <Button
            className="w-full justify-start"
            size="sm"
            variant="outline"
            disabled={!channel.url}
            onClick={() => channel.url && void ensureNativeApi().shell.openExternal(channel.url)}
          >
            <span className="min-w-0 truncate">#{channel.name}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
}
