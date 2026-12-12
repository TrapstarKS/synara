// FILE: DevicesComputersManager.tsx
// Purpose: Managing the companion's paired computers, shared by the Devices page and Settings ›
//          Devices: pending pairing requests (DEV-69), this computer and each peer with its state,
//          "agents may work here" (#121, DEV-75), hub fallback (DEV-35), rename (DEV-67) and
//          remove, the computers allowed to update this one (UPD-31, D-110), the Bots section,
//          adding a peer by pairing code or link, and creating this computer's own pairing link
//          (`peers.createPairingLink`) to paste on the other computer. "Pair again" for a computer whose chats
//          cannot be relayed first asks the companion to renew the pairing (`peers.renew`); only
//          when that is not possible does it lead to the pairing-code field.
// Layer: Route and settings UI component
// Exports: DevicesComputersManager, DevicesComputersController, peersAddInputFromText,
//          PEERS_LIST_QUERY_KEY, PEER_REQUESTS_QUERY_KEY, PEERS_MAINTENANCE_QUERY_KEY

import {
  PEER_NAME_MAX_LENGTH,
  type PeerMaintenanceAccess,
  type PeerPairingRequest,
  type PeersCreatePairingLinkResult,
  type PeersAddInput,
  type PeersRenameInput,
  type PeerSummary,
} from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { RenameDialog } from "~/components/RenameDialog";
import { getFormatLocale, useTranslation } from "~/i18n";
import {
  applyPeersList,
  registerLocalEnvironmentFromExecutionContext,
  useEnvironmentRegistry,
} from "~/lib/peers/environmentRegistry";
import { usePeerConnectionState } from "~/lib/peers/PeerEnvironmentSubscriptions";
import { formatRelativeTimeAgo } from "~/lib/relativeTime";
import { ensureNativeApi } from "~/nativeApi";
import { Button } from "../ui/button";
import { CopyTextButton } from "../ui/copyTextButton";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { DevicesBotsSection } from "./DevicesBotsSection";
import { PeerBridgeHint, PeerStatusText } from "./DevicesComputerHeader";
import {
  SettingsEmptyState,
  SettingsListRow,
  SettingsSection,
} from "../settings/SettingsPanelPrimitives";

export const PEERS_LIST_QUERY_KEY = ["peers", "list"] as const;
export const PEER_REQUESTS_QUERY_KEY = ["peers", "requests"] as const;
export const PEERS_MAINTENANCE_QUERY_KEY = ["peers", "maintenance"] as const;

// ponytail: polls `peers.list`; a peer event stream would drop the interval.
const PEERS_LIST_REFETCH_MS = 10_000;

/** A pasted link is sent as `link`; anything else is a one-time pairing code. */
export function peersAddInputFromText(text: string): PeersAddInput | null {
  const value = text.trim();
  if (!value) return null;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? { link: value } : { code: value };
}

function peersApi() {
  const peers = ensureNativeApi().peers;
  if (!peers) throw new Error("Peers are unavailable.");
  return peers;
}

/** What a surface placed between the Bots and pairing sections can act on. */
export interface DevicesComputersController {
  removingPeerId: string | null;
  renamingPeerId: string | null;
  /** Confirms, then removes the paired computer with this id. */
  removePeer: (peerId: string) => void;
  /** Opens the rename dialog for the paired computer with this id. */
  renamePeer: (peerId: string) => void;
  /** Asks the computer to renew its pairing, else leads to the pairing-code field. */
  pairAgain: (peerId: string) => void;
}

