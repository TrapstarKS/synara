// FILE: DevicesComputerHeader.tsx
// Purpose: Header of one computer's block on the Devices page (#44, DEV-61): name, OS, route
//          (tailnet or hub), connection state, "seen X ago", thread counters and the
//          computer's actions (copy id, rename, remove). Also the peer status line the Computers
//          list shares with it.
// Layer: Route UI component
// Exports: DevicesComputerHeader, PeerStatusText, PeerBridgeHint, peerStatusParts

import type { PeerRoute } from "@synara/contracts";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useTranslation } from "~/i18n";
import { DEVICES_THREAD_STATE_ORDER, type DevicesThreadCounts } from "~/lib/devices/devicesThreads";
import { EllipsisIcon } from "~/lib/icons";
import type { PeerConnectionState } from "~/lib/peers/peerConnectionState";
import { peerConnectionStateLabel } from "~/lib/peers/peerConnectionStateLabel";
import { usePeerConnectionState } from "~/lib/peers/PeerEnvironmentSubscriptions";
import type { PeerEnvironment } from "~/lib/peers/environmentRegistry";
import { formatRelativeTimeAgo } from "~/lib/relativeTime";
import { ComposerPickerMenuPopup } from "../chat/ComposerPickerMenuPopup";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

/** What the status line needs from a peer, from `peers.list` or the registry. */
export interface PeerStatusInput {
  readonly os: string | null;
  readonly route: PeerRoute;
  /** The window's connection state (DEV-44), else the companion's online/offline. */
  readonly state: PeerConnectionState;
  /** Last contact with the peer (DEV-33). */
  readonly lastSeenAt: string | null;
  /** False until the peer reported its environment. */
  readonly connected: boolean;
}

/** State · route · OS · seen X ago (or "waiting for its first connection"). */
export function peerStatusParts(
  peer: PeerStatusInput,
  t: ReturnType<typeof useTranslation>["t"],
): string[] {
  const parts = [
    peerConnectionStateLabel(peer.state),
    t(peer.route === "hub" ? "settings:devicesRouteHub" : "settings:devicesRouteTailnet"),
  ];
  if (peer.os) parts.push(peer.os);
  if (!peer.connected) parts.push(t("settings:devicesNotConnectedYet"));
  else if (peer.state !== "online" && peer.lastSeenAt) {
    parts.push(t("settings:devicesLastSeen", { value: formatRelativeTimeAgo(peer.lastSeenAt) }));
  }
  return parts;
}

export function PeerStatusText({ peer }: { peer: PeerStatusInput }) {
  const { t } = useTranslation();
  return <span data-peer-state={peer.state}>{peerStatusParts(peer, t).join(" · ")}</span>;
}

/**
 * Shown when the companion cannot relay a computer's chats (`bridgeReady === false`): it has
 * to be paired again. The action asks the computer to renew its pairing, and leads to the
 * pairing-code field only when that is not possible.
 */
export function PeerBridgeHint({
  onPairAgain,
  pending = false,
}: {
  onPairAgain?: (() => void) | undefined;
  /** While the renewal request is on its way. */
  pending?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1" data-slot="peer-bridge-hint">
      <span>{t("settings:devicesBridgeNotReady")}</span>
      {onPairAgain ? (
        <Button size="xs" variant="outline" disabled={pending} onClick={onPairAgain}>
          {t("settings:devicesBridgeNotReadyAction")}
        </Button>
      ) : null}
    </span>
  );
}

export function DevicesComputerHeader({
  title,
  peer,
  counts,
  removing = false,
  onRemove,
  renaming = false,
  onRename,
  onPairAgain,
}: {
  title: string;
  /** Null for this computer, or for a peer no longer in the registry. */
  peer: PeerEnvironment | null;
  counts: DevicesThreadCounts;
  removing?: boolean;
  /** The page's remove handler (it confirms first). */
  onRemove?: () => void;
  renaming?: boolean;
  /** The page's rename handler (it opens the rename dialog, DEV-67). */
  onRename?: () => void;
  /** Asks a computer that must be paired again to renew (else the pairing-code field). */
  onPairAgain?: () => void;
}) {
  const { t } = useTranslation();
  const trackedState = usePeerConnectionState(peer?.ref.environmentId);
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => toastManager.add({ type: "success", title: t("settings:devicesIdCopied") }),
  });

  const status = peer
    ? peerStatusParts(
        {
          os: peer.os,
          route: peer.route,
          state: trackedState ?? peer.state,
          lastSeenAt: peer.lastSeenAt,
          connected: true,
        },
        t,
      ).join(" · ")
    : t("settings:devicesStateOnline");

  return (
    <header className="flex items-start gap-2 px-2 pt-1" data-slot="devices-computer-header">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h3 className="flex items-center gap-2 text-ui font-medium">
          <span className="min-w-0 truncate">{title}</span>
          <span className="shrink-0 tabular-nums text-ui-sm font-normal text-muted-foreground">
            {counts.total}
          </span>
        </h3>
        <p
          className="truncate text-ui-sm text-muted-foreground"
          data-peer-state={peer ? (trackedState ?? peer.state) : "online"}
        >
          {status}
        </p>
        {peer?.bridgeReady === false ? (
          <div className="text-ui-sm text-muted-foreground">
            <PeerBridgeHint onPairAgain={onPairAgain} />
          </div>
        ) : null}
        <ul
          aria-label={t("settings:devicesComputerCounts", { name: title })}
          className="flex flex-wrap gap-x-3 text-ui-xs text-muted-foreground"
        >
          {DEVICES_THREAD_STATE_ORDER.filter((state) => counts[state] > 0).map((state) => (
            <li key={state} data-testid={`devices-computer-count-${state}`}>
              {t(`settings:devicesThreadState_${state}`)}{" "}
              <span className="tabular-nums text-foreground">{counts[state]}</span>
            </li>
          ))}
        </ul>
      </div>
      {peer ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t("settings:devicesComputerActions", { name: title })}
              />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <ComposerPickerMenuPopup align="end" side="bottom" className="min-w-44">
            <MenuItem onClick={() => copyToClipboard(peer.peerId, undefined)}>
              {t("settings:devicesCopyId")}
            </MenuItem>
            {onRename ? (
              <MenuItem disabled={renaming} onClick={onRename}>
                {t("settings:devicesRenameAction")}
              </MenuItem>
            ) : null}
            {onRemove ? (
              <>
                <MenuSeparator />
                <MenuItem variant="destructive" disabled={removing} onClick={onRemove}>
                  {t("settings:devicesRemoveAction")}
                </MenuItem>
              </>
            ) : null}
          </ComposerPickerMenuPopup>
        </Menu>
      ) : null}
    </header>
  );
}
