// FILE: HostedBotsLinkDialog.tsx
// Purpose: Create or edit one bot↔project link (BOT-110): connection, project, default
//          provider/model/effort, default environment and permissions with their ceilings,
//          the event destination the link's threads are pushed to, and the policy part
//          (BOT-111: write grants, doc paths, thread title, owner notes).
//          Only format is checked here; the server (BOT-94) validates every value.
// Layer: Bots UI component
// Exports: HostedBotsLinkDialog

import {
  DEFAULT_MODEL,
  type ExternalMcpBotBinding,
  type ExternalMcpIntegration,
  type ExternalMcpPushDestination,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
} from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";

import { ProjectPicker } from "~/components/chat/ProjectPicker";
import { GroupEffortRow, GroupModelRow } from "~/components/chat/group/GroupModelEffortRow";
import { SettingsSelectControl } from "~/components/settings/SettingControls";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SelectItem } from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import { useTranslation } from "~/i18n";
import {
  EXTERNAL_MCP_BOT_BINDINGS_QUERY_KEY,
  externalMcpBotBindingsQueryOptions,
} from "~/lib/externalMcpBotBindingsReactQuery";
import { runtimeModePresentation } from "~/lib/runtimeMode";
import { externalMcpPushQueryKeys, externalMcpPushQueryOptions } from "~/lib/serverReactQuery";
import { ensureNativeApi } from "~/nativeApi";
import { buildModelSelection } from "~/providerModelOptions";
import { useStore } from "~/store";

import {
  type BindingEnvironment,
  BINDING_ENVIRONMENTS,
  RUNTIME_MODES,
  bindingCapabilities,
  bindingDefaultsFromSelection,
  defaultAgentLabel,
  defaultThreadTitleTemplate,
  environmentsWithin,
  runtimeModesWithin,
  selectionFromBindingDefaults,
} from "./hostedBotsLinkDialog.logic";
import { HostedBotsLinkPolicyFields } from "./HostedBotsLinkPolicyFields";
import {
  type HostedBotsLinkPolicy,
  defaultLinkPolicy,
  linkPolicyFromBinding,
  linkPolicyIsValid,
  normalizeLinkPolicy,
} from "./hostedBotsLinkPolicy.logic";

// Select value for "no default": the bot's request (or the server default) decides.
const UNSET = "unset";
// Select value for "no own destination": events go to the connection's destinations.
const PUSH_FALLBACK = "fallback";

export interface HostedBotsLinkDialogAgent {
  /** agentes.chat agent id (`callerAgentId`). */
  readonly id: string;
  readonly name: string;
}

