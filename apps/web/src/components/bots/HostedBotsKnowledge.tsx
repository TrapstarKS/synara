// FILE: HostedBotsKnowledge.tsx
// Purpose: Memory and wiki tab of the Bots agent detail: the agentes.chat wiki (list and one
//          page as plain text), the Mind memories of granted projects (with a link to /mind)
//          and the root instruction files of granted projects. Every block is labelled as
//          data, not instructions: all of it is untrusted text.
// Layer: Bots UI component
// Exports: HostedBotsKnowledge

import { ProjectId, type HostedBotsWikiEntry } from "@synara/contracts";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useState, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { openInPreferredEditor } from "~/editorPreferences";
import { useTranslation } from "~/i18n";
import { mindListQueryKey } from "~/lib/mindListQuery";
import { hostedBotsQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { ensureNativeApi } from "~/nativeApi";
import { useStore } from "~/store";
import {
  HOSTED_KNOWLEDGE_INSTRUCTION_FILES,
  grantedKnowledgeProjects,
  instructionFilePath,
  type KnowledgeProject,
} from "./hostedBotsKnowledge.logic";

/** Same cache entry as the external MCP settings panel. */
const EXTERNAL_MCP_INTEGRATIONS_QUERY_KEY = ["server", "externalMcpIntegrations"] as const;
/** The tab previews memories; the full list and its actions stay on /mind. */
const MIND_PREVIEW_LIMIT = 20;

export function HostedBotsKnowledge({ connectorId }: { connectorId: string | null }) {
  return (
    <div data-slot="hosted-bots-knowledge" className="flex flex-col gap-3">
      <HostedBotsWikiBlock connectorId={connectorId} />
      <HostedBotsProjectKnowledge />
    </div>
  );
}

function KnowledgeBlock({
  block,
  title,
  actions,
  children,
}: {
  block: string;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section
      data-block={block}
      aria-label={title}
      className="rounded-xl border border-border/60 bg-background/40 p-3"
    >
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-ui font-medium">{title}</h3>
        {actions}
      </header>
      <p data-slot="knowledge-data-label" className="mt-0.5 text-ui-xs text-muted-foreground">
        {t("bots:hostedKnowledgeDataLabel")}
      </p>
      <div className="mt-2">{children}</div>
    </section>
  );
}

function KnowledgeNote({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return (
    <p
      role={alert ? "alert" : undefined}
      className={cn("text-ui-sm", alert ? "text-destructive" : "text-muted-foreground")}
    >
      {children}
    </p>
  );
}

function KnowledgeLoading() {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex items-center gap-2 text-ui-sm text-muted-foreground">
      <Spinner className="size-4" />
      {t("bots:hostedWorkspaceLoading")}
    </div>
  );
}

// ── agentes.chat wiki ────────────────────────────────────────────────

function HostedBotsWikiBlock({ connectorId }: { connectorId: string | null }) {
  const { t } = useTranslation();
  const wiki = useQuery(hostedBotsQueryOptions.wikiList(connectorId));
  const [openPage, setOpenPage] = useState<HostedBotsWikiEntry | null>(null);

  let body: ReactNode;
  if (openPage) {
    body = (
      <HostedBotsWikiPageView
        connectorId={connectorId}
        entry={openPage}
        onBack={() => setOpenPage(null)}
      />
    );
  } else if (wiki.isPending) {
    body = <KnowledgeLoading />;
  } else if (wiki.isError) {
    body = <KnowledgeNote alert>{t("bots:hostedKnowledgeWikiFailed")}</KnowledgeNote>;
  } else if (wiki.data.pages.length === 0) {
    body = <KnowledgeNote>{t("bots:hostedKnowledgeWikiEmpty")}</KnowledgeNote>;
  } else {
    body = (
      <ul className="flex flex-col">
        {wiki.data.pages.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              className="w-full truncate rounded-lg px-2 py-1.5 text-left text-ui hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setOpenPage(entry)}
            >
              {entry.title}
            </button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <KnowledgeBlock block="wiki" title={t("bots:hostedKnowledgeWiki")}>
      {body}
    </KnowledgeBlock>
  );
}

function HostedBotsWikiPageView({
  connectorId,
  entry,
  onBack,
}: {
  connectorId: string | null;
  entry: HostedBotsWikiEntry;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const page = useQuery(hostedBotsQueryOptions.wikiPage(connectorId, entry.id));
  const url = page.data?.url ?? entry.url;

  return (
    <article className="flex flex-col gap-2" aria-label={entry.title}>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="ghost" onClick={onBack}>
          {t("bots:hostedKnowledgeWikiBack")}
        </Button>
        <h4 className="min-w-0 flex-1 truncate text-ui font-medium">
          {page.data?.title ?? entry.title}
        </h4>
        {url ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void ensureNativeApi().shell.openExternal(url)}
          >
            {t("bots:hostedTaskOpenExternal")}
          </Button>
        ) : null}
      </div>
      {page.isPending ? (
        <KnowledgeLoading />
      ) : page.isError ? (
        <KnowledgeNote alert>{t("bots:hostedKnowledgeWikiPageFailed")}</KnowledgeNote>
      ) : (
        // Plain text only: the page body is untrusted, never rendered as markdown or HTML.
        <pre
          data-slot="wiki-page-body"
          className="max-h-96 overflow-auto whitespace-pre-wrap break-words font-sans text-ui"
        >
          {page.data.body}
        </pre>
      )}
    </article>
  );
}

// ── Granted projects: Mind and instruction files ────────────────────

function HostedBotsProjectKnowledge() {
  const { t } = useTranslation();
  const storeProjects = useStore((state) => state.projects);
  const integrations = useQuery({
    queryKey: EXTERNAL_MCP_INTEGRATIONS_QUERY_KEY,
    queryFn: () => ensureNativeApi().server.listExternalMcpIntegrations(),
    staleTime: 5_000,
  });
  const projects = useMemo<KnowledgeProject[]>(
    () =>
      storeProjects.map((project) => ({ id: project.id, name: project.name, cwd: project.cwd })),
    [storeProjects],
  );
  const granted = useMemo(() => {
    const list = integrations.data ?? [];
    const nowMs = Date.now();
    return {
      memory: grantedKnowledgeProjects(list, projects, "memory:read", nowMs),
      instructions: grantedKnowledgeProjects(list, projects, "instructions:read", nowMs),
    };
  }, [integrations.data, projects]);

  if (integrations.isPending) {
    return <KnowledgeLoading />;
  }
  if (integrations.isError) {
    return <KnowledgeNote alert>{t("bots:hostedKnowledgeGrantsFailed")}</KnowledgeNote>;
  }
  return (
    <>
      <HostedBotsMindBlock projects={granted.memory} />
      <HostedBotsInstructionsBlock projects={granted.instructions} />
    </>
  );
}

function ProjectPicker({
  projects,
  selectedId,
  onSelect,
}: {
  projects: readonly KnowledgeProject[];
  selectedId: string;
  onSelect: (projectId: string) => void;
}) {
  const { t } = useTranslation();
  if (projects.length < 2) return null;
  return (
    <div
      role="group"
      aria-label={t("bots:hostedKnowledgeProjects")}
      className="mb-2 flex flex-wrap gap-1"
    >
      {projects.map((project) => (
        <Button
          key={project.id}
          size="xs"
          variant={project.id === selectedId ? "secondary" : "ghost"}
          aria-pressed={project.id === selectedId}
          onClick={() => onSelect(project.id)}
        >
          {project.name}
        </Button>
      ))}
    </div>
  );
}

function useSelectedProject(projects: readonly KnowledgeProject[]) {
  const [chosenId, setChosenId] = useState<string | null>(null);
  const selected = projects.find((project) => project.id === chosenId) ?? projects[0] ?? null;
  return [selected, setChosenId] as const;
}

function HostedBotsMindBlock({ projects }: { projects: readonly KnowledgeProject[] }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [project, selectProject] = useSelectedProject(projects);

  return (
    <KnowledgeBlock
      block="mind"
      title={t("bots:hostedKnowledgeMind")}
      actions={
        project ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void navigate({ to: "/mind", search: { project: project.id } })}
          >
            {t("bots:hostedKnowledgeOpenMind")}
          </Button>
        ) : null
      }
    >
      {project ? (
        <>
          <ProjectPicker projects={projects} selectedId={project.id} onSelect={selectProject} />
          <HostedBotsMindList projectId={project.id} />
        </>
      ) : (
        <KnowledgeNote>{t("bots:hostedKnowledgeNoGrant")}</KnowledgeNote>
      )}
    </KnowledgeBlock>
  );
}

