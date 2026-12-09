import type { DesktopHostedSynaraConnectionState } from "@synara/contracts";
import { useEffect, useId, useState } from "react";
import { useAppSettings } from "~/appSettings";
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
import { CopyTextButton } from "~/components/ui/copyTextButton";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { useTranslation } from "~/i18n";
import { normalizeHostedWorkspaceUrl } from "~/lib/hostedWorkspaceUrl";
import { ensureNativeApi } from "~/nativeApi";

/**
 * The hub host agentes.chat signs for: the hostname of the saved `/mcp/hosts/<id>` endpoint,
 * lowercase and without a port. agentes.chat signs only https endpoints on the default port.
 */
export function callerIdentityAudience(endpoint: string | null): {
  audience: string | null;
  signable: boolean;
} {
  if (!endpoint) return { audience: null, signable: false };
  try {
    const url = new URL(endpoint);
    return {
      audience: url.hostname.toLowerCase(),
      signable: url.protocol === "https:" && url.port === "",
    };
  } catch {
    return { audience: null, signable: false };
  }
}

function workspaceOrigin(url: string | null): string {
  try {
    return url ? new URL(url).origin : "";
  } catch {
    return "";
  }
}

function workspaceOrg(url: string | null): string {
  try {
    return url ? (/^\/org\/([\w-]+)(?:\/|$)/.exec(new URL(url).pathname)?.[1] ?? "") : "";
  } catch {
    return "";
  }
}

type ShownSecret = { audience: string; secret: string };
type Outcome = "saved" | "rotated" | "disabled" | null;

/**
 * Turns the required caller identity on, rotates its secret or turns it off. A generated
 * secret lives only in this component's state: it is shown once, never written to a store,
 * a query cache or a log, and is gone after "Hide" or when the panel unmounts.
 */
