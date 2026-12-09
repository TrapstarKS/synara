import type { DesktopHostedSynaraConnectionState } from "@synara/contracts";
import {
  EXTERNAL_MCP_TOOL_ACCESS,
  EXTERNAL_MCP_TOOL_POLICY_VERSION,
  type ExternalMcpToolAccess,
  type ExternalMcpToolName,
} from "@synara/shared/externalMcpToolAccess";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "~/i18n";
import { Button } from "~/components/ui/button";
import { StatusChip } from "~/components/ui/status-chip";

const TOOL_NAMES = Object.keys(EXTERNAL_MCP_TOOL_ACCESS) as ExternalMcpToolName[];

const ACCESS_LABEL = {
  read: "bots:hostedPermissionsAccessRead",
  approval: "bots:hostedPermissionsAccessApproval",
  write: "bots:hostedPermissionsAccessWrite",
  off: "bots:hostedPermissionsAccessOff",
} as const satisfies Record<ExternalMcpToolAccess, string>;

const ACCESS_DOT: Record<ExternalMcpToolAccess, string> = {
  read: "bg-success",
  approval: "bg-warning",
  write: "bg-destructive",
  off: "bg-muted-foreground/50",
};

/** Per-tool class: the shared table's access when its capability is granted, otherwise off. */
export function hostedBotsToolAccess(
  name: ExternalMcpToolName,
  capabilities: readonly string[] | null,
): ExternalMcpToolAccess {
  const policy = EXTERNAL_MCP_TOOL_ACCESS[name];
  return capabilities === null || capabilities.includes(policy.capability) ? policy.access : "off";
}

function formatDate(value: string, locale: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}

/**
 * Read-only view of what the "Connect Synara" grant allows. On desktop it reads the
 * saved connection over the bridge and offers "Reapply policy"; elsewhere it shows only
 * the policy table, since the grant lives on the desktop.
 */
export function HostedBotsPermissions() {
  const { t, formatLocale } = useTranslation();
  const id = useId();
  const connection = window.desktopBridge?.hostedWorkspace?.synaraConnection;
  const [state, setState] = useState<DesktopHostedSynaraConnectionState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!connection) return;
    let active = true;
    void connection.getState().then(
      (value) => {
        if (active) setState(value);
      },
      (cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : t("bots:hostedSynaraFailed"));
      },
    );
    return () => {
      active = false;
    };
  }, [connection, t]);

  const reapply = connection?.reapply;
  const connected = state?.status === "connected";
  const expired =
    state?.expiresAt != null && !connected && Date.parse(state.expiresAt) <= Date.now();
  // Without the desktop grant (web/remote) the classes come straight from the policy table.
  const capabilities = connection ? (connected ? (state.capabilities ?? []) : []) : null;
  const policyVersion = state?.policyVersion ?? null;

  const runReapply = async () => {
    if (!reapply) return;
    setBusy(true);
    setError(null);
    try {
      setState(await reapply());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("bots:hostedSynaraFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      data-slot="hosted-bots-permissions"
      className="rounded-2xl border border-border/70 bg-background/45 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 id={`${id}-title`} className="text-ui-lg font-semibold">
            {t("bots:hostedPermissionsTitle")}
          </h2>
          <p className="text-ui-sm text-muted-foreground">
            {t(
              connection
                ? "bots:hostedPermissionsDescription"
                : "bots:hostedPermissionsDesktopOnly",
            )}
          </p>
        </div>
        {reapply && (connected || expired) ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void runReapply()}>
            {t("bots:hostedPermissionsReapply")}
          </Button>
        ) : null}
      </div>

      {connection ? (
        <div role="status" className="mt-3 space-y-1 text-ui-sm">
          <p>{t(connected ? "bots:hostedSynaraConnected" : "bots:hostedSynaraDisconnected")}</p>
          {state?.expiresAt ? (
            <p className={expired ? "text-destructive" : "text-muted-foreground"}>
              {t(expired ? "bots:hostedPermissionsExpired" : "bots:hostedPermissionsValidUntil", {
                date: formatDate(state.expiresAt, formatLocale),
              })}
            </p>
          ) : null}
          {connected && policyVersion !== null ? (
            <p
              className={
                policyVersion === EXTERNAL_MCP_TOOL_POLICY_VERSION
                  ? "text-muted-foreground"
                  : "text-destructive"
              }
            >
              {policyVersion === EXTERNAL_MCP_TOOL_POLICY_VERSION
                ? t("bots:hostedPermissionsPolicyCurrent", { version: policyVersion })
                : t("bots:hostedPermissionsPolicyOutdated", {
                    version: policyVersion,
                    current: EXTERNAL_MCP_TOOL_POLICY_VERSION,
                  })}
            </p>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2 text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}

      {connected ? (
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <h3 className="text-ui font-medium">{t("bots:hostedPermissionsCapabilities")}</h3>
            <ul
              className="mt-1 flex flex-wrap gap-1.5"
              aria-label={t("bots:hostedPermissionsCapabilities")}
            >
              {(state.capabilities ?? []).map((capability) => (
                <li
                  key={capability}
                  className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-ui-xs"
                >
                  {capability}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h3 className="text-ui font-medium">{t("bots:hostedPermissionsProjects")}</h3>
            {state.projects?.length ? (
              <ul
                className="mt-1 space-y-0.5 text-ui-sm"
                aria-label={t("bots:hostedPermissionsProjects")}
              >
                {state.projects.map((project) => (
                  <li key={project.projectId} className="truncate">
                    {project.title}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-ui-sm text-muted-foreground">
                {t("bots:hostedPermissionsNoProjects")}
              </p>
            )}
          </div>
        </div>
      ) : null}

      <h3 className="mt-4 text-ui font-medium">{t("bots:hostedPermissionsTools")}</h3>
      <ul className="mt-1 divide-y divide-border/60" aria-label={t("bots:hostedPermissionsTools")}>
        {TOOL_NAMES.map((name) => {
          const access = hostedBotsToolAccess(name, capabilities);
          return (
            <li
              key={name}
              data-tool={name}
              data-access={access}
              className="flex items-center justify-between gap-3 py-1.5"
            >
              <span className="min-w-0 truncate font-mono text-ui-xs">{name}</span>
              <StatusChip dotClassName={ACCESS_DOT[access]} className="shrink-0">
                {t(ACCESS_LABEL[access])}
              </StatusChip>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