function HostedBotsMindList({ projectId }: { projectId: string }) {
  const { t } = useTranslation();
  // Same key and read as the /mind page scoped to this project, so the cache is shared.
  const mind = useQuery({
    queryKey: mindListQueryKey(projectId),
    queryFn: () => ensureNativeApi().mind.list({ projectId: ProjectId.makeUnsafe(projectId) }),
    staleTime: 30_000,
  });

  if (mind.isPending) return <KnowledgeLoading />;
  if (mind.isError) {
    return <KnowledgeNote alert>{t("bots:hostedKnowledgeMindFailed")}</KnowledgeNote>;
  }
  if (mind.data.memories.length === 0) {
    return <KnowledgeNote>{t("bots:hostedKnowledgeMindEmpty")}</KnowledgeNote>;
  }
  const shown = mind.data.memories.slice(0, MIND_PREVIEW_LIMIT);
  return (
    <>
      <ul className="flex flex-col gap-1">
        {shown.map((memory) => (
          <li
            key={memory.memoryId}
            className="whitespace-pre-wrap break-words rounded-lg px-2 py-1 text-ui-sm"
          >
            {memory.text}
          </li>
        ))}
      </ul>
      {mind.data.count > shown.length ? (
        <p className="mt-1 px-2 text-ui-xs text-muted-foreground">
          {t("bots:hostedKnowledgeMindMore", { value0: mind.data.count - shown.length })}
        </p>
      ) : null}
    </>
  );
}

