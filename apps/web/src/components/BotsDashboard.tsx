// FILE: BotsDashboard.tsx
// Purpose: Show configured Hub coordinators as Bots, with their existing thread,
//          settings, and lifecycle controls.
// Layer: Route UI component
// Exports: BotsDashboard

import type { ProjectAgentSummary, ProjectId, ThreadId } from "@synara/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { GroupSettingsDialog } from "~/components/chat/group/GroupSettingsDialog";
import { GroupConnectionsSection } from "~/components/chat/group/GroupConnectionsSection";
import { HostedWorkspaceCard } from "~/components/HostedWorkspaceCard";
import { HostedWorkspacePanel } from "~/components/HostedWorkspacePanel";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";
import { resolveCoordinatorAppearance } from "~/components/chat/group/coordinatorAppearance";
import { useProjectAgent } from "~/components/chat/project/useProjectAgent";
import { useProjectAgentSummaries } from "~/components/chat/project/useProjectAgentSummaries";
import { RouteInsetSurface } from "~/components/RouteInsetSurface";
import { RouteSurface, RouteSurfaceHeader } from "~/components/RouteSurface";
import { RenameDialog } from "~/components/RenameDialog";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { activateThreadWhenHydrated } from "~/components/SidebarGroupsSurface.logic";
import { ArrowUpRightIcon, PauseIcon, PlayIcon, AddPlusIcon, McpIcon } from "~/lib/icons";
import { collectGroupProjectIds, createGroupProject } from "~/lib/groupProjects";
import { cn } from "~/lib/utils";
import { toastManager } from "~/components/ui/toast";
import { useStore } from "~/store";
import type { Project } from "~/types";
import { useWorkspacePathsStore } from "~/workspacePathsStore";
import { useThreadDetailPrewarm } from "~/threadDetailPrewarm";
import { useTranslation } from "~/i18n";

const SUMMARY_LOAD_TIMEOUT_MS = 10_000;

type Bot = {
  readonly project: Project;
  readonly summary: ProjectAgentSummary;
};

type SettingsTarget = {
  readonly projectId: ProjectId;
  readonly mode: "onboarding" | "edit";
};

