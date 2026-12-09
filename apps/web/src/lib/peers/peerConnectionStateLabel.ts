// Display text for a peer's connection state (D10). Kept apart from the pure
// state model so it stays free of the i18n runtime.
import { t } from "~/i18n";
import type { PeerConnectionState } from "./peerConnectionState";

export function peerConnectionStateLabel(state: PeerConnectionState): string {
  switch (state) {
    case "connecting":
      return t("workspace:peerState_connecting");
    case "online":
      return t("workspace:peerState_online");
    case "offline":
      return t("workspace:peerState_offline");
    case "reconnecting":
      return t("workspace:peerState_reconnecting");
    case "unauthorized":
      return t("workspace:peerState_unauthorized");
    case "expired":
      return t("workspace:peerState_expired");
    case "incompatible":
      return t("workspace:peerState_incompatible");
    case "identity-mismatch":
      return t("workspace:peerState_identityMismatch");
    case "removed":
      return t("workspace:peerState_removed");
  }
}
