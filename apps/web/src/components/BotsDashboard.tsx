import { HostedWorkspaceSettingsContent } from "~/components/HostedWorkspaceSettings";

/** Settings pane of the native Bots screen: workspace address, connection and this computer. */
export function BotsDashboard() {
  return (
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <HostedWorkspaceSettingsContent />
    </div>
  );
}
