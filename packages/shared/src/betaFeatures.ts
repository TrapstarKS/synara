import {
  SYNARA_CANARY_BUNDLE_ID,
  SYNARA_CUA_BUNDLE_ID,
  SYNARA_DEVELOPMENT_BUNDLE_ID,
  SYNARA_PRODUCTION_BUNDLE_ID,
  SYNARA_REMOTE_BUNDLE_ID,
  type SynaraDesktopFlavor,
} from "@synara/shared/desktopIdentity";

export type BetaOnlyFeature = string;

export const GROUPS_BETA_FEATURE = "groups";

export const INBOX_BETA_FEATURE = "inbox";

/**
 * Account-saved Inbox history (Beta only): automatic private recap upload to
 * the account and the saved-recap RPCs. Separate from the local Inbox so its
 * Stable promotion stays an explicit decision.
 */
export const ACCOUNT_INBOX_BETA_FEATURE = "accountInbox";

export const AUDIO_TRAIL_BETA_FEATURE = "audio-trail";

export const PULL_REQUEST_AUTO_FIX_BETA_FEATURE = "pull-request-auto-fix";

export const INLINE_VISUALS_BETA_FEATURE = "inline-visuals";

export const MCP_CONNECTORS_BETA_FEATURE = "mcp-connectors";

export const NATIVE_EDITOR_BETA_FEATURE = "native-editor";

/**
 * SynMate (Stable and Beta): mates built on Hubs, the main SynMate that routes work between them,
 * delegations, mate cards and the merge proof. Not Beta-only: the server's own gate
 * (apps/server/src/mates/matesGate.ts) needs Hubs and the owner's server setting `mates.enabled`
 * (on by default; `false` in settings.json turns it off) on every flavor, with no Synara Alto. See docs/mates.md.
 */
export const MATES_BETA_FEATURE = "mates";

/**
 * Notch island (all builds, macOS): agent status at the MacBook notch (or a
 * top-center pill on other displays), drawn by the AppSnap helper's
 * `--island` mode. Desktop main is the gate; the island itself needs Synara Alto.
 */
export const NOTCH_ISLAND_BETA_FEATURE = "notch-island";

/**
 * Canvas (Stable and Beta): the design canvas destination, its chat cards and side pane, the
 * `canvas.*` RPCs, the `synara_*canvas*` agent tools and the per-turn canvas context. Not a
 * flavor gate: the server unlocks it per signed-in account with Synara Pro (see
 * `apps/server/src/designCanvasAccess.ts`).
 */
export const DESIGN_CANVAS_BETA_FEATURE = "design-canvas";

export const SSH_HOSTS_BETA_FEATURE = "ssh-hosts";

/**
 * Inbox chat recaps (Stable and Beta, with a Beta label): the short AI recap the server writes
 * when a chat's turn ends, its `inbox_chat_recaps` table, the `inbox.recaps.*` RPCs and the Inbox
 * chat where they arrive as messages. Not Beta-only: the server requires Synara Alto on every
 * host but Canary and Dev (requiresServerAltoForChatRecaps in apps/server/src/mates/matesGate.ts).
 */
export const CHAT_RECAPS_BETA_FEATURE = "chat-recaps";

export const QUICK_CHAT_BETA_FEATURE = "quick-chat";

/** Simplified Chinese interface, native menus and app-authored permission explanations. */
export const CHINESE_UI_BETA_FEATURE = "chinese-ui";

// Fork: these stay off in the Stable build (kept from the fork lineage).
export const BETA_ONLY_FEATURES: readonly BetaOnlyFeature[] = [
  "accountProfileSync",
  ACCOUNT_INBOX_BETA_FEATURE,
  CHINESE_UI_BETA_FEATURE,
];

export function isBetaFeatureEnabled(
  feature: BetaOnlyFeature,
  flavor: SynaraDesktopFlavor | "unknown",
): boolean {
  return !BETA_ONLY_FEATURES.includes(feature) || flavor !== "production";
}

export function desktopFlavorFromBundleId(
  bundleId: string | undefined,
): SynaraDesktopFlavor | "unknown" {
  switch (bundleId?.trim()) {
    case SYNARA_PRODUCTION_BUNDLE_ID:
      return "production";
    case SYNARA_DEVELOPMENT_BUNDLE_ID:
      return "development";
    case SYNARA_CANARY_BUNDLE_ID:
      return "canary";
    case SYNARA_CUA_BUNDLE_ID:
      return "cua";
    case SYNARA_REMOTE_BUNDLE_ID:
      return "remote";
    default:
      return "unknown";
  }
}

export function desktopFlavorFromProtocol(
  protocol: string | undefined,
  isDevBuild: boolean,
): SynaraDesktopFlavor | "unknown" {
  switch (protocol) {
    case "synara-remote:":
      return "remote";
    case "synara-canary:":
      return "canary";
    case "synara-cua:":
      return "cua";
    case "synara:":
      return isDevBuild ? "development" : "production";
    default:
      return "unknown";
  }
}

export const HOST_SECRETS_SYNC_ENABLED = false;
