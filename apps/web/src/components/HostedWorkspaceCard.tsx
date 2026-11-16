import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useAppSettings } from "~/appSettings";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useTranslation } from "~/i18n";
import { canEmbedHostedWorkspace, normalizeHostedWorkspaceUrl } from "~/lib/hostedWorkspaceUrl";
import { ArrowUpRightIcon } from "~/lib/icons";
import { ensureNativeApi } from "~/nativeApi";
import { useHostedWorkspaceStore } from "~/hostedWorkspaceStore";
import { McpConnectorConnectDialog } from "~/components/settings/McpConnectorConnectDialog";
import { MCP_CONNECTORS_QUERY_KEY, mcpConnectorsQueryOptions } from "~/lib/mcpConnectorsReactQuery";
import { readExecutionContext } from "~/lib/hosts/executionContext";
import { serverAuthSessionQueryOptions } from "~/lib/serverReactQuery";

export function HostedWorkspaceCard() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const id = useId();
  const queryClient = useQueryClient();
  const connectors = useQuery(mcpConnectorsQueryOptions());
  const authSession = useQuery(serverAuthSessionQueryOptions());
  const canEdit = authSession.data?.role === "owner" || Boolean(window.desktopBridge);
  const [connecting, setConnecting] = useState(false);
  const [draftUrl, setDraftUrl] = useState<string | null>(null);
  const [error, setError] = useState<"invalid" | "open" | null>(null);
  const [opening, setOpening] = useState(false);
  const savedUrl = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const editing = canEdit && (draftUrl !== null || !savedUrl);
  const mcpUrl = savedUrl ? new URL("/mcp", savedUrl).href : null;
  const connected =
    connectors.data?.some(
      (connector) =>
        connector.transport !== "stdio" &&
        (connector.url === mcpUrl ||
          connector.url === (savedUrl ? new URL(savedUrl).origin : null)) &&
        connector.status === "connected",
    ) ?? false;

  const save = () => {
    const value = (draftUrl ?? settings.hostedWorkspaceUrl).trim();
    const url = normalizeHostedWorkspaceUrl(value);
    if (value && !url) {
      setError("invalid");
      return;
    }
    updateSettings({ hostedWorkspaceUrl: url ?? "" });
    setDraftUrl(null);
    setError(null);
  };

  const open = async () => {
    if (!savedUrl || opening) return;
    if (canEmbedHostedWorkspace(savedUrl)) {
      useHostedWorkspaceStore.getState().show();
      return;
    }
    setOpening(true);
    setError(null);
    try {
      await ensureNativeApi().shell.openExternal(savedUrl);
    } catch {
      setError("open");
    } finally {
      setOpening(false);
    }
  };

  return (
    <>
      <section
        aria-labelledby={`${id}-heading`}
        className="rounded-2xl border border-border/70 bg-background/45 p-4 sm:p-5"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h2 id={`${id}-heading`} className="text-ui-lg font-semibold text-foreground">
              {t("bots:hostedWorkspaceTitle")}
            </h2>
            <p className="mt-0.5 text-ui-sm text-muted-foreground">
              {t("bots:hostedWorkspaceDescription")}
            </p>
            {!editing && savedUrl ? (
              <p className="mt-2 break-all text-ui-sm text-muted-foreground">{savedUrl}</p>
            ) : null}
          </div>
          {!editing ? (
            <div className="flex shrink-0 flex-wrap gap-2">
              <Button
                size="sm"
                shape="capsule"
                variant="outline"
                disabled={
                  !canEdit ||
                  !savedUrl ||
                  connected ||
                  connectors.isPending ||
                  Boolean(readExecutionContext()?.remote)
                }
                onClick={() => setConnecting(true)}
              >
                {t(
                  connected ? "bots:hostedWorkspaceMcpConnected" : "bots:hostedWorkspaceConnectMcp",
                )}
              </Button>
              <Button
                size="sm"
                shape="capsule"
                disabled={!savedUrl || opening}
                onClick={() => void open()}
              >
                {t(
                  canEmbedHostedWorkspace(savedUrl)
                    ? "bots:hostedWorkspaceOpenInSynara"
                    : "bots:hostedWorkspaceOpen",
                )}
                <ArrowUpRightIcon className="size-3.5" />
              </Button>
              {canEdit ? (
                <Button
                  size="sm"
                  shape="capsule"
                  variant="outline"
                  onClick={() => {
                    setDraftUrl(settings.hostedWorkspaceUrl);
                    setError(null);
                  }}
                >
                  {t("bots:hostedWorkspaceChange")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {editing ? (
          <form
            className="mt-4 space-y-2"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <label htmlFor={`${id}-url`} className="text-ui-sm font-medium text-foreground">
              {t("bots:hostedWorkspaceUrlLabel")}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id={`${id}-url`}
                type="url"
                autoComplete="url"
                maxLength={4096}
                value={draftUrl ?? settings.hostedWorkspaceUrl}
                placeholder={t("bots:hostedWorkspaceUrlPlaceholder")}
                aria-invalid={error === "invalid" || undefined}
                aria-describedby={error ? `${id}-error` : undefined}
                onChange={(event) => {
                  setDraftUrl(event.target.value);
                  setError(null);
                }}
              />
              <div className="flex shrink-0 flex-wrap gap-2">
                <Button type="submit" size="sm" shape="capsule">
                  {t("bots:hostedWorkspaceSave")}
                </Button>
                {savedUrl ? (
                  <Button
                    type="button"
                    size="sm"
                    shape="capsule"
                    variant="outline"
                    onClick={() => {
                      setDraftUrl(null);
                      setError(null);
                    }}
                  >
                    {t("bots:hostedWorkspaceCancel")}
                  </Button>
                ) : null}
              </div>
            </div>
          </form>
        ) : null}
        {error ? (
          <p id={`${id}-error`} role="alert" className="mt-2 text-ui-sm text-destructive">
            {t(
              error === "invalid"
                ? "bots:hostedWorkspaceInvalidUrl"
                : "bots:hostedWorkspaceOpenFailed",
            )}
          </p>
        ) : null}
      </section>
      <McpConnectorConnectDialog
        target={
          connecting && mcpUrl
            ? { presetId: null, name: "agentes.chat", url: mcpUrl, docsUrl: null }
            : null
        }
        onOpenChange={setConnecting}
        onConnected={() => {
          setConnecting(false);
          void queryClient.invalidateQueries({ queryKey: MCP_CONNECTORS_QUERY_KEY });
        }}
      />
    </>
  );
}
