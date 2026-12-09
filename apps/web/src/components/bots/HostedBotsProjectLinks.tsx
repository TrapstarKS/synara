// FILE: HostedBotsProjectLinks.tsx
// Purpose: "Linked projects" in the Bots agent detail: the owner's bindings of one agentes.chat
//          agent to Synara projects (project, default model/effort, write grants with expiry),
//          with edit and remove (confirmed) and a "Link project" entry; both open the binding
//          dialog (BOT-110).
// Layer: Bots UI component
// Exports: HostedBotsProjectLinks

import type { ExternalMcpBotBinding, ExternalMcpBotWriteGrants } from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Spinner } from "~/components/ui/spinner";
import { useTranslation } from "~/i18n";
import {
  EXTERNAL_MCP_BOT_BINDINGS_QUERY_KEY,
  externalMcpBotBindingsQueryOptions,
} from "~/lib/externalMcpBotBindingsReactQuery";
import { ensureNativeApi } from "~/nativeApi";
import { useStore } from "~/store";

import {
  isLinkPolicyGrantActive,
  LINK_POLICY_GRANT_KEYS,
  linkPolicyGrant,
  type LinkPolicyGrantKey,
} from "./hostedBotsLinkPolicy.logic";

const GRANT_LABEL_KEYS = {
  tasks: "bots:hostedProjectLinkGrant_tasks",
  interrupt: "bots:hostedProjectLinkGrant_interrupt",
  automations: "bots:hostedProjectLinkGrant_automations",
  memory: "bots:hostedProjectLinkGrant_memory",
  decisions: "bots:hostedProjectLinkGrant_decisions",
  hubs: "bots:hostedProjectLinkGrant_hubs",
} as const;

/** Grants that are on and not yet expired, with their expiry (null = no expiry). */
function activeGrants(
  grants: ExternalMcpBotWriteGrants,
  nowMs: number,
): { key: LinkPolicyGrantKey; expiresAt: string | null }[] {
  return LINK_POLICY_GRANT_KEYS.flatMap((key) => {
    const grant = linkPolicyGrant(grants, key);
    if (!isLinkPolicyGrantActive(grant, nowMs)) return [];
    return [{ key, expiresAt: grant.expiresAt }];
  });
}

function bindingEffort(binding: ExternalMcpBotBinding): string | null {
  const effort =
    binding.defaults.options?.["effort"] ?? binding.defaults.options?.["reasoningEffort"];
  return typeof effort === "string" && effort.length > 0 ? effort : null;
}

