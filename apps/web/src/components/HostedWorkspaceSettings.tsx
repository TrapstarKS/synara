import { useTranslation } from "~/i18n";
import { HostedWorkspaceCard } from "./HostedWorkspaceCard";
import { HostedWorkspaceComputer } from "./HostedWorkspaceComputer";
import { HostedWorkspaceSynaraConnection } from "./HostedWorkspaceSynaraConnection";
import { HostedBotsCallerIdentity } from "./bots/HostedBotsCallerIdentity";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export function HostedWorkspaceSettingsContent() {
  return (
    <div className="space-y-4">
      <HostedWorkspaceCard />
      <HostedWorkspaceSynaraConnection />
      <HostedBotsCallerIdentity />
      <HostedWorkspaceComputer />
    </div>
  );
}

export function HostedWorkspaceSettingsDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("bots:hostedSettingsTitle")}</DialogTitle>
          <DialogDescription>{t("bots:hostedSettingsDescription")}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <HostedWorkspaceSettingsContent />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
