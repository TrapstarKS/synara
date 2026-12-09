// Native variant of the computer picker (DEV-56): start a thread on a paired
// computer from this window, without `window.desktopBridge`. It reads the peer's
// projects and models through the window server's peer relay and sends one
// `thread.create`; the remote server forces approval-required for it.
import {
  type EnvironmentId,
  type ModelSelection,
  type PeersListResult,
  type ProjectId,
  WS_METHODS,
} from "@synara/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { appHistory } from "~/appNavigation";
import { usePeerStateStream } from "~/hooks/usePeerStateStream";
import { useTranslation } from "~/i18n";
import { getConnectionClients } from "~/lib/hosts/connectionClients";
import {
  applyPeersList,
  registerLocalEnvironmentFromExecutionContext,
  useEnvironmentRegistry,
} from "~/lib/peers/environmentRegistry";
import {
  createPeerThread,
  loadPeerCreateContext,
  loadPeerModels,
  localProjectRepositoryUrls,
  openDefaultPeerRequest,
  peerProjectCandidates,
  peerThreadPath,
  type OpenPeerRequest,
  type PeerRequestHandle,
} from "~/lib/peers/peerThreadCreate";
import {
  confirmRemoteProject,
  emptyCatalog,
  suggestRemoteProject,
  type ProjectCatalog,
} from "~/lib/projectCatalog/model";
import { projectCatalogKey, readProjectCatalog } from "~/lib/projectCatalog/storage";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ComputerPicker, type ComputerChoice } from "./ComputerPicker";

const LOCAL_CHOICE_ID = "local";

export interface PeerThreadSourceProject {
  readonly id: string;
  readonly defaultModelSelection: ModelSelection | null;
}

const PEERS_QUERY_KEY = ["peer-thread-picker", "peers"] as const;

const listPeersFromWindowServer = (): Promise<PeersListResult> =>
  getConnectionClients().execution.request<PeersListResult>(WS_METHODS.peersList, {});

function readCatalogSafely(): ProjectCatalog {
  try {
    const key = projectCatalogKey();
    return key ? readProjectCatalog(key) : emptyCatalog();
  } catch {
    return emptyCatalog();
  }
}