function isActiveIntegration(integration: ExternalMcpIntegration, nowMs: number): boolean {
  return integration.revokedAt === null && Date.parse(integration.expiresAt) > nowMs;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function HostedBotsLinkDialog({
  open,
  onOpenChange,
  agent,
  binding,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent: HostedBotsLinkDialogAgent;
  /** The link to edit; null creates a new one. */
  binding: ExternalMcpBotBinding | null;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl" data-slot="hosted-bots-link-dialog">
        <DialogHeader>
          <DialogTitle>
            {binding ? t("bots:hostedLinkEditTitle") : t("bots:hostedLinkCreateTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("bots:hostedLinkDescription", { value0: agent.name })}
          </DialogDescription>
        </DialogHeader>
        {/* Mounted per opening so every field starts from the saved link. */}
        {open ? (
          <HostedBotsLinkForm agent={agent} binding={binding} onDone={() => onOpenChange(false)} />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function HostedBotsLinkForm({
  agent,
  binding,
  onDone,
}: {
  agent: HostedBotsLinkDialogAgent;
  binding: ExternalMcpBotBinding | null;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const queryClient = useQueryClient();
  const projects = useStore((state) => state.projects);
  const integrationsQuery = useQuery(externalMcpPushQueryOptions.integrations());
  const destinationsQuery = useQuery(externalMcpPushQueryOptions.destinations());
  const bindingsQuery = useQuery(externalMcpBotBindingsQueryOptions());
  const [nowMs] = useState(() => Date.now());

  const [chosenIntegrationId, setIntegrationId] = useState<string | null>(
    binding?.integrationId ?? null,
  );
  const [projectId, setProjectId] = useState<ProjectId | null>(binding?.projectId ?? null);
  const [typedOrg, setTypedOrg] = useState("");
  const [selection, setSelection] = useState<ModelSelection | null>(() =>
    binding ? selectionFromBindingDefaults(binding.defaults) : null,
  );
  const [envCeiling, setEnvCeiling] = useState<BindingEnvironment>(
    binding?.envCeiling ?? "worktree",
  );
  const [environment, setEnvironment] = useState<BindingEnvironment | null>(
    binding?.defaults.environment ?? null,
  );
  const [runtimeCeiling, setRuntimeCeiling] = useState<RuntimeMode>(
    binding?.runtimeCeiling ?? "approval-required",
  );
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode | null>(
    binding?.defaults.runtimeMode ?? null,
  );
  const [policy, setPolicy] = useState<HostedBotsLinkPolicy>(() =>
    binding
      ? linkPolicyFromBinding(binding)
      : {
          ...defaultLinkPolicy(),
          threadTitleTemplate: defaultThreadTitleTemplate(defaultAgentLabel(agent.name, agent.id)),
        },
  );
  // undefined = keep the current route; string = a destination id; PUSH_FALLBACK = none.
  const [chosenPush, setChosenPush] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const activeIntegrations = (integrationsQuery.data ?? []).filter((entry) =>
    binding ? entry.integrationId === binding.integrationId : isActiveIntegration(entry, nowMs),
  );
  const integration =
    activeIntegrations.find((entry) => entry.integrationId === chosenIntegrationId) ??
    (activeIntegrations.length === 1 ? activeIntegrations[0] : undefined);
  const integrationId = binding?.integrationId ?? integration?.integrationId ?? null;

  // The agentes.chat workspace id is not exposed to the web client: reuse the edited link's
  // or a sibling link's on the same connection, else the owner types it once.
  const knownOrg =
    binding?.callerOrg ??
    (bindingsQuery.data ?? []).find((entry) => entry.integrationId === integrationId)?.callerOrg ??
    null;
  const callerOrg = (knownOrg ?? typedOrg).trim();

  const project = projects.find((entry) => entry.id === projectId) ?? null;
  const fallbackSelection: ModelSelection =
    project?.defaultModelSelection ?? buildModelSelection("codex", DEFAULT_MODEL);
  const effectiveSelection = selection ?? fallbackSelection;

  const destinations = (destinationsQuery.data ?? []).filter(
    (destination) =>
      destination.integrationId === integrationId &&
      projectId !== null &&
      destination.projectIds.includes(projectId),
  );
  const currentPush =
    binding === null
      ? null
      : ((destinationsQuery.data ?? []).find(
          (destination) => destination.bindingId === binding.bindingId,
        ) ?? null);
  const pushValue = chosenPush ?? currentPush?.destinationId ?? PUSH_FALLBACK;
  const projectName = (id: string) => projects.find((entry) => entry.id === id)?.name ?? id;
  const destinationLabel = (destination: ExternalMcpPushDestination) => {
    const covered = destination.projectIds.map(projectName).join(", ");
    return destination.bindingId !== null && destination.bindingId !== binding?.bindingId
      ? t("bots:hostedLinkPushRoutedElsewhere", { value0: covered })
      : covered;
  };

  const runtimeLabel = (mode: RuntimeMode) => runtimeModePresentation(mode, undefined, t).label;
  const environmentLabel = (value: BindingEnvironment) =>
    value === "local" ? t("computer:worktreeMode_local") : t("common:worktreeMode_worktree");

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!integration || !projectId) throw new Error(t("bots:unknownError"));
      const label = binding?.agentLabel ?? defaultAgentLabel(agent.name, agent.id);
      const savedPolicy = normalizeLinkPolicy(policy);
      const saved = await ensureNativeApi().server.upsertExternalMcpBotBinding({
        ...(binding ? { bindingId: binding.bindingId } : {}),
        integrationId: integration.integrationId,
        callerOrg,
        callerAgentId: binding?.callerAgentId ?? agent.id,
        agentLabel: label,
        projectId,
        capabilities: bindingCapabilities({
          base: binding?.capabilities ?? integration.capabilities,
          envCeiling,
          runtimeCeiling,
        }),
        writeGrants: savedPolicy.writeGrants,
        runtimeCeiling,
        envCeiling,
        defaults: bindingDefaultsFromSelection({
          selection: effectiveSelection,
          environment,
          runtimeMode,
        }),
        threadTitleTemplate: savedPolicy.threadTitleTemplate,
        docPaths: savedPolicy.docPaths,
        ownerNotes: savedPolicy.ownerNotes,
      });
      // Route the chosen destination to this link (BOT-107); release the previous one.
      const nextPush = pushValue === PUSH_FALLBACK ? null : pushValue;
      const previousPush = currentPush?.destinationId ?? null;
      if (nextPush !== previousPush) {
        const server = ensureNativeApi().server;
        if (previousPush !== null) {
          await server.setExternalMcpPushDestinationBinding({
            destinationId: previousPush,
            bindingId: null,
          });
        }
        if (nextPush !== null) {
          await server.setExternalMcpPushDestinationBinding({
            destinationId: nextPush,
            bindingId: saved.bindingId,
          });
        }
      }
      return saved;
    },
    onSuccess: () => {
      toastManager.add({ type: "success", title: t("bots:hostedLinkSaved") });
      onDone();
    },
    onError: (cause: unknown) => setError(errorMessage(cause, t("bots:unknownError"))),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: EXTERNAL_MCP_BOT_BINDINGS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: externalMcpPushQueryKeys.all });
    },
  });

  const canSubmit =
    integration !== undefined &&
    projectId !== null &&
    callerOrg.length > 0 &&
    linkPolicyIsValid(policy) &&
    !saveMutation.isPending;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setError(null);
    saveMutation.mutate();
  };

  const changeEnvCeiling = (value: BindingEnvironment) => {
    setEnvCeiling(value);
    if (environment !== null && !environmentsWithin(value).includes(environment)) {
      setEnvironment(null);
    }
  };
  const changeRuntimeCeiling = (value: RuntimeMode) => {
    setRuntimeCeiling(value);
    if (runtimeMode !== null && !runtimeModesWithin(value).includes(runtimeMode)) {
      setRuntimeMode(null);
    }
  };

  return (
    <>
      <DialogPanel>
        <form id={formId} className="flex flex-col gap-3" onSubmit={submit} noValidate>
          {binding ? null : activeIntegrations.length === 0 ? (
            <p className="text-ui-sm text-muted-foreground">
              {integrationsQuery.isPending
                ? t("bots:hostedProjectLinksLoading")
                : t("bots:pushDestinationNoIntegrations")}
            </p>
          ) : activeIntegrations.length > 1 ? (
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:pushDestinationIntegration")}
              <SettingsSelectControl
                value={integration?.integrationId ?? null}
                onValueChange={(value) => {
                  setIntegrationId(value);
                  setChosenPush(undefined);
                }}
                ariaLabel={t("bots:pushDestinationIntegration")}
                triggerClassName="w-full"
                valueContent={integration?.name ?? t("bots:pushDestinationChooseIntegration")}
              >
                {activeIntegrations.map((entry) => (
                  <SelectItem hideIndicator key={entry.integrationId} value={entry.integrationId}>
                    {entry.name}
                  </SelectItem>
                ))}
              </SettingsSelectControl>
            </label>
          ) : null}

          <div className="flex flex-col gap-1.5 text-ui-sm">
            <span>{t("bots:hostedLinkProject")}</span>
            {binding ? (
              <p className="text-ui">{projectName(binding.projectId)}</p>
            ) : (
              <ProjectPicker
                selectionMode="project"
                selectedProjectId={projectId}
                onSelectProject={(next) => {
                  setProjectId(next);
                  setChosenPush(undefined);
                }}
                emptyTriggerLabel={t("bots:hostedLinkChooseProject")}
              />
            )}
          </div>

          {knownOrg === null ? (
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:hostedLinkOrg")}
              <Input
                value={typedOrg}
                onChange={(event) => setTypedOrg(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <span className="text-ui-xs text-muted-foreground">
                {t("bots:hostedLinkOrgHint")}
              </span>
            </label>
          ) : null}

          <GroupModelRow
            title={t("bots:hostedLinkModel")}
            description={t("bots:hostedLinkModelDescription")}
            selection={effectiveSelection}
            defaultSelection={project?.defaultModelSelection ?? null}
            projectCwd={project?.cwd ?? ""}
            onChange={setSelection}
          />
          <GroupEffortRow
            title={t("bots:hostedLinkEffort")}
            description={t("bots:hostedLinkEffortDescription")}
            selection={effectiveSelection}
            projectCwd={project?.cwd ?? ""}
            onChange={setSelection}
          />

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:hostedLinkEnvCeiling")}
              <SettingsSelectControl
                value={envCeiling}
                onValueChange={(value) => changeEnvCeiling(value as BindingEnvironment)}
                ariaLabel={t("bots:hostedLinkEnvCeiling")}
                triggerClassName="w-full"
                valueContent={environmentLabel(envCeiling)}
              >
                {BINDING_ENVIRONMENTS.map((value) => (
                  <SelectItem hideIndicator key={value} value={value}>
                    {environmentLabel(value)}
                  </SelectItem>
                ))}
              </SettingsSelectControl>
            </label>
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:hostedLinkEnvironment")}
              <SettingsSelectControl
                value={environment ?? UNSET}
                onValueChange={(value) =>
                  setEnvironment(value === UNSET ? null : (value as BindingEnvironment))
                }
                ariaLabel={t("bots:hostedLinkEnvironment")}
                triggerClassName="w-full"
                valueContent={
                  environment ? environmentLabel(environment) : t("bots:hostedLinkDefaultUnset")
                }
              >
                <SelectItem hideIndicator value={UNSET}>
                  {t("bots:hostedLinkDefaultUnset")}
                </SelectItem>
                {environmentsWithin(envCeiling).map((value) => (
                  <SelectItem hideIndicator key={value} value={value}>
                    {environmentLabel(value)}
                  </SelectItem>
                ))}
              </SettingsSelectControl>
            </label>
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:hostedLinkRuntimeCeiling")}
              <SettingsSelectControl
                value={runtimeCeiling}
                onValueChange={(value) => changeRuntimeCeiling(value as RuntimeMode)}
                ariaLabel={t("bots:hostedLinkRuntimeCeiling")}
                triggerClassName="w-full"
                valueContent={runtimeLabel(runtimeCeiling)}
              >
                {RUNTIME_MODES.map((mode) => (
                  <SelectItem hideIndicator key={mode} value={mode}>
                    {runtimeLabel(mode)}
                  </SelectItem>
                ))}
              </SettingsSelectControl>
            </label>
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:hostedLinkRuntime")}
              <SettingsSelectControl
                value={runtimeMode ?? UNSET}
                onValueChange={(value) =>
                  setRuntimeMode(value === UNSET ? null : (value as RuntimeMode))
                }
                ariaLabel={t("bots:hostedLinkRuntime")}
                triggerClassName="w-full"
                valueContent={
                  runtimeMode ? runtimeLabel(runtimeMode) : t("bots:hostedLinkDefaultUnset")
                }
              >
                <SelectItem hideIndicator value={UNSET}>
                  {t("bots:hostedLinkDefaultUnset")}
                </SelectItem>
                {runtimeModesWithin(runtimeCeiling).map((mode) => (
                  <SelectItem hideIndicator key={mode} value={mode}>
                    {runtimeLabel(mode)}
                  </SelectItem>
                ))}
              </SettingsSelectControl>
            </label>
          </div>

          <label className="flex flex-col gap-1.5 text-ui-sm">
            {t("bots:hostedLinkPush")}
            <SettingsSelectControl
              value={pushValue}
              onValueChange={setChosenPush}
              ariaLabel={t("bots:hostedLinkPush")}
              triggerClassName="w-full"
              valueContent={
                pushValue === PUSH_FALLBACK
                  ? t("bots:hostedLinkPushFallback")
                  : (() => {
                      const chosen = (destinationsQuery.data ?? []).find(
                        (destination) => destination.destinationId === pushValue,
                      );
                      return chosen ? destinationLabel(chosen) : pushValue;
                    })()
              }
            >
              <SelectItem hideIndicator value={PUSH_FALLBACK}>
                {t("bots:hostedLinkPushFallback")}
              </SelectItem>
              {destinations.map((destination) => (
                <SelectItem
                  hideIndicator
                  key={destination.destinationId}
                  value={destination.destinationId}
                >
                  {destinationLabel(destination)}
                </SelectItem>
              ))}
            </SettingsSelectControl>
            <span className="text-ui-xs text-muted-foreground">{t("bots:hostedLinkPushHint")}</span>
          </label>

          <HostedBotsLinkPolicyFields
            value={policy}
            onChange={setPolicy}
            disabled={saveMutation.isPending}
          />

          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onDone} disabled={saveMutation.isPending}>
          {t("common:form_cancel")}
        </Button>
        <Button type="submit" form={formId} size="sm" disabled={!canSubmit}>
          {t("bots:hostedLinkSave")}
        </Button>
      </DialogFooter>
    </>
  );
}
