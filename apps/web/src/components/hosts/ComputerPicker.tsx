import { addWsTransportStateListener, type WsTransportState } from "../../wsTransportEvents";
import { useEffect, useState, useSyncExternalStore } from "react";
import { appHistory } from "../../appNavigation";
import { useHandleNewChat } from "../../hooks/useHandleNewChat";
import { readExecutionContext } from "../../lib/hosts/executionContext";
import { readWorkspaceFrame, workspaceRoute } from "../../lib/hosts/workspaceFrame";
import {
  readWorkspaceSessions,
  subscribeWorkspaceSessions,
} from "../../lib/hosts/workspaceSessions";
import { CheckIcon, ServerIcon } from "../../lib/icons";
import { cn } from "../../lib/utils";
import { PickerTriggerButton } from "../chat/PickerTriggerButton";
import { ComposerPickerMenuPopup } from "../chat/ComposerPickerMenuPopup";
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";

export interface ComputerChoice {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly available: boolean;
}

/** Frames read the controller's directory, while commands retain their owning runtime. */
export function useWorkspaceComputers() {
  const frame = readWorkspaceFrame();
  const context = readExecutionContext();
  const sessions = useSyncExternalStore(
    frame?.controller.subscribe ?? subscribeWorkspaceSessions,
    frame?.controller.sessions ?? readWorkspaceSessions,
    frame?.controller.sessions ?? readWorkspaceSessions,
  );
  const local = frame?.controller.environment ?? context?.controller;
  const localId = local?.environmentId ?? "local";
  const computers: ComputerChoice[] = [
    { id: localId, label: "This computer", detail: local?.label ?? "Local", available: true },
    ...sessions.map((session) => ({
      id: session.host.executionScope.environmentId,
      label: session.host.hostName,
      detail: session.error
        ? "Unavailable"
        : session.summary?.state === "open"
          ? "Connected"
          : "Reconnecting…",
      available: !session.error && Boolean(session.navigation) && session.summary?.state === "open",
    })),
  ];
  const navigate = (path: string) => {
    if (frame) frame.controller.navigate(path);
    else appHistory.push(path);
  };
  return {
    computers,
    sessions,
    localId,
    currentId: context?.execution.environmentId ?? localId,
    navigate,
  };
}

export function ComputerPicker({
  computers,
  value,
  disabled,
  onChange,
  onManage,
  purpose = "Computer",
  unavailableLabel = "Computer unavailable",
  className,
}: {
  computers: readonly ComputerChoice[];
  value: string;
  disabled?: boolean;
  onChange: (id: string) => void;
  onManage?: (() => void) | undefined;
  purpose?: string;
  unavailableLabel?: string;
  className?: string;
}) {
  const selected = computers.find((computer) => computer.id === value);
  if (!onManage && computers.length === 1)
    return (
      <span
        className="text-ui text-foreground"
        aria-label={`${purpose}: ${selected?.label ?? unavailableLabel}`}
        title={selected?.detail}
      >
        {selected?.label ?? unavailableLabel}
      </span>
    );
  return (
    <Menu>
      <MenuTrigger
        render={
          <PickerTriggerButton
            icon={null}
            label={selected?.label ?? unavailableLabel}
            aria-label={`${purpose}: ${selected?.label ?? unavailableLabel}`}
            title={selected?.detail}
            variant="ghost"
            disabled={disabled}
            className={className}
          />
        }
      />
      <ComposerPickerMenuPopup align="start" side="bottom" className="w-72">
        <p className="px-2 py-1.5 text-ui-xs text-muted-foreground">{purpose}</p>
        {computers.map((computer) => (
          <MenuItem
            key={computer.id}
            disabled={!computer.available}
            aria-current={computer.id === value ? true : undefined}
            onClick={() => onChange(computer.id)}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate">{computer.label}</span>
              <span className="block truncate text-ui-xs text-muted-foreground">
                {computer.detail}
              </span>
            </span>
            {computer.id === value ? <CheckIcon className="size-3.5 shrink-0" /> : null}
          </MenuItem>
        ))}
        {onManage ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={onManage}>Connect a computer…</MenuItem>
          </>
        ) : null}
      </ComposerPickerMenuPopup>
    </Menu>
  );
}

