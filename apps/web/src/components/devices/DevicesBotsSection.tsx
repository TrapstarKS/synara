// FILE: DevicesBotsSection.tsx
// Purpose: The Devices page's Bots section: the agentes.chat workspace's bots, the computer
//          each one works on (its work computer, else its AI computer), which of those computers
//          has an active Synara connector, and a picker that moves a bot's work to another
//          computer (`workOnly`; its AI sign-in stays where it is). Desktop only: the browser
//          build and a signed-out workspace get a short read-only state.
// Layer: Route UI component
// Exports: DevicesBotsSection, HOSTED_WORKSPACE_BOTS_QUERY_KEY

import type {
  DesktopHostedWorkspaceBot,
  DesktopHostedWorkspaceBotMoveResult,
  DesktopHostedWorkspaceBotsUnavailableReason,
  DesktopHostedWorkspaceMachine,
} from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useTranslation } from "~/i18n";
import { botWorkMachineId, synaraConnectedMachineIds } from "~/lib/devices/devicesBots";
import { ChevronDownIcon } from "~/lib/icons";
import { ComposerPickerMenuPopup } from "../chat/ComposerPickerMenuPopup";
import { Button } from "../ui/button";
import { Menu, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import {
  SettingsEmptyState,
  SettingsListRow,
  SettingsSection,
} from "../settings/SettingsPanelPrimitives";

export const HOSTED_WORKSPACE_BOTS_QUERY_KEY = ["hostedWorkspace", "bots"] as const;

const UNAVAILABLE_KEYS: Record<DesktopHostedWorkspaceBotsUnavailableReason, string> = {
  "no-workspace": "settings:devicesBotsNoWorkspace",
  "signed-out": "settings:devicesBotsSignedOut",
  forbidden: "settings:devicesBotsForbidden",
  "no-organization": "settings:devicesBotsNoOrganization",
  failed: "settings:devicesBotsLoadFailed",
};

const MOVE_FAILURE_KEYS: Record<
  Exclude<DesktopHostedWorkspaceBotMoveResult["status"], "moved">,
  string
> = {
  "signed-out": "settings:devicesBotsSignedOut",
  forbidden: "settings:devicesBotsMoveForbidden",
  failed: "settings:devicesBotsMoveFailed",
};

export function DevicesBotsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const bots = window.desktopBridge?.hostedWorkspace?.bots;
  const botsQuery = useQuery({
    queryKey: HOSTED_WORKSPACE_BOTS_QUERY_KEY,
    queryFn: () => bots!.list(),
    enabled: bots !== undefined,
  });
  const move = useMutation({
    mutationFn: (input: { agentId: string; machineId: string }) => bots!.move(input),
    onSettled: () => queryClient.invalidateQueries({ queryKey: HOSTED_WORKSPACE_BOTS_QUERY_KEY }),
  });

  if (!bots) {
    return (
      <SettingsSection title="settings:devicesBotsSection">
        <SettingsEmptyState layout="status">
          {t("settings:devicesBotsDesktopOnly")}
        </SettingsEmptyState>
      </SettingsSection>
    );
  }

  const state = botsQuery.data;
  const moveFailure =
    move.error !== null
      ? "settings:devicesBotsMoveFailed"
      : move.data && move.data.status !== "moved"
        ? MOVE_FAILURE_KEYS[move.data.status]
        : null;

  return (
    <>
      <SettingsSection title="settings:devicesBotsSection">
        {botsQuery.isError ? (
          <SettingsEmptyState layout="status" tone="destructive">
            {t("settings:devicesBotsLoadFailed")}
          </SettingsEmptyState>
        ) : !state ? (
          <SettingsEmptyState layout="status">
            {t("settings:devicesBotsLoading")}
          </SettingsEmptyState>
        ) : state.status === "unavailable" ? (
          <SettingsEmptyState layout="status">
            {t(UNAVAILABLE_KEYS[state.reason])}
          </SettingsEmptyState>
        ) : state.agents.length === 0 ? (
          <SettingsEmptyState layout="status">{t("settings:devicesBotsEmpty")}</SettingsEmptyState>
        ) : (
          (() => {
            const connected = synaraConnectedMachineIds(state.machines, state.synaraConnectors);
            return state.agents.map((bot) => (
              <DevicesBotRow
                key={bot.id}
                bot={bot}
                machines={state.machines}
                connected={connected}
                moving={move.isPending && move.variables?.agentId === bot.id}
                onMove={(machineId) => move.mutate({ agentId: bot.id, machineId })}
              />
            ));
          })()
        )}
      </SettingsSection>
      {moveFailure ? (
        <SettingsEmptyState layout="status" tone="destructive">
          <span role="alert">{t(moveFailure)}</span>
        </SettingsEmptyState>
      ) : null}
    </>
  );
}

function DevicesBotRow({
  bot,
  machines,
  connected,
  moving,
  onMove,
}: {
  bot: DesktopHostedWorkspaceBot;
  machines: readonly DesktopHostedWorkspaceMachine[];
  connected: ReadonlySet<string>;
  moving: boolean;
  onMove: (machineId: string) => void;
}) {
  const { t } = useTranslation();
  const currentId = botWorkMachineId(bot);
  const current = machines.find((machine) => machine.id === currentId);
  const computer = current?.name ?? (currentId ? t("settings:devicesBotsUnknownComputer") : null);
  const machineLabel = (machine: DesktopHostedWorkspaceMachine) =>
    [
      machine.name,
      machine.online === false ? t("settings:devicesBotsOffline") : null,
      connected.has(machine.id) ? t("settings:devicesBotsSynaraConnected") : null,
    ]
      .filter(Boolean)
      .join(" · ");
  const description = [
    bot.handle ? `@${bot.handle}` : null,
    computer ? t("settings:devicesBotsWorksOn", { computer }) : t("settings:devicesBotsNoComputer"),
    current && connected.has(current.id) ? t("settings:devicesBotsSynaraConnected") : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <SettingsListRow
      title={bot.name}
      description={description}
      actions={
        machines.length > 0 ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={moving}
                  aria-label={t("settings:devicesBotsMoveLabel", { name: bot.name })}
                />
              }
            >
              <span className="max-w-40 truncate">
                {current?.name ?? t("settings:devicesBotsChooseComputer")}
              </span>
              <ChevronDownIcon />
            </MenuTrigger>
            <ComposerPickerMenuPopup align="end" side="bottom" className="min-w-48">
              <MenuRadioGroup
                value={currentId ?? ""}
                onValueChange={(value) => {
                  if (typeof value === "string" && value && value !== currentId) onMove(value);
                }}
              >
                {machines.map((machine) => (
                  <MenuRadioItem key={machine.id} value={machine.id}>
                    <span className="min-w-0 truncate">{machineLabel(machine)}</span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </ComposerPickerMenuPopup>
          </Menu>
        ) : undefined
      }
    />
  );
}
