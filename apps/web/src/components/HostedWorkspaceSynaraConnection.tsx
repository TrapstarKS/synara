import type { DesktopHostedSynaraConnectionState } from "@synara/contracts";
import { useEffect, useId, useState } from "react";
import { useAppSettings } from "~/appSettings";
import { normalizeHostedWorkspaceUrl } from "~/lib/hostedWorkspaceUrl";
import { useTranslation } from "~/i18n";
import { Button } from "./ui/button";

export function HostedWorkspaceSynaraConnection() {
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const connection = window.desktopBridge?.hostedWorkspace?.synaraConnection;
  const url = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const id = useId();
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
      (error: unknown) => {
        if (active) setError(error instanceof Error ? error.message : t("bots:hostedSynaraFailed"));
      },
    );
    return () => {
      active = false;
    };
  }, [connection, t]);
  if (!connection || !url) return null;
  const connected = state?.status === "connected" && state.origin === new URL(url).origin;
  const run = async (disconnect: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setState(await (disconnect ? connection.disconnect() : connection.connect({ url })));
    } catch (error) {
      setError(error instanceof Error ? error.message : t("bots:hostedSynaraFailed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="rounded-2xl border border-border/70 bg-background/45 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 id={`${id}-title`} className="text-ui-lg font-semibold">
            {t("bots:hostedSynaraTitle")}
          </h2>
          <p className="text-ui-sm text-muted-foreground">{t("bots:hostedSynaraDescription")}</p>
          <p role="status" className="text-ui-sm">
            {t(connected ? "bots:hostedSynaraConnected" : "bots:hostedSynaraDisconnected")}
          </p>
        </div>
        <Button
          size="sm"
          variant={connected ? "outline" : "default"}
          disabled={busy || (!state && !error)}
          onClick={() => void run(connected)}
        >
          {t(connected ? "bots:hostedSynaraDisconnect" : "bots:hostedSynaraConnect")}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
