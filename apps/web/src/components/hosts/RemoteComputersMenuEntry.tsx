// FILE: RemoteComputersMenuEntry.tsx
// Purpose: The Help menu's "Remote computers" entry (DEV-70). It opens the Devices route; on the
//          desktop app a submenu also keeps the separate Remote computers window reachable until
//          DEV-84 retires it.
// Layer: Sidebar UI
// Exports: RemoteComputersMenuEntry

import { useNavigate } from "@tanstack/react-router";

import { useTranslation } from "~/i18n";
import { DeviceLaptopIcon, ExternalLinkIcon } from "~/lib/icons";
import { ComposerPickerMenuSubPopup } from "../chat/ComposerPickerMenuPopup";
import {
  SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME,
  SidebarContextMenuIcon,
} from "../sidebarContextMenuStyles";
import { MenuItem, MenuSub, MenuSubTrigger } from "../ui/menu";

export function RemoteComputersMenuEntry() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const openDevices = () => void navigate({ to: "/devices" });
  const openWindow = window.desktopBridge?.openRemoteComputers;

  if (!openWindow) {
    return (
      <MenuItem className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME} onClick={openDevices}>
        <SidebarContextMenuIcon icon={DeviceLaptopIcon} />
        <span>{t("workspace:remoteComputers_menu")}</span>
      </MenuItem>
    );
  }

  return (
    <MenuSub>
      <MenuSubTrigger className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}>
        <SidebarContextMenuIcon icon={DeviceLaptopIcon} />
        <span>{t("workspace:remoteComputers_menu")}</span>
      </MenuSubTrigger>
      <ComposerPickerMenuSubPopup className="min-w-48">
        <MenuItem className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME} onClick={openDevices}>
          <SidebarContextMenuIcon icon={DeviceLaptopIcon} />
          <span>{t("workspace:remoteComputers_openDevices")}</span>
        </MenuItem>
        <MenuItem
          className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}
          onClick={() => void openWindow()}
        >
          <SidebarContextMenuIcon icon={ExternalLinkIcon} />
          <span>{t("workspace:remoteComputers_openWindow")}</span>
        </MenuItem>
      </ComposerPickerMenuSubPopup>
    </MenuSub>
  );
}
