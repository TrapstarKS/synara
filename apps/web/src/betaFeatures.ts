// FILE: betaFeatures.ts
// Purpose: The web app's read of the shared pre-release-only feature list.
// Layer: Route/UI support
// Exports: DESKTOP_FLAVOR, isBetaFeatureOn, visibleProviderDescriptors, VISIBLE_PROVIDER_DESCRIPTORS

import {
  ACCOUNT_INBOX_BETA_FEATURE,
  CHAT_RECAPS_BETA_FEATURE,
  desktopFlavorFromProtocol,
  GROUPS_BETA_FEATURE,
  INBOX_BETA_FEATURE,
  INLINE_VISUALS_BETA_FEATURE,
  isBetaFeatureEnabled,
  MCP_CONNECTORS_BETA_FEATURE,
  NATIVE_EDITOR_BETA_FEATURE,
  PULL_REQUEST_AUTO_FIX_BETA_FEATURE,
  MATES_BETA_FEATURE,
  QUICK_CHAT_BETA_FEATURE,
} from "@synara/shared/betaFeatures";
import { PROVIDER_DESCRIPTORS } from "@synara/shared/providerMetadata";

// The desktop serves the app from its own scheme, so the protocol names the
// host flavor (branding.ts uses the same signal for display names). A dev
// build serves `synara:` too, so import.meta.env.DEV disambiguates it. SSR and
// tests have no window and resolve to "unknown", which keeps pre-release-only
// features on — the server gate is the authoritative one.
export const DESKTOP_FLAVOR = desktopFlavorFromProtocol(
  typeof window === "undefined" ? undefined : window.location?.protocol,
  import.meta.env.DEV,
);

export const isBetaFeatureOn = (feature: string): boolean =>
  isBetaFeatureEnabled(feature, DESKTOP_FLAVOR);

export const GROUPS_ON = isBetaFeatureOn(GROUPS_BETA_FEATURE);

export const MATES_ON = isBetaFeatureOn(MATES_BETA_FEATURE);

export const INBOX_ON = isBetaFeatureOn(INBOX_BETA_FEATURE);

export const CHAT_RECAPS_ON = isBetaFeatureOn(CHAT_RECAPS_BETA_FEATURE) && INBOX_ON;

/**
 * Account-saved Inbox history follows the shared BETA_ONLY_FEATURES list; when it is
 * pre-release only, Stable shows only the local recap.
 */
export const ACCOUNT_INBOX_ON = isBetaFeatureOn(ACCOUNT_INBOX_BETA_FEATURE);

export const PULL_REQUEST_AUTO_FIX_ON = isBetaFeatureOn(PULL_REQUEST_AUTO_FIX_BETA_FEATURE);

export const INLINE_VISUALS_ON = isBetaFeatureOn(INLINE_VISUALS_BETA_FEATURE);

export const MCP_CONNECTORS_ON = isBetaFeatureOn(MCP_CONNECTORS_BETA_FEATURE);

/**
 * The global quick chat shortcut is in every flavor (macOS). The desktop main process is
 * the authoritative gate: off macOS it registers no shortcut and opens no window.
 */
export const QUICK_CHAT_ON = isBetaFeatureOn(QUICK_CHAT_BETA_FEATURE);

/** The native Code OSS engine is enabled in all builds; Pierre remains the gated alternative. */
export type CodeEditorEngine = "native" | "pierre";

export function codeEditorEngine(
  isOn: (feature: string) => boolean = isBetaFeatureOn,
): CodeEditorEngine {
  return isOn(NATIVE_EDITOR_BETA_FEATURE) ? "native" : "pierre";
}

export const CODE_EDITOR_ENGINE = codeEditorEngine();
export const NATIVE_EDITOR_ON = CODE_EDITOR_ENGINE === "native";

export function visibleProviderDescriptors(
  isOn: (feature: string) => boolean = isBetaFeatureOn,
): (typeof PROVIDER_DESCRIPTORS)[number][] {
  return PROVIDER_DESCRIPTORS.filter((d) => isOn(d.kind));
}

export const VISIBLE_PROVIDER_DESCRIPTORS = visibleProviderDescriptors();