export function DevicesComputersManager({
  children,
}: {
  /** Rendered after the Bots section, above pairing (the Devices page's threads). */
  children?: (controller: DevicesComputersController) => ReactNode;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const peersQuery = useQuery({
    queryKey: PEERS_LIST_QUERY_KEY,
    queryFn: () => peersApi().list(),
    refetchInterval: PEERS_LIST_REFETCH_MS,
  });

  useEffect(() => {
    registerLocalEnvironmentFromExecutionContext();
  }, []);
  useEffect(() => {
    if (peersQuery.data) applyPeersList(peersQuery.data);
  }, [peersQuery.data]);

  const requestsQuery = useQuery({
    queryKey: PEER_REQUESTS_QUERY_KEY,
    queryFn: () => peersApi().listRequests(),
    refetchInterval: PEERS_LIST_REFETCH_MS,
  });
  const decideRequest = useMutation({
    mutationFn: ({ request, accept }: { request: PeerPairingRequest; accept: boolean }) =>
      accept
        ? peersApi().acceptRequest({ requestId: request.id })
        : peersApi().declineRequest({ requestId: request.id }),
    onSuccess: (_result, { request, accept }) => {
      toastManager.add({
        type: "success",
        title: t(accept ? "settings:devicesRequestAccepted" : "settings:devicesRequestDeclined", {
          name: request.name,
        }),
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesRequestFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: PEER_REQUESTS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: PEERS_LIST_QUERY_KEY });
    },
  });
  const confirmDecline = async (request: PeerPairingRequest) => {
    const confirmed = await ensureNativeApi().dialogs.confirm(
      t("settings:devicesRequestDeclineConfirm", { name: request.name }),
    );
    if (confirmed) decideRequest.mutate({ request, accept: false });
  };
  const maintenanceQuery = useQuery({
    queryKey: PEERS_MAINTENANCE_QUERY_KEY,
    queryFn: () => peersApi().maintenanceList(),
    refetchInterval: PEERS_LIST_REFETCH_MS,
  });
  const setMaintenanceGrant = useMutation({
    mutationFn: ({ computer, granted }: { computer: PeerMaintenanceAccess; granted: boolean }) =>
      peersApi().setMaintenanceGrant({ sessionId: computer.sessionId, granted }),
    onSuccess: (_result, { computer, granted }) => {
      toastManager.add({
        type: "success",
        title: t(
          granted ? "settings:devicesMaintenanceGranted" : "settings:devicesMaintenanceRevoked",
          { name: computer.name },
        ),
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesMaintenanceFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PEERS_MAINTENANCE_QUERY_KEY }),
  });

  const [pairingText, setPairingText] = useState("");
  const pairingInputRef = useRef<HTMLInputElement>(null);
  const focusPairingInput = useCallback(() => {
    const input = pairingInputRef.current;
    if (!input) return;
    input.scrollIntoView({ block: "center" });
    input.focus({ preventScroll: true });
  }, []);
  // This computer's one-time link, held only while the page is open: it is a credential.
  const [ownPairingLink, setOwnPairingLink] = useState<PeersCreatePairingLinkResult | null>(null);
  const createPairingLink = useMutation({
    mutationFn: () => peersApi().createPairingLink(),
    onSuccess: (result) => setOwnPairingLink(result),
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesOwnLinkFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
  });
  useEffect(() => {
    if (!ownPairingLink) return;
    const timer = setTimeout(
      () => setOwnPairingLink(null),
      Math.max(0, Date.parse(ownPairingLink.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [ownPairingLink]);
  const addPeer = useMutation({
    mutationFn: (input: PeersAddInput) => peersApi().add(input),
    onSuccess: (peer) => {
      setPairingText("");
      toastManager.add({ type: "success", title: t("settings:devicesAdded", { name: peer.name }) });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesAddFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PEERS_LIST_QUERY_KEY }),
  });
  const removePeer = useMutation({
    mutationFn: (peer: PeerSummary) => peersApi().remove({ peerId: peer.id }),
    onSuccess: (_result, peer) => {
      toastManager.add({
        type: "success",
        title: t("settings:devicesRemoved", { name: peer.name }),
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesRemoveFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PEERS_LIST_QUERY_KEY }),
  });
  // A computer whose chats cannot be relayed: the companion asks it to renew the pairing,
  // and the owner accepts there. A computer it cannot reach needs a new code typed here.
  const renewPeer = useMutation({
    mutationFn: (peer: PeerSummary) => peersApi().renew({ peerId: peer.id }),
    onSuccess: (result, peer) => {
      if (result.result === "requested") {
        toastManager.add({
          type: "success",
          title: t("settings:devicesRenewRequested", { name: peer.name }),
        });
        return;
      }
      toastManager.add({
        type: "info",
        title: t("settings:devicesRenewNeedsCode", { name: peer.name }),
      });
      focusPairingInput();
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesRenewFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
      focusPairingInput();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PEERS_LIST_QUERY_KEY }),
  });

  const [renaming, setRenaming] = useState<PeerSummary | null>(null);
  const renamePeer = useMutation({
    mutationFn: (input: PeersRenameInput) => peersApi().rename(input),
    onSuccess: (peer) => {
      toastManager.add({
        type: "success",
        title: t("settings:devicesRenamed", { name: peer.name }),
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesRenameFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PEERS_LIST_QUERY_KEY }),
  });
  const setHubBridge = useMutation({
    mutationFn: (input: { peerId: string; enabled: boolean }) => peersApi().setHubBridge(input),
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesHubBridgeFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PEERS_LIST_QUERY_KEY }),
  });
  const setAgentsAllowed = useMutation({
    mutationFn: ({ peer, allowed }: { peer: PeerSummary; allowed: boolean }) =>
      peersApi().setAgentsAllowed({ peerId: peer.id, allowed }),
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: t("settings:devicesAgentsAllowedFailed"),
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: PEERS_LIST_QUERY_KEY }),
  });
  const localEnvironmentId = useEnvironmentRegistry((state) => state.local?.environmentId ?? null);

  const submitPairing = (event: FormEvent) => {
    event.preventDefault();
    const input = peersAddInputFromText(pairingText);
    if (input && !addPeer.isPending) addPeer.mutate(input);
  };
  const confirmRemove = async (peer: PeerSummary) => {
    const confirmed = await ensureNativeApi().dialogs.confirm(
      t("settings:devicesRemoveConfirm", { name: peer.name }),
    );
    if (confirmed) removePeer.mutate(peer);
  };
  const pairAgain = (peer: PeerSummary) => {
    if (!renewPeer.isPending) renewPeer.mutate(peer);
  };

  const peers = peersQuery.data?.peers ?? [];
  const peerById = (peerId: string) => peers.find((candidate) => candidate.id === peerId);
  const pairingRequests = requestsQuery.data?.requests ?? [];
  const maintenanceComputers = maintenanceQuery.data?.computers ?? [];
  const removingPeerId = removePeer.isPending ? (removePeer.variables?.id ?? null) : null;
  const renamingPeerId = renamePeer.isPending ? (renamePeer.variables?.peerId ?? null) : null;
  const renewingPeerId = renewPeer.isPending ? (renewPeer.variables?.id ?? null) : null;
  const hubBridgeAvailable = peersQuery.data?.hubBridgeAvailable === true;
  const controller: DevicesComputersController = {
    removingPeerId,
    renamingPeerId,
    removePeer: (peerId) => {
      const peer = peerById(peerId);
      if (peer) void confirmRemove(peer);
    },
    renamePeer: (peerId) => {
      const peer = peerById(peerId);
      if (peer) setRenaming(peer);
    },
    pairAgain: (peerId) => {
      const peer = peerById(peerId);
      if (peer) pairAgain(peer);
      else focusPairingInput();
    },
  };
  return (
    <>
      {pairingRequests.length > 0 ? (
        <SettingsSection title="settings:devicesRequestsSection">
          {pairingRequests.map((request) => {
            const deciding =
              decideRequest.isPending && decideRequest.variables?.request.id === request.id;
            return (
              <SettingsListRow
                key={request.id}
                title={request.name}
                description={<PairingRequestDescription request={request} />}
                actions={
                  request.accepted ? null : (
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={deciding}
                        onClick={() => void confirmDecline(request)}
                      >
                        {t("settings:devicesRequestDecline")}
                      </Button>
                      <Button
                        size="sm"
                        disabled={deciding}
                        onClick={() => decideRequest.mutate({ request, accept: true })}
                      >
                        {t("settings:devicesRequestAccept")}
                      </Button>
                    </div>
                  )
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
      <SettingsSection title="settings:devicesComputersSection">
        <SettingsListRow
          title={t("settings:devicesThisComputer")}
          description={t("settings:devicesStateOnline")}
          actions={
            localEnvironmentId ? (
              <CopyTextButton
                iconOnly
                text={localEnvironmentId}
                label={t("settings:devicesIdLabel")}
              />
            ) : undefined
          }
        />
        {peers.map((peer) => (
          <SettingsListRow
            key={peer.id}
            title={peer.name}
            description={
              <PeerDescription
                peer={peer}
                renewing={renewingPeerId === peer.id}
                onPairAgain={() => pairAgain(peer)}
              />
            }
            actions={
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-2 text-ui-sm text-muted-foreground">
                  {t("settings:devicesAgentsAllowed")}
                  <Switch
                    aria-label={t("settings:devicesAgentsAllowed")}
                    checked={
                      setAgentsAllowed.isPending && setAgentsAllowed.variables?.peer.id === peer.id
                        ? setAgentsAllowed.variables.allowed
                        : peer.agentsAllowed === true
                    }
                    disabled={
                      setAgentsAllowed.isPending && setAgentsAllowed.variables?.peer.id === peer.id
                    }
                    onCheckedChange={(allowed) => setAgentsAllowed.mutate({ peer, allowed })}
                  />
                </span>
                {peer.environmentId ? (
                  <CopyTextButton
                    iconOnly
                    text={peer.environmentId}
                    label={t("settings:devicesIdLabel")}
                  />
                ) : null}
                {hubBridgeAvailable ? (
                  <label
                    className="flex items-center gap-2 text-ui-sm text-muted-foreground"
                    title={t("settings:devicesHubBridgeDescription")}
                  >
                    <Switch
                      checked={
                        setHubBridge.isPending && setHubBridge.variables?.peerId === peer.id
                          ? setHubBridge.variables.enabled
                          : peer.hubBridge === true
                      }
                      disabled={setHubBridge.isPending}
                      aria-label={t("settings:devicesHubBridgeLabel", { name: peer.name })}
                      onCheckedChange={(checked) =>
                        setHubBridge.mutate({ peerId: peer.id, enabled: Boolean(checked) })
                      }
                    />
                    {t("settings:devicesHubBridgeAction")}
                  </label>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={renamingPeerId === peer.id}
                  onClick={() => setRenaming(peer)}
                >
                  {t("settings:devicesRenameAction")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={removingPeerId === peer.id}
                  onClick={() => void confirmRemove(peer)}
                >
                  {t("settings:devicesRemoveAction")}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsSection>
      {peersQuery.isError ? (
        <SettingsEmptyState layout="status" tone="destructive">
          {t("settings:devicesLoadFailed")}
        </SettingsEmptyState>
      ) : peersQuery.data?.unavailableReason === "companion-unavailable" ? (
        <SettingsEmptyState layout="status">
          {t("settings:devicesCompanionUnavailable")}
        </SettingsEmptyState>
      ) : peersQuery.isSuccess && peers.length === 0 ? (
        <SettingsEmptyState layout="status">{t("settings:devicesEmpty")}</SettingsEmptyState>
      ) : null}
      {maintenanceComputers.length > 0 ? (
        <SettingsSection title="settings:devicesMaintenanceSection">
          {maintenanceComputers.map((computer) => (
            <SettingsListRow
              key={computer.sessionId}
              title={computer.name}
              description={
                computer.grant
                  ? t("settings:devicesMaintenanceAllowedUntil", {
                      date: formatGrantExpiry(computer.grant.expiresAt),
                    })
                  : t("settings:devicesMaintenanceNotAllowed")
              }
              actions={
                <Switch
                  aria-label={t("settings:devicesMaintenanceToggle", {
                    name: computer.name,
                  })}
                  checked={computer.grant !== null}
                  disabled={
                    setMaintenanceGrant.isPending &&
                    setMaintenanceGrant.variables?.computer.sessionId === computer.sessionId
                  }
                  onCheckedChange={(checked) =>
                    setMaintenanceGrant.mutate({ computer, granted: Boolean(checked) })
                  }
                />
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      <DevicesBotsSection />
      {children?.(controller)}
      <SettingsSection title="settings:devicesAddSection">
        <SettingsListRow
          title={t("settings:devicesOwnLinkTitle")}
          description={
            ownPairingLink
              ? t("settings:devicesOwnLinkExpires", {
                  time: formatLinkExpiry(ownPairingLink.expiresAt),
                })
              : t("settings:devicesOwnLinkDescription")
          }
          actions={
            <div className="flex w-full items-center gap-2">
              {ownPairingLink ? (
                <>
                  <Input
                    aria-label={t("settings:devicesOwnLinkTitle")}
                    value={ownPairingLink.link}
                    readOnly
                    spellCheck={false}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <CopyTextButton
                    iconOnly
                    text={ownPairingLink.link}
                    label={t("settings:devicesOwnLinkCopy")}
                  />
                </>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={createPairingLink.isPending}
                onClick={() => createPairingLink.mutate()}
              >
                {t(
                  ownPairingLink
                    ? "settings:devicesOwnLinkRefresh"
                    : "settings:devicesOwnLinkCreate",
                )}
              </Button>
            </div>
          }
        />
        <SettingsListRow
          title={t("settings:devicesAddPlaceholder")}
          description={t("settings:devicesAddDescription")}
          actions={
            <form className="flex w-full items-center gap-2" onSubmit={submitPairing}>
              <Input
                ref={pairingInputRef}
                aria-label={t("settings:devicesAddPlaceholder")}
                placeholder={t("settings:devicesAddPlaceholder")}
                value={pairingText}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setPairingText(event.currentTarget.value)}
              />
              <Button
                type="submit"
                size="sm"
                disabled={!peersAddInputFromText(pairingText) || addPeer.isPending}
              >
                {t("settings:devicesAddAction")}
              </Button>
            </form>
          }
        />
      </SettingsSection>
      <RenameDialog
        open={renaming !== null}
        title={t("settings:devicesRenameTitle", { name: renaming?.name ?? "" })}
        description={t("settings:devicesRenameDescription")}
        initialValue={renaming?.name ?? ""}
        saveLabel={t("settings:devicesRenameAction")}
        isValueValid={(value) => value.length <= PEER_NAME_MAX_LENGTH}
        onOpenChange={(open) => {
          if (!open) setRenaming(null);
        }}
        onSave={async (name) => {
          if (!renaming) return;
          await renamePeer.mutateAsync({ peerId: renaming.id, name });
        }}
      />
    </>
  );
}

function PairingRequestDescription({ request }: { request: PeerPairingRequest }) {
  const { t } = useTranslation();
  return (
    <span>
      {[
        request.host,
        request.accepted
          ? t("settings:devicesRequestWaiting")
          : t("settings:devicesRequestAsked", {
              value: formatRelativeTimeAgo(request.requestedAt),
            }),
      ].join(" · ")}
    </span>
  );
}

function formatLinkExpiry(iso: string): string {
  return new Intl.DateTimeFormat(getFormatLocale(), { timeStyle: "short" }).format(new Date(iso));
}

function formatGrantExpiry(iso: string): string {
  return new Intl.DateTimeFormat(getFormatLocale(), { dateStyle: "medium" }).format(new Date(iso));
}

function PeerDescription({
  peer,
  renewing,
  onPairAgain,
}: {
  peer: PeerSummary;
  renewing: boolean;
  onPairAgain: () => void;
}) {
  const trackedState = usePeerConnectionState(peer.environmentId);
  const status = (
    <PeerStatusText
      peer={{
        os: peer.os,
        route: peer.route,
        state: trackedState ?? peer.state,
        lastSeenAt: peer.lastSeenAt,
        connected: peer.environmentId !== null,
      }}
    />
  );
  // Unknown (absent) stays silent: only a companion that says so asks for a new pairing.
  if (peer.bridgeReady !== false) return status;
  return (
    <span className="flex flex-col gap-1">
      {status}
      <PeerBridgeHint onPairAgain={onPairAgain} pending={renewing} />
    </span>
  );
}
