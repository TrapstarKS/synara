// FILE: RemoteComputersMenuEntry.tsx
// Purpose: The Help menu's "Remote computers" entry (DEV-70). It opens the Devices route in
//          this window; the separate Remote computers window was retired in DEV-84.
// Layer: Sidebar UI
// Exports: RemoteComputersMenuEntry

import { useNavigate } from "@tanstack/react-router";

import { useTranslation } from "~/i18n";
import { DeviceLaptopIcon } from "~/lib/icons";
import {
  SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME,
  SidebarContextMenuIcon,
} from "../sidebarContextMenuStyles";
import { MenuItem } from "../ui/menu";

export function RemoteComputersMenuEntry() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  return (
    <MenuItem
      className={SIDEBAR_CONTEXT_MENU_ITEM_CLASS_NAME}
      onClick={() => void navigate({ to: "/devices" })}
    >
      <SidebarContextMenuIcon icon={DeviceLaptopIcon} />
      <span>{t("workspace:remoteComputers_menu")}</span>
    </MenuItem>
  );
}
