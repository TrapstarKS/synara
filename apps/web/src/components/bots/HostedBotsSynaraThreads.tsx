import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { HostedBotsSynaraThread } from "@synara/contracts";
import { SidebarThreadRowContent } from "~/components/SidebarThreadRowContent";
import { Spinner } from "~/components/ui/spinner";
import { useTranslation } from "~/i18n";
import { hostedBotsQueryOptions } from "~/lib/serverReactQuery";
import { useStore } from "~/store";
import { useShallow } from "zustand/react/shallow";

const NO_THREADS: ReadonlyArray<HostedBotsSynaraThread> = [];

/**
 * Synara threads that external integrations created or continued (BOT-63). The
 * server sends ids only; each row renders from this client's own thread state, so
 * threads this client cannot see are left out.
 */
export function HostedBotsSynaraThreads({ connectorId }: { connectorId: string | null }) {
  const { t } = useTranslation();
  const query = useQuery(hostedBotsQueryOptions.synaraThreads(connectorId));
  const entries = query.data?.threads ?? NO_THREADS;
  // Only rows this client knows; shallow-compared so unrelated thread updates do not re-render.
  const rows = useStore(
    useShallow((state) =>
      entries.filter((entry) => state.sidebarThreadSummaryById[entry.threadId] !== undefined),
    ),
  );

  if (query.isPending) {
    return (
      <div role="status" className="flex items-center gap-2 text-ui-sm text-muted-foreground">
        <Spinner className="size-4" />
        {t("bots:hostedWorkspaceLoading")}
      </div>
    );
  }
  if (query.isError) {
    return (
      <p role="alert" className="text-ui-sm text-destructive">
        {t("bots:hostedSynaraThreadsFailed")}
      </p>
    );
  }
  if (rows.length === 0) {
    return <p className="text-ui-sm text-muted-foreground">{t("bots:hostedSynaraThreadsEmpty")}</p>;
  }
  return (
    <ul className="flex flex-col gap-0.5">
      {rows.map((entry) => (
        <HostedBotsSynaraThreadRow key={entry.threadId} entry={entry} />
      ))}
    </ul>
  );
}

function HostedBotsSynaraThreadRow({ entry }: { entry: HostedBotsSynaraThread }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const thread = useStore((state) => state.sidebarThreadSummaryById[entry.threadId]);
  if (!thread) return null;
  const originLabel = t(
    entry.origin === "created"
      ? "bots:hostedSynaraThreadCreated"
      : "bots:hostedSynaraThreadContinued",
    { integration: entry.integrationName },
  );
  return (
    <li data-thread-id={entry.threadId}>
      <button
        type="button"
        aria-label={t("bots:hostedSynaraThreadOpen", { title: thread.title })}
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
        onClick={() => void navigate({ to: "/$threadId", params: { threadId: entry.threadId } })}
      >
        <SidebarThreadRowContent
          thread={thread}
          terminalEntryPoint={false}
          terminalStatus={null}
          terminalCount={0}
          isActive={false}
          variant="standard"
          suffix={
            <span className="max-w-[45%] shrink-0 truncate text-ui-xs text-muted-foreground">
              {originLabel}
            </span>
          }
        />
      </button>
    </li>
  );
}