function HostedBotsInstructionsBlock({ projects }: { projects: readonly KnowledgeProject[] }) {
  const { t } = useTranslation();
  const [project, selectProject] = useSelectedProject(projects);
  const [failed, setFailed] = useState(false);

  const openFile = (path: string) => {
    setFailed(false);
    openInPreferredEditor(ensureNativeApi(), path).catch(() => setFailed(true));
  };

  return (
    <KnowledgeBlock block="instructions" title={t("bots:hostedKnowledgeInstructions")}>
      {project ? (
        <>
          <ProjectPicker projects={projects} selectedId={project.id} onSelect={selectProject} />
          {/* No web read of instruction files yet: list the root names and open them in the editor. */}
          <ul className="flex flex-col">
            {HOSTED_KNOWLEDGE_INSTRUCTION_FILES.map((fileName) => {
              const path = instructionFilePath(project.cwd, fileName);
              return (
                <li key={fileName} className="flex min-h-8 items-center gap-2 px-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-ui-sm" title={path}>
                    {fileName}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={t("bots:hostedKnowledgeOpenFileNamed", { value0: fileName })}
                    onClick={() => openFile(path)}
                  >
                    {t("bots:hostedKnowledgeOpenFile")}
                  </Button>
                </li>
              );
            })}
          </ul>
          {failed ? (
            <KnowledgeNote alert>{t("bots:hostedKnowledgeOpenFileFailed")}</KnowledgeNote>
          ) : null}
        </>
      ) : (
        <KnowledgeNote>{t("bots:hostedKnowledgeNoGrant")}</KnowledgeNote>
      )}
    </KnowledgeBlock>
  );
}
