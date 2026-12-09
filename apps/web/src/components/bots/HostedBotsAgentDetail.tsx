// FILE: HostedBotsAgentDetail.tsx
// Purpose: Detail pane for the agent selected on the Bots screen: what needs the owner (links
//          out to agentes.chat only, never an approve button), current and recent work, and
//          the Routines and Presence sections the MCP cannot fill. Conversations (BOT-61) and
//          Memory/wiki (BOT-62) plug in as extra tabs.
// Layer: Bots UI component
// Exports: HostedBotsAgentDetail, HostedBotsAgentDetailTab

import type { HostedBotsAgent, HostedBotsTask } from "@synara/contracts";
import { useMemo, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { DisclosureChevron } from "~/components/ui/DisclosureChevron";
import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";
import { ensureNativeApi } from "~/nativeApi";
import { HostedBotsTaskRow } from "./HostedBotsBoard";
import { splitHostedAgentWork } from "./hostedBotsAgentDetail.logic";

/** An extra tab supplied by a later card (conversations, memory and wiki). */
export interface HostedBotsAgentDetailTab {
  key: string;
  label: string;
  panel: ReactNode;
}

const OVERVIEW_TAB = "overview";

export function HostedBotsAgentDetail({
  agent,
  tasks,
  tabs = [],
  projectLinks,
  className,
}: {
  agent: HostedBotsAgent;
  tasks: readonly HostedBotsTask[];
  tabs?: readonly HostedBotsAgentDetailTab[];
  /** The "Linked projects" section body (BOT-109); omitted when not supplied. */
  projectLinks?: ReactNode;
  className?: string;
}) {
  const { t } = useTranslation();
  const [chosenTab, setTab] = useState(OVERVIEW_TAB);
  const activeTab = tabs.some((tab) => tab.key === chosenTab) ? chosenTab : OVERVIEW_TAB;
  const allTabs = [{ key: OVERVIEW_TAB, label: t("bots:hostedAgentDetailOverview") }, ...tabs];

  // Agent fields are untrusted workspace text: plain text nodes only.
  return (
    <section
      data-slot="hosted-bots-agent-detail"
      aria-label={agent.name}
      className={cn("rounded-2xl border border-border/70 bg-background/45 p-4", className)}
    >
      <header className="min-w-0">
        <h2 className="truncate text-ui-lg font-semibold">{agent.name}</h2>
        <p className="truncate text-ui-sm text-muted-foreground">
          {agent.role || `@${agent.handle}`}
        </p>
      </header>
      {tabs.length > 0 ? (
        <div
          role="tablist"
          aria-label={t("bots:hostedAgentDetailViews")}
          className="mt-3 flex gap-1 border-b border-border/60"
        >
          {allTabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={tab.key === activeTab}
              className={cn(
                "-mb-px border-b-2 border-transparent px-2.5 py-1.5 text-ui-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab.key === activeTab && "border-foreground text-foreground",
              )}
              onClick={() => setTab(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="mt-3" role={tabs.length > 0 ? "tabpanel" : undefined}>
        {activeTab === OVERVIEW_TAB ? (
          <HostedBotsAgentOverview agentId={agent.id} tasks={tasks} projectLinks={projectLinks} />
        ) : (
          tabs.find((tab) => tab.key === activeTab)?.panel
        )}
      </div>
    </section>
  );
}

function HostedBotsAgentOverview({
  agentId,
  tasks,
  projectLinks,
}: {
  agentId: string;
  tasks: readonly HostedBotsTask[];
  projectLinks: ReactNode;
}) {
  const { t } = useTranslation();
  const work = useMemo(() => splitHostedAgentWork(agentId, tasks), [agentId, tasks]);
  const empty = (
    <p className="px-3 text-ui-sm text-muted-foreground">{t("bots:hostedOverviewEmpty")}</p>
  );

  return (
    <div className="flex flex-col gap-2">
      {work.needsYou.length > 0 ? (
        <HostedBotsDetailSection
          sectionKey="needs"
          title={t("bots:hostedBoardNeedsYou")}
          count={work.needsYou.length}
        >
          <ul className="flex flex-col">
            {work.needsYou.map((task) => (
              <HostedBotsNeedsYouRow key={task.id} task={task} />
            ))}
          </ul>
        </HostedBotsDetailSection>
      ) : null}
      <HostedBotsDetailSection
        sectionKey="now"
        title={t("bots:hostedAgentDetailNow")}
        count={work.now.length}
      >
        {work.now.length ? (
          <div role="list" className="flex flex-col">
            {work.now.map((task) => (
              <HostedBotsTaskRow key={task.id} task={task} showAgent={false} />
            ))}
          </div>
        ) : (
          empty
        )}
      </HostedBotsDetailSection>
      <HostedBotsDetailSection
        sectionKey="recent"
        title={t("bots:hostedAgentDetailRecent")}
        count={work.recent.length}
      >
        {work.recent.length ? (
          <div role="list" className="flex flex-col">
            {work.recent.map((task) => (
              <HostedBotsTaskRow key={task.id} task={task} showAgent={false} />
            ))}
          </div>
        ) : (
          empty
        )}
      </HostedBotsDetailSection>
      {projectLinks ? (
        <HostedBotsDetailSection sectionKey="projects" title={t("bots:hostedProjectLinks")}>
          {projectLinks}
        </HostedBotsDetailSection>
      ) : null}
      {/* Routines and Presence have no MCP source (D15: accepted gap). */}
      <HostedBotsDetailSection
        sectionKey="routines"
        title={t("bots:hostedAgentDetailRoutines")}
        defaultOpen={false}
      >
        <p className="px-3 text-ui-sm text-muted-foreground">
          {t("bots:hostedAgentDetailUnavailable")}
        </p>
      </HostedBotsDetailSection>
      <HostedBotsDetailSection
        sectionKey="presence"
        title={t("bots:hostedAgentDetailPresence")}
        defaultOpen={false}
      >
        <p className="px-3 text-ui-sm text-muted-foreground">
          {t("bots:hostedAgentDetailUnavailable")}
        </p>
      </HostedBotsDetailSection>
    </div>
  );
}

/** "Needs you" rows only link out: approving and answering happen in agentes.chat. */
function HostedBotsNeedsYouRow({ task }: { task: HostedBotsTask }) {
  const { t } = useTranslation();
  const url = task.url;
  return (
    <li className="flex min-h-10.5 items-center gap-3 rounded-xl px-3">
      <span className="min-w-0 flex-1 truncate py-2.5 text-ui">{task.title}</span>
      {url ? (
        <Button
          size="xs"
          variant="ghost"
          className="shrink-0"
          aria-label={t("bots:hostedTaskOpenExternalNamed", { value0: task.title })}
          onClick={() => void ensureNativeApi().shell.openExternal(url)}
        >
          {t("bots:hostedTaskOpenExternal")}
        </Button>
      ) : null}
    </li>
  );
}

function HostedBotsDetailSection({
  sectionKey,
  title,
  count,
  defaultOpen = true,
  children,
}: {
  sectionKey: string;
  title: string;
  count?: number;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-section={sectionKey}>
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 rounded-lg px-3 py-1.5 text-left text-ui-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <DisclosureChevron open={open} />
        <span>{title}</span>
        {count !== undefined ? <span className="tabular-nums">{count}</span> : null}
      </CollapsibleTrigger>
      <CollapsiblePanel>{children}</CollapsiblePanel>
    </Collapsible>
  );
}