export function PeerThreadPicker({
  sourceProject = null,
  listPeers = listPeersFromWindowServer,
  openPeerRequest = openDefaultPeerRequest,
  readCatalog = readCatalogSafely,
  navigate = (path: string) => appHistory.push(path),
}: {
  sourceProject?: PeerThreadSourceProject | null;
  /** Test seams; default to the window server and its peer relay. */
  listPeers?: () => Promise<PeersListResult>;
  openPeerRequest?: OpenPeerRequest;
  readCatalog?: () => ProjectCatalog;
  navigate?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const peers = useEnvironmentRegistry((state) => state.peers);
  const localId = useEnvironmentRegistry((state) => state.local?.environmentId ?? null);
  const [targetId, setTargetId] = useState<EnvironmentId | null>(null);
  const [handle, setHandle] = useState<{
    environmentId: EnvironmentId;
    peer: PeerRequestHandle;
  } | null>(null);
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [modelSlug, setModelSlug] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(false);

  useEffect(() => {
    registerLocalEnvironmentFromExecutionContext();
  }, []);
  // DEV-68: each peer snapshot refreshes the list; polling is only the fallback while the
  // `peers.subscribe` stream is down.
  const peersStreaming = usePeerStateStream(true, () => {
    void queryClient.invalidateQueries({ queryKey: PEERS_QUERY_KEY });
  });
  useQuery({
    queryKey: PEERS_QUERY_KEY,
    staleTime: 5_000,
    refetchInterval: peersStreaming ? false : 10_000,
    refetchOnWindowFocus: true,
    retry: 1,
    queryFn: async () => {
      const result = await listPeers();
      applyPeersList(result);
      return result;
    },
  });

  // One relay connection per chosen computer, closed when the choice changes.
  useEffect(() => {
    if (!targetId) return;
    const peer = openPeerRequest(targetId);
    setHandle({ environmentId: targetId, peer });
    return () => {
      setHandle(null);
      peer.dispose();
    };
  }, [targetId, openPeerRequest]);
  const request = handle?.environmentId === targetId ? handle?.peer.request : undefined;

  const context = useQuery({
    queryKey: ["peer-thread-picker", "context", targetId],
    enabled: Boolean(request),
    retry: 1,
    queryFn: () => loadPeerCreateContext(request!),
  });
  const projects = context.data?.projects ?? [];
  const project = projects.find((item) => item.id === projectId) ?? null;
  const baseSelection = project?.defaultModelSelection ?? sourceProject?.defaultModelSelection;
  const models = useQuery({
    queryKey: [
      "peer-thread-picker",
      "models",
      targetId,
      baseSelection?.provider,
      baseSelection?.instanceId,
    ],
    enabled: Boolean(request && project && baseSelection),
    retry: 1,
    queryFn: () => loadPeerModels(request!, baseSelection!),
  });

  const suggestion = useMemo(() => {
    if (!targetId || !context.data) return null;
    const catalog = readCatalog();
    return suggestRemoteProject({
      sourceRepositoryUrls: localProjectRepositoryUrls(catalog, localId, sourceProject?.id ?? null),
      remoteSupportsRepositoryIdentity: context.data.supportsRepositoryIdentity,
      candidates: peerProjectCandidates(catalog, targetId, context.data.projects),
    });
  }, [targetId, context.data, readCatalog, localId, sourceProject?.id]);

  if (peers.length === 0) return null;

  const modelList = models.data ?? [];
  const chosenModel =
    modelList.find((model) => model.slug === modelSlug) ??
    modelList.find((model) => model.slug === baseSelection?.model) ??
    modelList[0];
  const modelSelection: ModelSelection | null =
    baseSelection && chosenModel
      ? ({
          provider: baseSelection.provider,
          instanceId: baseSelection.instanceId,
          model: chosenModel.slug,
        } as ModelSelection)
      : null;

  const reset = () => {
    setTargetId(null);
    setProjectId(null);
    setModelSlug(null);
    setCreateError(false);
  };
  const chooseComputer = (id: string) => {
    if (creating) return;
    reset();
    if (id === LOCAL_CHOICE_ID) return;
    if (peers.some((peer) => peer.ref.environmentId === id && peer.state === "online"))
      setTargetId(id as EnvironmentId);
  };
  const start = async () => {
    if (!request || !targetId || !project || !modelSelection || creating) return;
    setCreating(true);
    setCreateError(false);
    try {
      const threadId = await createPeerThread(request, {
        projectId: project.id,
        modelSelection,
      });
      const path = peerThreadPath(targetId, threadId);
      reset();
      navigate(path);
    } catch {
      setCreateError(true);
    } finally {
      setCreating(false);
    }
  };

  const computers: ComputerChoice[] = [
    {
      id: LOCAL_CHOICE_ID,
      label: t("workspace:peerThread_thisComputer"),
      detail: "",
      available: true,
    },
    ...peers.map((peer) => ({
      id: peer.ref.environmentId,
      label: peer.name,
      detail: [
        peer.os,
        peer.state === "online" ? t("chat:connected") : t("workspace:remoteComputers_offline"),
      ]
        .filter(Boolean)
        .join(" · "),
      available: peer.state === "online",
    })),
  ];

  return (
    <div
      data-synara-peer-thread-picker="true"
      className="min-w-0 border-b px-2 py-2 [-webkit-app-region:no-drag]"
    >
      <ComputerPicker
        computers={computers}
        value={targetId ?? LOCAL_CHOICE_ID}
        disabled={creating}
        onChange={chooseComputer}
        purpose={t("workspace:peerThread_purpose")}
        unavailableLabel={t("workspace:remoteComputers_unavailable")}
        className="w-full max-w-none text-left sm:max-w-none"
      />
      {targetId ? (
        <div className="flex flex-col gap-1.5 px-1.5 pt-1.5">
          {context.isError ? (
            <div role="alert" className="text-ui-xs text-muted-foreground">
              <p>{t("workspace:peerThread_loadError")}</p>
              <Button
                variant="ghost"
                size="xs"
                disabled={context.isFetching}
                onClick={() => void context.refetch()}
              >
                {t("common:common_retry")}
              </Button>
            </div>
          ) : !context.data ? (
            <p role="status" className="text-ui-xs text-muted-foreground">
              {t("workspace:peerThread_loading")}
            </p>
          ) : projects.length === 0 ? (
            <p role="status" className="text-ui-xs text-muted-foreground">
              {t("workspace:peerThread_noProjects")}
            </p>
          ) : (
            <>
              {suggestion?.kind === "suggested" && projectId !== suggestion.candidate.projectId ? (
                <div className="flex min-w-0 items-center gap-1 text-ui-xs text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">
                    {t("workspace:peerThread_suggested", { name: suggestion.candidate.name })}
                  </span>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      const confirmed = confirmRemoteProject(
                        suggestion,
                        suggestion.candidate.projectId,
                      );
                      if (confirmed) {
                        setProjectId(confirmed as ProjectId);
                        setModelSlug(null);
                      }
                    }}
                  >
                    {t("workspace:peerThread_useSuggested")}
                  </Button>
                </div>
              ) : suggestion?.kind === "ambiguous" && !projectId ? (
                <p className="text-ui-xs text-muted-foreground">
                  {t("workspace:peerThread_ambiguous")}
                </p>
              ) : null}
              <Select
                value={projectId ?? ""}
                onValueChange={(value) => {
                  if (typeof value !== "string" || !value) return;
                  setProjectId(value as ProjectId);
                  setModelSlug(null);
                }}
              >
                <SelectTrigger size="sm" aria-label={t("workspace:peerThread_project")}>
                  <SelectValue placeholder={t("workspace:peerThread_project")}>
                    {project?.title}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup surface="composer" align="start">
                  {projects.map((item) => (
                    <SelectItem hideIndicator key={item.id} value={item.id}>
                      {item.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {project && !baseSelection ? (
                <p className="text-ui-xs text-muted-foreground">
                  {t("workspace:peerThread_noModel")}
                </p>
              ) : project && models.isError ? (
                <p role="alert" className="text-ui-xs text-muted-foreground">
                  {t("workspace:peerThread_loadError")}
                </p>
              ) : project && modelList.length > 0 ? (
                <Select
                  value={chosenModel?.slug ?? ""}
                  onValueChange={(value) => {
                    if (typeof value === "string" && value) setModelSlug(value);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={t("workspace:peerThread_model")}>
                    <SelectValue>{chosenModel?.name}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup surface="composer" align="start">
                    {modelList.map((model) => (
                      <SelectItem hideIndicator key={model.slug} value={model.slug}>
                        {model.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              <Button size="xs" disabled={!modelSelection || creating} onClick={() => void start()}>
                {t("workspace:peerThread_start")}
              </Button>
              <p className="text-ui-xs text-muted-foreground">
                {t("workspace:peerThread_approvalNote")}
              </p>
            </>
          )}
          {createError ? (
            <p role="alert" className="text-ui-xs text-muted-foreground">
              {t("workspace:peerThread_createError")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