/** Open the selected computer's overview without carrying another owner's IDs or filters. */
export function WorkspaceSurfaceComputerPicker({
  path,
}: {
  path: "/tasks" | "/kanban" | "/inbox" | "/pull-requests";
}) {
  const { computers, localId, currentId, navigate } = useWorkspaceComputers();
  const frame = readWorkspaceFrame();
  if (readExecutionContext()?.controller.capabilities.remoteConnections !== true) return null;
  const select = (environmentId: string) => {
    if (environmentId === currentId) return;
    if (environmentId === localId) {
      navigate(path);
      return;
    }
    const session = (frame?.controller.sessions ?? readWorkspaceSessions)().find(
      (item) => item.host.executionScope.environmentId === environmentId,
    );
    if (!session?.navigation || session.error || session.summary?.state !== "open") {
      toastManager.add({
        type: "error",
        title: "Computer unavailable",
        description: "Reconnect this computer in Connections and try again.",
      });
      return;
    }
    navigate(workspaceRoute(environmentId, path));
  };
  return (
    <div className="min-w-0 [-webkit-app-region:no-drag]">
      <ComputerPicker
        computers={computers}
        value={currentId}
        onChange={select}
        onManage={() => navigate("/settings?section=connections")}
      />
    </div>
  );
}

/** Selecting another computer opens its own draft; it never migrates the current one. */
export function NewChatComputerPicker() {
  const { computers, sessions, localId, currentId, navigate } = useWorkspaceComputers();
  const { handleNewChat } = useHandleNewChat();
  const [busy, setBusy] = useState(false);
  const frame = readWorkspaceFrame();
  if (readExecutionContext()?.controller.capabilities.remoteConnections !== true) return null;
  const select = async (environmentId: string) => {
    if (busy || environmentId === currentId) return;
    setBusy(true);
    try {
      if (environmentId === localId) {
        if (frame) navigate(await frame.controller.newChat());
        else {
          const result = await handleNewChat();
          if (!result.ok) throw new Error(result.error);
        }
      } else {
        const session = sessions.find(
          (item) => item.host.executionScope.environmentId === environmentId,
        );
        const navigation = session?.navigation;
        if (!navigation || session?.summary?.state !== "open")
          throw new Error("This computer is not connected.");
        const path = await navigation.newChat();
        const current = (frame?.controller.sessions ?? readWorkspaceSessions)();
        if (!current.some((item) => item.host === session.host && item.navigation === navigation))
          throw new Error("The connection changed. Choose the computer again.");
        navigate(workspaceRoute(environmentId, path));
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "Could not open chat",
        description: error instanceof Error ? error.message : "Try again.",
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <ComputerPicker
      computers={computers}
      value={currentId}
      disabled={busy}
      purpose="Run on"
      onChange={(id) => void select(id)}
      onManage={() => navigate("/settings?section=connections")}
    />
  );
}

/**
 * Discreet host chip beside the chat title: which computer runs this window and whether its
 * connection is live. Shown for a remote host, or locally once other computers can be linked,
 * so a single-computer setup keeps its header unchanged.
 */
export function ChatComputerLabel() {
  const context = readExecutionContext();
  const visible =
    Boolean(context?.remote) || context?.controller.capabilities.remoteConnections === true;
  const [state, setState] = useState<WsTransportState>("connecting");
  useEffect(
    () => (visible ? addWsTransportStateListener(setState, { replayCurrent: true }) : undefined),
    [visible],
  );
  if (!context || !visible) return null;
  const label = context.execution.label;
  const status =
    state === "open" ? "Connected" : state === "incompatible" ? "Update required" : "Reconnecting…";
  return (
    <span
      data-slot="chat-computer-label"
      className="inline-flex min-w-0 max-w-44 shrink items-center gap-1 text-ui-xs text-muted-foreground"
      title={`${label} · ${status}`}
      aria-label={`Computer: ${label}. ${status}`}
    >
      <ServerIcon className="size-3 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">
        {label}
        {state === "open" ? null : ` · ${status}`}
      </span>
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          state === "open"
            ? "bg-emerald-500"
            : state === "incompatible"
              ? "bg-destructive"
              : "bg-amber-500",
        )}
      />
    </span>
  );
}