export function BotsDashboard() {
  const { t } = useTranslation();
  const hostedOpen = useHostedWorkspaceStore((state) => state.open);
  const navigate = useNavigate();
  const { prewarmThreadDetail } = useThreadDetailPrewarm();
  const projects = useStore((state) => state.projects);
  const threadsHydrated = useStore((state) => state.threadsHydrated);
  const homeDir = useWorkspacePathsStore((state) => state.homeDir);
  const chatWorkspaceRoot = useWorkspacePathsStore((state) => state.chatWorkspaceRoot);
  const studioWorkspaceRoot = useWorkspacePathsStore((state) => state.studioWorkspaceRoot);
  const groupsWorkspaceRoot = useWorkspacePathsStore((state) => state.groupsWorkspaceRoot);
  const { summariesByProjectId, loaded, membersLoaded, refresh } = useProjectAgentSummaries();
  const [createOpen, setCreateOpen] = useState(false);
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget | null>(null);
  const [summaryLoadExpired, setSummaryLoadExpired] = useState(false);
  const [summaryLoadAttempt, setSummaryLoadAttempt] = useState(0);
  const pendingThreadActivation = useRef<(() => void) | null>(null);

  const groupProjectIds = useMemo(
    () =>
      collectGroupProjectIds(projects, {
        homeDir,
        chatWorkspaceRoot,
        studioWorkspaceRoot,
        groupsWorkspaceRoot,
      }),
    [chatWorkspaceRoot, groupsWorkspaceRoot, homeDir, projects, studioWorkspaceRoot],
  );
  const bots = useMemo<Bot[]>(
    () =>
      projects
        .filter((project) => groupProjectIds.has(project.id))
        .flatMap((project) => {
          const summary = summariesByProjectId.get(project.id);
          return summary?.configured && summary.coordinatorThreadId ? [{ project, summary }] : [];
        })
        .sort((left, right) =>
          (left.summary.coordinatorName ?? left.project.name).localeCompare(
            right.summary.coordinatorName ?? right.project.name,
          ),
        ),
    [groupProjectIds, projects, summariesByProjectId],
  );

  useEffect(() => {
    return () => pendingThreadActivation.current?.();
  }, []);

  useEffect(() => {
    if (loaded || !threadsHydrated) return;
    const timer = window.setTimeout(() => setSummaryLoadExpired(true), SUMMARY_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [loaded, summaryLoadAttempt, threadsHydrated]);

  const handleCreateBot = async (title: string) => {
    try {
      const projectId = await createGroupProject({ title });
      if (!projectId) {
        throw new Error(t("bots:workspaceNotReady"));
      }
      setSettingsTarget({ projectId, mode: "onboarding" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: t("bots:createFailed"),
        description: error instanceof Error ? error.message : t("bots:unknownError"),
      });
      throw error;
    }
  };

  const settingsProject = settingsTarget
    ? (projects.find((project) => project.id === settingsTarget.projectId) ?? null)
    : null;

  const openThread = (threadId: ThreadId) => {
    void navigate({ to: "/$threadId", params: { threadId } });
  };

  const openNewCoordinatorThread = (threadId: ThreadId) => {
    pendingThreadActivation.current?.();
    pendingThreadActivation.current = activateThreadWhenHydrated({
      hasThread: () => useStore.getState().sidebarThreadSummaryById[threadId] !== undefined,
      subscribe: (listener) => useStore.subscribe(listener),
      activate: () => {
        pendingThreadActivation.current = null;
        prewarmThreadDetail(threadId);
        openThread(threadId);
      },
    });
  };

  const retrySummaryLoad = () => {
    setSummaryLoadExpired(false);
    setSummaryLoadAttempt((attempt) => attempt + 1);
    void refresh();
  };

  if (hostedOpen) return <HostedWorkspacePanel />;

  return (
    <RouteInsetSurface>
      <RouteSurface>
        <RouteSurfaceHeader>
          <div className="flex min-w-0 flex-1 items-center gap-3 [-webkit-app-region:no-drag]">
            <h2 className="min-w-0 truncate text-ui-lg font-semibold text-foreground">
              {t("bots:title")}
            </h2>
            <Button
              size="sm"
              shape="capsule"
              variant="outline"
              onClick={() => setConnectionsOpen(true)}
            >
              <McpIcon className="size-3.5" />
              {t("bots:connections")}
            </Button>
            <Button
              size="sm"
              shape="capsule"
              className="ml-auto"
              disabled={!groupsWorkspaceRoot}
              onClick={() => setCreateOpen(true)}
            >
              <AddPlusIcon className="size-3.5" />
              {t("bots:createBot")}
            </Button>
          </div>
        </RouteSurfaceHeader>

        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-5 sm:gap-8 sm:px-7 sm:py-9 lg:px-10">
            <section className="relative isolate overflow-hidden rounded-3xl border border-border/70 bg-[linear-gradient(135deg,color-mix(in_srgb,var(--color-primary)_12%,var(--color-background-elevated-primary-opaque)),color-mix(in_srgb,var(--color-background-elevated-primary-opaque)_90%,var(--color-background-elevated-secondary)))] p-5 sm:p-8">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -right-16 -top-20 -z-10 size-64 rounded-full bg-primary/10 blur-3xl"
              />
              <div className="flex min-w-0 flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
                <div className="min-w-0 max-w-2xl space-y-2">
                  <p className="text-ui-xs font-medium uppercase tracking-[0.12em] text-primary">
                    {t("bots:coordinatorWorkspace")}
                  </p>
                  <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                    {t("bots:heroTitle")}
                  </h1>
                  <p className="text-ui leading-relaxed text-muted-foreground">
                    {t("bots:heroDescription")}
                  </p>
                </div>
                <Link
                  to="/automations"
                  className="inline-flex min-h-9 shrink-0 items-center gap-2 self-start rounded-full border border-border/70 bg-background/50 px-3.5 text-ui-sm font-medium text-foreground transition-colors hover:bg-background/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 sm:self-auto"
                >
                  {t("bots:exploreAutomations")}
                  <ArrowUpRightIcon className="size-3.5" />
                </Link>
              </div>
            </section>

            <HostedWorkspaceCard />

            <StarterTasksSection />

            <section aria-labelledby="bots-list-heading" className="flex flex-col gap-4">
              <div className="flex min-w-0 items-end justify-between gap-3 px-1">
                <div className="min-w-0">
                  <h2 id="bots-list-heading" className="text-ui-lg font-semibold text-foreground">
                    {t("bots:yourBots")}
                  </h2>
                  <p className="mt-0.5 text-ui-sm text-muted-foreground">
                    {t("bots:botCount", { count: bots.length })}
                  </p>
                </div>
              </div>

              {!threadsHydrated || !loaded ? (
                summaryLoadExpired && threadsHydrated ? (
                  <div
                    role="alert"
                    className="flex flex-col gap-3 rounded-2xl border border-border/70 bg-background/50 p-5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div>
                      <p className="text-ui font-medium text-foreground">
                        {t("bots:couldNotLoadBots")}
                      </p>
                      <p className="mt-1 text-ui-sm text-muted-foreground">
                        {t("bots:loadErrorDescription")}
                      </p>
                    </div>
                    <Button size="sm" variant="outline" shape="capsule" onClick={retrySummaryLoad}>
                      {t("bots:tryAgain")}
                    </Button>
                  </div>
                ) : (
                  <div
                    role="status"
                    className="flex min-h-40 flex-col items-center justify-center gap-3 rounded-2xl border border-border/70 bg-background/40 p-6 text-center"
                  >
                    <Spinner className="size-5 text-muted-foreground" />
                    <p className="text-ui-sm text-muted-foreground">{t("bots:loadingBots")}</p>
                  </div>
                )
              ) : bots.length === 0 ? (
                <div className="flex min-h-64 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/80 bg-background/35 px-5 py-8 text-center">
                  <span className="grid size-12 place-items-center rounded-2xl border border-border/70 bg-background/70 text-primary">
                    <BotGlyph className="size-5" />
                  </span>
                  <div className="max-w-md space-y-1">
                    <h3 className="text-ui-lg font-medium text-foreground">
                      {t("bots:noBotsYet")}
                    </h3>
                    <p className="text-ui-sm leading-relaxed text-muted-foreground">
                      {t("bots:emptyDescription")}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    shape="capsule"
                    disabled={!groupsWorkspaceRoot}
                    onClick={() => setCreateOpen(true)}
                  >
                    <AddPlusIcon className="size-3.5" />
                    {t("bots:createBot")}
                  </Button>
                </div>
              ) : (
                <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
                  {bots.map(({ project, summary }) => (
                    <BotCard
                      key={project.id}
                      project={project}
                      summary={summary}
                      membersLoaded={membersLoaded}
                      onOpen={() => {
                        if (summary.coordinatorThreadId) openThread(summary.coordinatorThreadId);
                      }}
                      onConfigure={() => setSettingsTarget({ projectId: project.id, mode: "edit" })}
                    />
                  ))}
                </div>
              )}
            </section>
          </div>
        </main>
      </RouteSurface>

      <Dialog open={connectionsOpen} onOpenChange={setConnectionsOpen}>
        <DialogPopup className="h-[min(90vh,900px)] max-w-6xl">
          <DialogHeader className="border-b border-[color:var(--color-border-light)] px-5 pb-3">
            <DialogTitle>{t("bots:connections")}</DialogTitle>
            <DialogDescription>{t("bots:connectionsDialogDescription")}</DialogDescription>
          </DialogHeader>
          <DialogPanel className="min-h-0">
            <GroupConnectionsSection showHeading={false} />
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <RenameDialog
        open={createOpen}
        title={t("bots:createBot")}
        description={t("bots:createDescription")}
        initialValue=""
        placeholder={t("bots:botName")}
        saveLabel={t("bots:continueToSetup")}
        onOpenChange={setCreateOpen}
        onSave={handleCreateBot}
      />

      {settingsTarget && settingsProject ? (
        <GroupSettingsDialog
          key={settingsTarget.projectId}
          open
          mode={settingsTarget.mode}
          projectId={settingsProject.id}
          projectName={
            settingsProject.localName ?? settingsProject.remoteName ?? settingsProject.name
          }
          workspacePath={settingsProject.cwd}
          defaultModelSelection={settingsProject.defaultModelSelection}
          allowDiscard={settingsTarget.mode === "onboarding"}
          onOpenChange={(open) => {
            if (!open) setSettingsTarget(null);
          }}
          onSaved={(overview) => {
            if (settingsTarget.mode === "onboarding") {
              const threadId = overview.config?.coordinatorThreadId;
              if (threadId) openNewCoordinatorThread(threadId);
            }
          }}
        />
      ) : null}
    </RouteInsetSurface>
  );
}

function StarterTasksSection() {
  const { t } = useTranslation();
  const tasks = [
    t("bots:starterTaskUnreadEmail"),
    t("bots:starterTaskAgenda"),
    t("bots:starterTaskFindDocument"),
  ];

  return (
    <section
      aria-labelledby="bots-starter-tasks-heading"
      className="rounded-2xl border border-border/70 bg-background/45 p-4 sm:p-5"
    >
      <div className="mb-3">
        <h2 id="bots-starter-tasks-heading" className="text-ui-lg font-semibold text-foreground">
          {t("bots:starterTasksTitle")}
        </h2>
        <p className="mt-0.5 text-ui-sm text-muted-foreground">
          {t("bots:starterTasksDescription")}
        </p>
      </div>
      <ul className="flex flex-wrap gap-2">
        {tasks.map((task) => (
          <li
            key={task}
            className="rounded-full border border-border/60 bg-muted/35 px-3 py-1.5 text-ui-sm text-foreground"
          >
            {task}
          </li>
        ))}
      </ul>
    </section>
  );
}

function BotCard(props: {
  readonly project: Project;
  readonly summary: ProjectAgentSummary;
  readonly membersLoaded: boolean;
  readonly onOpen: () => void;
  readonly onConfigure: () => void;
}) {
  const { t } = useTranslation();
  // The lifecycle API methods do not need a panel subscription; load only after an action.
  const agent = useProjectAgent({ projectId: props.project.id, enabled: false });
  const { project, summary } = props;
  const appearance = resolveCoordinatorAppearance({
    coordinatorIcon: summary.coordinatorIcon,
    coordinatorColor: summary.coordinatorColor,
  });
  const CoordinatorIcon = appearance.Icon;
  const archived = summary.archivedAt != null;
  const paused = summary.pausedAt != null;
  const status = archived
    ? { label: t("bots:status_archived"), dot: "bg-muted-foreground/55" }
    : paused
      ? { label: t("bots:status_paused"), dot: "bg-amber-500" }
      : summary.coordinatorStatus === "running"
        ? { label: t("bots:status_working"), dot: "bg-emerald-500" }
        : summary.coordinatorStatus === "stopped"
          ? { label: t("bots:status_stopped"), dot: "bg-muted-foreground/55" }
          : summary.coordinatorStatus === "paused"
            ? { label: t("bots:status_paused"), dot: "bg-amber-500" }
            : summary.coordinatorStatus === "idle"
              ? { label: t("bots:status_ready"), dot: "bg-sky-500" }
              : { label: t("bots:status_unknown"), dot: "bg-muted-foreground/55" };

  const togglePaused = async () => {
    const result = paused
      ? await agent.resumeGroup(project.id)
      : await agent.pauseGroup(project.id);
    if (!result) {
      toastManager.add({
        type: "error",
        title: paused ? t("bots:resumeFailed") : t("bots:pauseFailed"),
        description: agent.readError() ?? t("bots:unknownError"),
      });
    }
  };

  const projectName = project.localName ?? project.remoteName ?? project.name;
  const memberCount = summary.memberThreadIds?.length;
  const linkedProjectCount = summary.linkedProjectIds?.length ?? 0;

  return (
    <article className="min-w-0 rounded-2xl border border-border/70 bg-background/45 p-4 transition-colors hover:bg-background/65 sm:p-5">
      <div className="flex min-w-0 items-start gap-3.5">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl border border-border/70 bg-muted/45">
          <CoordinatorIcon className={cn("size-5", appearance.iconClassName)} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 flex-1 truncate text-ui-lg font-semibold text-foreground">
              {summary.coordinatorName ?? projectName}
            </h3>
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-ui-xs text-muted-foreground">
              <span aria-hidden="true" className={cn("size-1.5 rounded-full", status.dot)} />
              {status.label}
            </span>
          </div>
          <p className="mt-1 truncate text-ui-sm text-muted-foreground">{projectName}</p>
        </div>
      </div>

      <div className="mt-4 flex min-w-0 flex-wrap gap-2">
        {props.membersLoaded && memberCount !== undefined ? (
          <MetadataPill>{t("bots:chatCount", { count: memberCount })}</MetadataPill>
        ) : null}
        <MetadataPill>{t("bots:repositoryCount", { count: linkedProjectCount })}</MetadataPill>
        {summary.hasGoal ? <MetadataPill>{t("bots:goalConfigured")}</MetadataPill> : null}
      </div>

      <div className="mt-4 flex min-w-0 flex-wrap gap-2 border-t border-border/60 pt-4">
        <Button size="sm" shape="capsule" onClick={props.onOpen}>
          {t("bots:openBot")}
        </Button>
        <Button size="sm" shape="capsule" variant="outline" onClick={props.onConfigure}>
          {t("bots:configure")}
        </Button>
        {!archived ? (
          <Button
            size="sm"
            shape="capsule"
            variant="ghost"
            disabled={agent.busy}
            onClick={() => void togglePaused()}
          >
            {paused ? <PlayIcon className="size-3.5" /> : <PauseIcon className="size-3.5" />}
            {paused ? t("bots:resume") : t("bots:pause")}
          </Button>
        ) : null}
      </div>
    </article>
  );
}

function MetadataPill({ children }: { readonly children: ReactNode }) {
  return (
    <span className="max-w-full rounded-full border border-border/60 bg-muted/35 px-2.5 py-1 text-ui-xs text-muted-foreground">
      {children}
    </span>
  );
}

function BotGlyph({ className }: { readonly className?: string }) {
  const Icon = resolveCoordinatorAppearance({ coordinatorIcon: "bot" }).Icon;
  return <Icon className={className} />;
}
