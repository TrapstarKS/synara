// FILE: devicesBots.ts
// Purpose: Pure helpers for the Devices page's Bots section: which computer a bot works on,
//          and which workspace computers have an active `Synara · <hostname>` connector.
// Layer: Web lib
// Exports: botWorkMachineId, synaraConnectedMachineIds

import type {
  DesktopHostedWorkspaceBot,
  DesktopHostedWorkspaceMachine,
  DesktopHostedWorkspaceSynaraConnector,
} from "@synara/contracts";

const SYNARA_CONNECTOR_PREFIX = "Synara · ";

/** Where the bot's tools run: its work computer, else the computer that keeps its AI sign-in. */
export function botWorkMachineId(bot: DesktopHostedWorkspaceBot): string | null {
  return bot.workMachineId ?? bot.machineId;
}

/** "MacBook.local" and "macbook" name the same computer. */
function hostKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\.local$/, "");
}

/**
 * Machines whose hostname or name matches an active Synara connector's label. The label
 * carries the hostname Synara saw when it connected, so a renamed computer may not match.
 */
export function synaraConnectedMachineIds(
  machines: readonly DesktopHostedWorkspaceMachine[],
  connectors: readonly DesktopHostedWorkspaceSynaraConnector[],
): ReadonlySet<string> {
  const hosts = new Set(
    connectors
      .filter(
        (connector) =>
          connector.status === "active" && connector.label.startsWith(SYNARA_CONNECTOR_PREFIX),
      )
      .map((connector) => hostKey(connector.label.slice(SYNARA_CONNECTOR_PREFIX.length)))
      .filter(Boolean),
  );
  return new Set(
    machines
      .filter(
        (machine) =>
          (machine.hostname !== null && hosts.has(hostKey(machine.hostname))) ||
          hosts.has(hostKey(machine.name)),
      )
      .map((machine) => machine.id),
  );
}
