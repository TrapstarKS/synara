import type {
  ExternalMcpIntegration,
  ExternalMcpPushDestination,
  ExternalMcpPushDestinationId,
  ExternalMcpPushDeliveryStatus,
} from "@synara/contracts";
import { ProjectId } from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type FormEvent } from "react";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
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
import { StatusChip } from "~/components/ui/status-chip";
import { toastManager } from "~/components/ui/toast";
import { SettingsSelectControl } from "~/components/settings/SettingControls";
import { useTranslation } from "~/i18n";
import { externalMcpPushQueryKeys, externalMcpPushQueryOptions } from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { ensureNativeApi } from "~/nativeApi";

const SHELL_PROJECTS_QUERY_KEY = ["orchestration", "externalMcpProjects"] as const;

type ProjectOption = { readonly projectId: string; readonly title: string };

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isActiveIntegration(integration: ExternalMcpIntegration, nowMs: number): boolean {
  return integration.revokedAt === null && Date.parse(integration.expiresAt) > nowMs;
}

/**
 * "Events for bots": push destinations that receive `synara.event.v1` deliveries.
 * The webhook URL and signing secret are typed once into a dialog and are never shown
 * again; the RPCs never return them and the dialogs drop them when they close.
 */
export function HostedBotsDestinations() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const destinations = useQuery(externalMcpPushQueryOptions.destinations());
  const integrations = useQuery(externalMcpPushQueryOptions.integrations());
  const anyAllProjectScope =
    integrations.data?.some((integration) => integration.projectScope === "all") ?? false;
  const shellProjects = useQuery({
    queryKey: SHELL_PROJECTS_QUERY_KEY,
    queryFn: () => ensureNativeApi().orchestration.getShellSnapshot(),
    enabled: anyAllProjectScope,
    staleTime: 5_000,
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [rotateTarget, setRotateTarget] = useState<ExternalMcpPushDestination | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ExternalMcpPushDestination | null>(null);

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: externalMcpPushQueryKeys.all });

  const revokeMutation = useMutation({
    mutationFn: (destinationId: ExternalMcpPushDestinationId) =>
      ensureNativeApi().server.removeExternalMcpPushDestination({ destinationId }),
    onSuccess: () => {
      setRevokeTarget(null);
      toastManager.add({ type: "success", title: t("bots:pushDestinationRevoked") });
    },
    onError: (error: unknown) =>
      toastManager.add({
        type: "error",
        title: t("bots:pushDestinationRevokeFailed"),
        description: errorMessage(error, t("bots:unknownError")),
      }),
    onSettled: () => invalidate(),
  });

  const integrationById = new Map(
    (integrations.data ?? []).map((integration) => [integration.integrationId, integration]),
  );
  const projectTitles = new Map<string, string>();
  for (const project of shellProjects.data?.projects ?? []) {
    projectTitles.set(project.id, project.title);
  }
  for (const integration of integrations.data ?? []) {
    for (const grant of integration.allowedProjects) {
      projectTitles.set(grant.projectId, grant.title);
    }
  }
  const projectOptionsFor = (integration: ExternalMcpIntegration): ProjectOption[] =>
    integration.projectScope === "all"
      ? (shellProjects.data?.projects ?? []).map((project) => ({
          projectId: project.id,
          title: project.title,
        }))
      : integration.allowedProjects.map((grant) => ({
          projectId: grant.projectId,
          title: grant.title,
        }));

  const list = destinations.data ?? [];

  return (
    <section
      data-slot="hosted-bots-destinations"
      aria-label={t("bots:pushDestinationsTitle")}
      className="rounded-2xl border border-border/70 bg-background/45 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-ui font-medium">{t("bots:pushDestinationsTitle")}</h2>
          <p className="mt-1 text-ui-sm text-muted-foreground">
            {t("bots:pushDestinationsDescription")}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setCreateOpen(true)}>
          {t("bots:pushDestinationAdd")}
        </Button>
      </div>

      <div className="mt-4">
        {destinations.isPending ? (
          <p role="status" className="text-ui-sm text-muted-foreground">
            {t("bots:pushDestinationsLoading")}
          </p>
        ) : destinations.isError ? (
          <div className="flex flex-col items-start gap-2">
            <p role="alert" className="text-ui-sm text-destructive">
              {t("bots:pushDestinationsLoadFailed")}
            </p>
            <Button
              size="sm"
              variant="outline"
              disabled={destinations.isFetching}
              onClick={() => void destinations.refetch()}
            >
              {t("bots:tryAgain")}
            </Button>
          </div>
        ) : list.length === 0 ? (
          <p className="text-ui-sm text-muted-foreground">{t("bots:pushDestinationsEmpty")}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {list.map((destination) => (
              <HostedBotsDestinationRow
                key={destination.destinationId}
                destination={destination}
                integrationName={integrationById.get(destination.integrationId)?.name ?? null}
                projectTitles={destination.projectIds.map(
                  (projectId) => projectTitles.get(projectId) ?? projectId,
                )}
                onRotate={() => setRotateTarget(destination)}
                onRevoke={() => setRevokeTarget(destination)}
              />
            ))}
          </ul>
        )}
      </div>

      <CreateDestinationDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        integrations={integrations.data ?? []}
        projectOptionsFor={projectOptionsFor}
        onSaved={() => void invalidate()}
      />
      <RotateSecretDialog
        target={rotateTarget}
        onClose={() => setRotateTarget(null)}
        onSaved={() => void invalidate()}
      />
      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("bots:pushDestinationRevokeTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("bots:pushDestinationRevokeDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" size="sm" />}
              disabled={revokeMutation.isPending}
            >
              {t("bots:hostedWorkspaceCancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              size="sm"
              disabled={revokeMutation.isPending || revokeTarget === null}
              onClick={() => {
                if (revokeTarget) revokeMutation.mutate(revokeTarget.destinationId);
              }}
            >
              {t("bots:pushDestinationRevoke")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}

function HostedBotsDestinationRow({
  destination,
  integrationName,
  projectTitles,
  onRotate,
  onRevoke,
}: {
  destination: ExternalMcpPushDestination;
  integrationName: string | null;
  projectTitles: readonly string[];
  onRotate: () => void;
  onRevoke: () => void;
}) {
  const { t, formatLocale } = useTranslation();
  const status = useQuery(externalMcpPushQueryOptions.deliveryStatus(destination.destinationId));
  const needsReconfigure = (status.data?.status ?? destination.status) === "needs-reconfigure";
  const name = integrationName ?? t("bots:pushDestinationUnknownIntegration");

  return (
    <li
      data-slot="hosted-bots-destination"
      aria-label={name}
      className="flex flex-col gap-2 rounded-xl border border-border/60 px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-ui font-medium">{name}</span>
          <StatusChip
            variant="pill"
            className={cn(
              needsReconfigure
                ? "bg-destructive/10 text-destructive"
                : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
            )}
          >
            {needsReconfigure ? t("bots:pushStatus_needsReconfigure") : t("bots:pushStatus_active")}
          </StatusChip>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant={needsReconfigure ? "default" : "ghost"} onClick={onRotate}>
            {t("bots:pushDestinationRotate")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onRevoke}>
            {t("bots:pushDestinationRevoke")}
          </Button>
        </div>
      </div>
      {needsReconfigure ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {t("bots:pushDestinationNeedsReconfigure")}
        </p>
      ) : null}
      <dl className="grid gap-x-4 gap-y-1 text-ui-sm sm:grid-cols-[auto_1fr]">
        <dt className="text-muted-foreground">{t("bots:pushDestinationProjects")}</dt>
        <dd className="min-w-0 truncate">{projectTitles.join(", ")}</dd>
        <dt className="text-muted-foreground">{t("bots:pushDestinationOrigin")}</dt>
        <dd>{t("bots:pushOrigin_ownThreads")}</dd>
        <dt className="text-muted-foreground">{t("bots:pushDestinationDeliveries")}</dt>
        <dd className="tabular-nums">
          <DeliverySummary status={status.data} failed={status.isError} />
        </dd>
        <dt className="text-muted-foreground">{t("bots:pushDestinationLastDelivered")}</dt>
        <dd>
          {status.data?.lastDeliveredAt
            ? new Date(status.data.lastDeliveredAt).toLocaleString(formatLocale)
            : t("bots:pushDestinationNever")}
        </dd>
      </dl>
    </li>
  );
}

function DeliverySummary({
  status,
  failed,
}: {
  status: ExternalMcpPushDeliveryStatus | undefined;
  failed: boolean;
}) {
  const { t } = useTranslation();
  if (failed) return <>{t("bots:pushDeliveriesUnavailable")}</>;
  if (!status) return <>…</>;
  const { counts } = status;
  return (
    <>
      {t("bots:pushDeliveriesSummary", {
        pending: counts.pending + counts.sending,
        delivered: counts.received + counts.done,
        failed: counts.failed + counts.expired,
      })}
    </>
  );
}

function CreateDestinationDialog({
  open,
  onOpenChange,
  integrations,
  projectOptionsFor,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  integrations: readonly ExternalMcpIntegration[];
  projectOptionsFor: (integration: ExternalMcpIntegration) => ProjectOption[];
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [integrationId, setIntegrationId] = useState<string | null>(null);
  const [selectedProjects, setSelectedProjects] = useState<ReadonlySet<string>>(new Set());
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [nowMs] = useState(() => Date.now());

  const active = integrations.filter((integration) => isActiveIntegration(integration, nowMs));
  const integration =
    active.find((entry) => entry.integrationId === integrationId) ??
    (active.length === 1 ? active[0] : undefined);
  const projectOptions = integration ? projectOptionsFor(integration) : [];

  // Local state holds credentials; drop all of it whenever the dialog closes.
  const reset = () => {
    setIntegrationId(null);
    setSelectedProjects(new Set());
    setUrl("");
    setSecret("");
    setError(null);
  };
  const close = () => {
    reset();
    onOpenChange(false);
  };

  const createMutation = useMutation({
    mutationFn: (input: {
      integrationId: ExternalMcpIntegration["integrationId"];
      projectIds: string[];
      url: string;
      secret: string;
    }) =>
      ensureNativeApi().server.createExternalMcpPushDestination({
        integrationId: input.integrationId,
        projectIds: input.projectIds.map((projectId) => ProjectId.makeUnsafe(projectId)),
        url: input.url,
        secret: input.secret,
      }),
    onSuccess: () => {
      close();
      toastManager.add({ type: "success", title: t("bots:pushDestinationSaved") });
    },
    onError: (cause: unknown) => setError(errorMessage(cause, t("bots:unknownError"))),
    onSettled: () => onSaved(),
  });

  const canSubmit =
    integration !== undefined &&
    selectedProjects.size > 0 &&
    url.trim().length > 0 &&
    secret.length > 0 &&
    !createMutation.isPending;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !integration) return;
    setError(null);
    createMutation.mutate({
      integrationId: integration.integrationId,
      projectIds: [...selectedProjects],
      url: url.trim(),
      secret,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
        else onOpenChange(true);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("bots:pushDestinationCreateTitle")}</DialogTitle>
          <DialogDescription>{t("bots:pushDestinationCreateDescription")}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form id={formId} className="flex flex-col gap-3" onSubmit={submit} noValidate>
            {active.length === 0 ? (
              <p className="text-ui-sm text-muted-foreground">
                {t("bots:pushDestinationNoIntegrations")}
              </p>
            ) : (
              <label className="flex flex-col gap-1.5 text-ui-sm">
                {t("bots:pushDestinationIntegration")}
                <SettingsSelectControl
                  value={integration?.integrationId ?? null}
                  onValueChange={(value) => {
                    setIntegrationId(value);
                    setSelectedProjects(new Set());
                  }}
                  ariaLabel={t("bots:pushDestinationIntegration")}
                  triggerClassName="w-full"
                  valueContent={integration?.name ?? t("bots:pushDestinationChooseIntegration")}
                >
                  {active.map((entry) => (
                    <SelectItem hideIndicator key={entry.integrationId} value={entry.integrationId}>
                      {entry.name}
                    </SelectItem>
                  ))}
                </SettingsSelectControl>
              </label>
            )}
            {integration ? (
              <fieldset className="flex flex-col gap-1.5">
                <legend className="mb-1.5 text-ui-sm">{t("bots:pushDestinationProjects")}</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {projectOptions.map((project) => {
                    const checked = selectedProjects.has(project.projectId);
                    return (
                      <label
                        key={project.projectId}
                        className={cn(
                          "flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 text-ui leading-snug transition-colors",
                          checked ? "border-foreground/30 bg-muted/70" : "border-border/70",
                        )}
                      >
                        <span className="min-w-0 truncate">{project.title}</span>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedProjects((current) => {
                              const next = new Set(current);
                              if (checked) next.delete(project.projectId);
                              else next.add(project.projectId);
                              return next;
                            })
                          }
                        />
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:pushDestinationUrl")}
              <Input
                value={url}
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                placeholder="https://workspace.example.com/…"
                aria-invalid={error ? true : undefined}
                onChange={(event) => {
                  setUrl(event.target.value);
                  setError(null);
                }}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:pushDestinationSecret")}
              <Input
                value={secret}
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={1024}
                aria-invalid={error ? true : undefined}
                onChange={(event) => {
                  setSecret(event.target.value);
                  setError(null);
                }}
              />
            </label>
            <p className="text-ui-xs text-muted-foreground">{t("bots:pushDestinationOnceNote")}</p>
            {error ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            {t("bots:hostedWorkspaceCancel")}
          </Button>
          <Button type="submit" form={formId} disabled={!canSubmit}>
            {t("bots:pushDestinationSave")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RotateSecretDialog({
  target,
  onClose,
  onSaved,
}: {
  target: ExternalMcpPushDestination | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setSecret("");
    setError(null);
    onClose();
  };

  const rotateMutation = useMutation({
    mutationFn: (input: { destinationId: ExternalMcpPushDestinationId; secret: string }) =>
      ensureNativeApi().server.rotateExternalMcpPushDestinationSecret(input),
    onSuccess: () => {
      close();
      toastManager.add({ type: "success", title: t("bots:pushDestinationRotated") });
    },
    onError: (cause: unknown) => setError(errorMessage(cause, t("bots:unknownError"))),
    onSettled: () => onSaved(),
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!target || secret.length === 0 || rotateMutation.isPending) return;
    setError(null);
    rotateMutation.mutate({ destinationId: target.destinationId, secret });
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("bots:pushDestinationRotateTitle")}</DialogTitle>
          <DialogDescription>{t("bots:pushDestinationRotateDescription")}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form id={formId} className="flex flex-col gap-3" onSubmit={submit} noValidate>
            <label className="flex flex-col gap-1.5 text-ui-sm">
              {t("bots:pushDestinationSecret")}
              <Input
                value={secret}
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={1024}
                aria-invalid={error ? true : undefined}
                onChange={(event) => {
                  setSecret(event.target.value);
                  setError(null);
                }}
              />
            </label>
            {error ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            {t("bots:hostedWorkspaceCancel")}
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={secret.length === 0 || rotateMutation.isPending}
          >
            {t("bots:pushDestinationRotate")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