export function HostedBotsCallerIdentity() {
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const connection = window.desktopBridge?.hostedWorkspace?.synaraConnection;
  const url = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const id = useId();
  const [state, setState] = useState<DesktopHostedSynaraConnectionState | null>(null);
  const [issuer, setIssuer] = useState(() => workspaceOrigin(url) || "https://bots.traphub.xyz");
  const [org, setOrg] = useState(() => workspaceOrg(url));
  const [required, setRequired] = useState(true);
  const [existingSecret, setExistingSecret] = useState("");
  const [shownSecret, setShownSecret] = useState<ShownSecret | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);

  useEffect(() => {
    if (!connection) return;
    let active = true;
    void connection.getState().then(
      (value) => {
        if (active) setState(value);
      },
      () => {
        if (active) setState(null);
      },
    );
    return () => {
      active = false;
    };
  }, [connection]);

  if (!connection || !url) return null;
  const integrationId = state?.status === "connected" ? state.integrationId : null;
  const { audience, signable } = callerIdentityAudience(
    state?.status === "connected" ? state.endpoint : null,
  );
  const blockedByEndpoint = required && !signable;
  const canSave =
    !busy && !!integrationId && !!audience && !!issuer.trim() && !!org.trim() && !blockedByEndpoint;

  const run = async (
    action: () => Promise<{ readonly generatedSecret?: string | undefined }>,
    done: Outcome,
  ) => {
    setBusy(true);
    setError(null);
    setOutcome(null);
    setShownSecret(null);
    try {
      const result = await action();
      setExistingSecret("");
      if (result.generatedSecret && audience) {
        setShownSecret({ audience, secret: result.generatedSecret });
      }
      setOutcome(done);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("bots:callerIdentityFailed"));
    } finally {
      setBusy(false);
    }
  };
  const secretInput = existingSecret ? { secret: existingSecret } : {};
  const save = () =>
    integrationId && audience
      ? run(
          () =>
            ensureNativeApi().server.setExternalMcpCallerIdentity({
              integrationId,
              required,
              issuer: issuer.trim(),
              audience,
              org: org.trim(),
              ...secretInput,
            }),
          "saved",
        )
      : undefined;
  const rotate = () =>
    integrationId
      ? run(
          () =>
            ensureNativeApi().server.rotateExternalMcpCallerSecret({
              integrationId,
              ...secretInput,
            }),
          "rotated",
        )
      : undefined;
  const disable = () =>
    integrationId
      ? run(async () => {
          await ensureNativeApi().server.disableExternalMcpCallerIdentity({ integrationId });
          return {};
        }, "disabled")
      : undefined;

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="rounded-2xl border border-border/70 bg-background/45 p-4 sm:p-5"
      data-slot="hosted-bots-caller-identity"
    >
      <div className="space-y-1">
        <h2 id={`${id}-title`} className="text-ui-lg font-semibold">
          {t("bots:callerIdentityTitle")}
        </h2>
        <p className="text-ui-sm text-muted-foreground">{t("bots:callerIdentityDescription")}</p>
      </div>
      {!integrationId ? (
        <p className="mt-3 text-ui-sm text-muted-foreground">
          {t("bots:callerIdentityNeedsConnection")}
        </p>
      ) : (
        <div className="mt-4 space-y-3">
          <label className="block space-y-1">
            <span className="text-ui-sm font-medium">{t("bots:callerIdentityIssuer")}</span>
            <Input
              value={issuer}
              maxLength={240}
              onChange={(event) => setIssuer(event.target.value)}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-ui-sm font-medium">{t("bots:callerIdentityOrg")}</span>
            <Input value={org} maxLength={240} onChange={(event) => setOrg(event.target.value)} />
          </label>
          <div className="space-y-1">
            <p className="text-ui-sm font-medium">{t("bots:callerIdentityAudience")}</p>
            <p className="font-mono text-ui-sm" data-slot="caller-identity-audience">
              {audience ?? "—"}
            </p>
          </div>
          <label className="flex items-center gap-2">
            <Switch checked={required} onCheckedChange={(checked) => setRequired(checked)} />
            <span className="text-ui-sm">{t("bots:callerIdentityRequired")}</span>
          </label>
          {blockedByEndpoint ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {t("bots:callerIdentityEndpointNotHttps")}
            </p>
          ) : null}
          <label className="block space-y-1">
            <span className="text-ui-sm font-medium">{t("bots:callerIdentityExistingSecret")}</span>
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={512}
              value={existingSecret}
              onChange={(event) => setExistingSecret(event.target.value)}
            />
            <span className="block text-ui-xs text-muted-foreground">
              {t("bots:callerIdentityExistingSecretHint")}
            </span>
          </label>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!canSave} onClick={() => void save()}>
              {t("bots:callerIdentitySave")}
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void rotate()}>
              {t("bots:callerIdentityRotate")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmDisable(true)}
            >
              {t("bots:callerIdentityDisable")}
            </Button>
          </div>
          {outcome ? (
            <p role="status" className="text-ui-sm">
              {t(
                outcome === "saved"
                  ? "bots:callerIdentitySaved"
                  : outcome === "rotated"
                    ? "bots:callerIdentityRotated"
                    : "bots:callerIdentityDisabled",
              )}
            </p>
          ) : null}
          {shownSecret ? (
            <div
              className="space-y-2 rounded-xl border border-border/70 p-3"
              data-slot="caller-identity-secret"
            >
              <p className="text-ui-sm font-medium">{t("bots:callerIdentitySecretOnce")}</p>
              <code className="block break-all font-mono text-ui-sm">
                {`MCP_CALLER_IDENTITY=${shownSecret.audience}=${shownSecret.secret}`}
              </code>
              <div className="flex flex-wrap gap-2">
                <CopyTextButton
                  text={`${shownSecret.audience}=${shownSecret.secret}`}
                  label="MCP_CALLER_IDENTITY"
                />
                <Button size="xs" variant="ghost" onClick={() => setShownSecret(null)}>
                  {t("bots:callerIdentityHideSecret")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      <AlertDialog open={confirmDisable} onOpenChange={setConfirmDisable}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("bots:callerIdentityDisableTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("bots:callerIdentityDisableDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" size="sm" />}>
              {t("common:form_cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setConfirmDisable(false);
                void disable();
              }}
            >
              {t("bots:callerIdentityDisable")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </section>
  );
}
