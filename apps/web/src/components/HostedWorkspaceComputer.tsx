import type { DesktopHostedRunnerState } from "@synara/contracts";
import { useEffect, useId, useState } from "react";
import { useAppSettings } from "~/appSettings";
import { useTranslation } from "~/i18n";
import { normalizeHostedWorkspaceUrl } from "~/lib/hostedWorkspaceUrl";
import { ensureNativeApi } from "~/nativeApi";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export function HostedWorkspaceComputer() {
  const { t } = useTranslation();
  const { settings } = useAppSettings();
  const runner = window.desktopBridge?.hostedWorkspace?.runner;
  const url = normalizeHostedWorkspaceUrl(settings.hostedWorkspaceUrl);
  const id = useId();
  const [state, setState] = useState<DesktopHostedRunnerState | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [tools, setTools] = useState({ commands: false, codex: false, claude: false });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!runner) return;
    let active = true;
    const dispose = runner.onState((value) => {
      if (active) setState(value);
    });
    void runner
      .getState()
      .then((value) => {
        if (active) setState(value);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      dispose();
    };
  }, [runner]);
  if (!runner || !url) return null;
  const run = async (action: () => Promise<DesktopHostedRunnerState>) => {
    setBusy(true);
    setFailed(false);
    try {
      setState(await action());
      setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const statusKey = {
    missing: "hostedComputerDisconnected",
    stopped: "hostedComputerStopped",
    starting: "hostedComputerStarting",
    pairing: "hostedComputerPairing",
    connected: "hostedComputerConnected",
    paused: "hostedComputerPaused",
    error: "hostedComputerError",
  } as const;
  const paired = state?.paired === true;
  const currentWorkspace = state?.origin === new URL(url).origin;
  return (
    <section className="rounded-2xl border border-border/70 bg-background/45 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-ui-lg font-semibold">{t("bots:hostedComputerTitle")}</h2>
          <p className="text-ui-sm text-muted-foreground">{t("bots:hostedComputerDescription")}</p>
          <p role="status" className="text-ui-sm">
            {t(`bots:${statusKey[state?.status ?? "missing"]}`)}
            {state?.machineName ? ` · ${state.machineName}` : ""}
          </p>
          {state?.origin ? (
            <p className="break-all text-ui-xs text-muted-foreground">{state.origin}</p>
          ) : null}
          {state?.workspace ? (
            <p className="break-all text-ui-xs text-muted-foreground">{state.workspace}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {state?.status === "connected" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => runner.pause())}
            >
              {t("bots:hostedComputerPause")}
            </Button>
          ) : null}
          {paired && (state?.status === "paused" || state?.status === "stopped") ? (
            <Button size="sm" disabled={busy} onClick={() => void run(() => runner.resume())}>
              {t("bots:hostedComputerResume")}
            </Button>
          ) : null}
          {state?.status === "connected" ||
          state?.status === "paused" ||
          state?.status === "starting" ||
          state?.status === "pairing" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => runner.stop())}
            >
              {t("bots:hostedComputerStop")}
            </Button>
          ) : null}
          {!currentWorkspace ||
          (!paired && state?.status !== "pairing" && state?.status !== "starting") ||
          state?.status === "error" ? (
            <Button size="sm" disabled={busy} onClick={() => setOpen(true)}>
              {t("bots:hostedWorkspaceConnectComputer")}
            </Button>
          ) : null}
          {paired ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => runner.disconnect())}
            >
              {t("bots:hostedComputerDisconnect")}
            </Button>
          ) : null}
        </div>
      </div>
      {state?.pairing ? (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-border p-3">
          <p className="text-ui-sm">
            {t("bots:hostedComputerPairCode")}{" "}
            <strong className="select-all font-mono">{state.pairing.code}</strong>
          </p>
          <Button
            size="sm"
            onClick={() =>
              void ensureNativeApi()
                .shell.openExternal(state.pairing!.url)
                .catch(() => setFailed(true))
            }
          >
            {t("bots:hostedComputerAuthorize")}
          </Button>
        </div>
      ) : null}
      {failed || state?.status === "error" ? (
        <p role="alert" className="mt-3 text-ui-sm text-destructive">
          {t("bots:hostedComputerFailed")}
        </p>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{t("bots:hostedWorkspaceConnectComputer")}</DialogTitle>
            <DialogDescription>{t("bots:hostedComputerPermissions")}</DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <label className="block space-y-2 text-ui-sm" htmlFor={id}>
              <span>{t("bots:hostedComputerName")}</span>
              <Input
                id={id}
                maxLength={100}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {(["commands", "codex", "claude"] as const).map((tool) => (
              <label key={tool} className="flex items-center justify-between gap-3 text-ui-sm">
                <span>
                  {tool === "commands"
                    ? t("bots:hostedComputerCommands")
                    : tool === "codex"
                      ? "Codex"
                      : "Claude Code"}
                </span>
                <Switch
                  checked={tools[tool]}
                  disabled={tool !== "commands" && !tools.commands}
                  onCheckedChange={(checked) =>
                    setTools((current) =>
                      tool === "commands" && !checked
                        ? { commands: false, codex: false, claude: false }
                        : { ...current, [tool]: checked },
                    )
                  }
                />
              </label>
            ))}
            <p className="text-ui-xs text-muted-foreground">{t("bots:hostedComputerLimits")}</p>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {t("bots:hostedWorkspaceCancel")}
            </Button>
            <Button
              disabled={busy}
              onClick={() =>
                void run(() =>
                  runner.connect({ url, ...(name.trim() ? { name: name.trim() } : {}), tools }),
                )
              }
            >
              {t("bots:hostedComputerConnect")}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </section>
  );
}
