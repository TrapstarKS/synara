import type { DesktopUpdateState } from "@synara/contracts";
import { useTranslation } from "~/i18n";
import { UpdateDownloadIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { appRailButtonClassName } from "./AppRail";
import { ComposerPickerMenuPopup } from "./chat/ComposerPickerMenuPopup";
import {
  type DesktopUpdateWaitingForAgents,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDownloadPercent,
  isDesktopUpdateButtonDisabled,
} from "./desktopUpdate.logic";
import { SidebarIconButton } from "./SidebarIconButton";
import { Menu, MenuItem, MenuTrigger } from "./ui/menu";

/** Rail presentation; Sidebar retains updater subscription and action ownership. */
export function DesktopUpdateRailButton({
  state,
  installing,
  onClick,
  waitingForAgents = null,
  onRestartNow,
}: {
  state: DesktopUpdateState;
  installing: boolean;
  onClick: () => void;
  /** Set while a local install waits for running agents; the rail then offers "Restart now". */
  waitingForAgents?: DesktopUpdateWaitingForAgents | null;
  onRestartNow?: () => void;
}) {
  const { t } = useTranslation();
  const waiting = waitingForAgents !== null && !installing;
  const label = waiting
    ? waitingForAgents.count === null
      ? t("workspace:desktopUpdate_waitingForAgentsUnknown")
      : t("workspace:desktopUpdate_waitingForAgents", { count: waitingForAgents.count })
    : getDesktopUpdateButtonTooltip(state, { installing });
  const disabled = !waiting && (isDesktopUpdateButtonDisabled(state) || installing);
  const percent = getDesktopUpdateDownloadPercent(state);
  const badgeText = waiting ? waitingForAgents.count : percent === null ? null : `${percent}%`;
  const button = (
    <SidebarIconButton
      {...(waiting ? { render: <MenuTrigger /> } : { onClick })}
      icon={UpdateDownloadIcon}
      label={label}
      tooltip={label}
      tooltipSide="right"
      size="lg"
      aria-disabled={disabled || undefined}
      disabled={disabled}
      className={cn(
        appRailButtonClassName(false),
        "w-auto min-w-9 max-w-full max-md:w-auto",
        disabled && "cursor-not-allowed",
      )}
    >
      <span
        className={cn(
          "inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-full text-white",
          state.flavor === "beta" ? "bg-[image:var(--beta-gradient)]" : "bg-[var(--info)]",
        )}
      >
        {badgeText !== null ? (
          <span className="text-ui-2xs font-semibold leading-none tabular-nums">{badgeText}</span>
        ) : (
          <UpdateDownloadIcon className="size-4" />
        )}
      </span>
    </SidebarIconButton>
  );
  if (!waiting) return button;
  return (
    <Menu>
      {button}
      <ComposerPickerMenuPopup align="end" side="right" className="min-w-56">
        <div className="px-2 py-1 text-ui-xs text-muted-foreground">{label}</div>
        <MenuItem className="text-ui" onClick={onRestartNow}>
          {t("workspace:desktopUpdate_restartNow")}
        </MenuItem>
      </ComposerPickerMenuPopup>
    </Menu>
  );
}