export function HostedBotsProjectLinks({
  agentId,
  onLinkProject,
  onEditLink,
}: {
  /** agentes.chat agent id, matched against `callerAgentId` of each binding. */
  agentId: string;
  /** Opens the binding dialog; the button stays disabled until a dialog is supplied. */
  onLinkProject?: () => void;
  /** Opens the binding dialog on one link; rows show no edit action without it. */
  onEditLink?: (binding: ExternalMcpBotBinding) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const bindingsQuery = useQuery(externalMcpBotBindingsQueryOptions());
  const projects = useStore((state) => state.projects);
  const [pendingRemoval, setPendingRemoval] = useState<ExternalMcpBotBinding | null>(null);

  const bindings = useMemo(
    () => (bindingsQuery.data ?? []).filter((binding) => binding.callerAgentId === agentId),
    [agentId, bindingsQuery.data],
  );
  const projectName = (projectId: string) =>
    projects.find((project) => project.id === projectId)?.name ?? projectId;

  const removeMutation = useMutation({
    mutationFn: (bindingId: string) =>
      ensureNativeApi().server.removeExternalMcpBotBinding({ bindingId }),
    onSuccess: () => {
      setPendingRemoval(null);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: EXTERNAL_MCP_BOT_BINDINGS_QUERY_KEY });
    },
  });

  let body;
  if (bindingsQuery.isPending) {
    body = (
      <div role="status" className="flex items-center gap-2 px-3 text-ui-sm">
        <Spinner className="size-4" />
        {t("bots:hostedProjectLinksLoading")}
      </div>
    );
  } else if (bindingsQuery.isError) {
    // Same shape as the overview error state on this screen (BOT-65 owns the shared states).
    body = (
      <div className="flex flex-col items-start gap-2 px-3" data-slot="hosted-bots-state">
        <p role="alert" className="text-ui-sm text-destructive">
          {t("bots:hostedProjectLinksFailed")}
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={bindingsQuery.isFetching}
          onClick={() => void bindingsQuery.refetch()}
        >
          {t("bots:hostedWorkspaceReload")}
        </Button>
      </div>
    );
  } else if (bindings.length === 0) {
    body = (
      <p className="px-3 text-ui-sm text-muted-foreground">{t("bots:hostedProjectLinksEmpty")}</p>
    );
  } else {
    const nowMs = Date.now();
    body = (
      <ul className="flex flex-col">
        {bindings.map((binding) => (
          <HostedBotsProjectLinkRow
            key={binding.bindingId}
            binding={binding}
            projectName={projectName(binding.projectId)}
            grants={activeGrants(binding.writeGrants, nowMs)}
            removing={removeMutation.isPending && removeMutation.variables === binding.bindingId}
            {...(onEditLink ? { onEdit: () => onEditLink(binding) } : {})}
            onRemove={() => {
              removeMutation.reset();
              setPendingRemoval(binding);
            }}
          />
        ))}
      </ul>
    );
  }

  return (
    <div data-slot="hosted-bots-project-links" className="flex flex-col gap-2">
      {body}
      <div className="px-3">
        <Button size="sm" variant="outline" disabled={!onLinkProject} onClick={onLinkProject}>
          {t("bots:hostedProjectLinkAdd")}
        </Button>
      </div>
      <AlertDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open && !removeMutation.isPending) setPendingRemoval(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("bots:hostedProjectLinkRemoveTitle", {
                value0: pendingRemoval ? projectName(pendingRemoval.projectId) : "",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("bots:hostedProjectLinkRemoveDescription")}
            </AlertDialogDescription>
            {removeMutation.isError ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {t("bots:hostedProjectLinkRemoveFailed")}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button variant="outline" size="sm" />}
              disabled={removeMutation.isPending}
            >
              {t("common:form_cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              size="sm"
              disabled={removeMutation.isPending}
              onClick={() => {
                if (pendingRemoval) removeMutation.mutate(pendingRemoval.bindingId);
              }}
            >
              {t("bots:hostedProjectLinkRemove")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function HostedBotsProjectLinkRow({
  binding,
  projectName,
  grants,
  removing,
  onEdit,
  onRemove,
}: {
  binding: ExternalMcpBotBinding;
  projectName: string;
  grants: { key: LinkPolicyGrantKey; expiresAt: string | null }[];
  removing: boolean;
  onEdit?: () => void;
  onRemove: () => void;
}) {
  const { t, formatLocale } = useTranslation();
  const model = binding.defaults.model ?? null;
  const effort = bindingEffort(binding);
  const modelText = model
    ? effort
      ? `${model} · ${effort}`
      : model
    : t("bots:hostedProjectLinkModelDefault");
  const grantText =
    grants.length === 0
      ? t("bots:hostedProjectLinkNoGrants")
      : grants
          .map(({ key, expiresAt }) => {
            const label = t(GRANT_LABEL_KEYS[key]);
            return expiresAt
              ? t("bots:hostedProjectLinkGrantUntil", {
                  value0: label,
                  value1: new Date(expiresAt).toLocaleDateString(formatLocale),
                })
              : label;
          })
          .join(", ");

  // Binding fields come from the owner but agent labels may echo workspace text: text nodes only.
  return (
    <li
      data-binding-id={binding.bindingId}
      className="flex min-h-10.5 items-center gap-3 rounded-xl px-3 hover:bg-accent/40"
    >
      <div className="min-w-0 flex-1 py-2">
        <p className="truncate text-ui">{projectName}</p>
        <p className="truncate text-ui-xs text-muted-foreground">
          {modelText} · {grantText}
        </p>
      </div>
      {onEdit ? (
        <Button
          size="xs"
          variant="ghost"
          className="shrink-0"
          disabled={removing}
          aria-label={t("bots:hostedProjectLinkEditNamed", { value0: projectName })}
          onClick={onEdit}
        >
          {t("bots:hostedProjectLinkEdit")}
        </Button>
      ) : null}
      <Button
        size="xs"
        variant="ghost"
        className="shrink-0"
        disabled={removing}
        aria-label={t("bots:hostedProjectLinkRemoveNamed", { value0: projectName })}
        onClick={onRemove}
      >
        {t("bots:hostedProjectLinkRemove")}
      </Button>
    </li>
  );
}
