export const SYNARA_DESKTOP_SCHEME = "synara";
export const SYNARA_DESKTOP_ORIGIN = `${SYNARA_DESKTOP_SCHEME}://app`;
export const SYNARA_DESKTOP_ENTRY_URL = `${SYNARA_DESKTOP_ORIGIN}/index.html`;
export const SYNARA_DESKTOP_UPDATE_CHANNEL = "synara";
export const SYNARA_PRODUCTION_BUNDLE_ID = "com.emanueledipietro.synara";
export const SYNARA_DEVELOPMENT_BUNDLE_ID = `${SYNARA_PRODUCTION_BUNDLE_ID}.dev`;
export const SYNARA_CANARY_BUNDLE_ID = `${SYNARA_PRODUCTION_BUNDLE_ID}.canary`;
export const SYNARA_DESKTOP_BUNDLE_ID_ENV = "SYNARA_DESKTOP_BUNDLE_ID";
export const SYNARA_CANARY_DESKTOP_SCHEME = "synara-canary";
export const SYNARA_CANARY_DESKTOP_ORIGIN = `${SYNARA_CANARY_DESKTOP_SCHEME}://app`;
export const SYNARA_CANARY_DESKTOP_ENTRY_URL = `${SYNARA_CANARY_DESKTOP_ORIGIN}/index.html`;
export const SYNARA_CUA_BUNDLE_ID = `${SYNARA_PRODUCTION_BUNDLE_ID}.cua`;
export const SYNARA_CUA_DESKTOP_SCHEME = "synara-cua";
export const SYNARA_CUA_DESKTOP_ORIGIN = `${SYNARA_CUA_DESKTOP_SCHEME}://app`;
export const SYNARA_CUA_DESKTOP_ENTRY_URL = `${SYNARA_CUA_DESKTOP_ORIGIN}/index.html`;
export const SYNARA_REMOTE_BUNDLE_ID = `${SYNARA_PRODUCTION_BUNDLE_ID}.remote`;
export const SYNARA_REMOTE_DESKTOP_SCHEME = "synara-remote";
export const SYNARA_REMOTE_DESKTOP_ORIGIN = `${SYNARA_REMOTE_DESKTOP_SCHEME}://app`;
export const SYNARA_REMOTE_DESKTOP_ENTRY_URL = `${SYNARA_REMOTE_DESKTOP_ORIGIN}/index.html`;
export const SYNARA_SOURCE_DESKTOP_BUILD_MARKER = "synara-source-desktop-build-v2";
export const SYNARA_DESKTOP_SMOKE_USER_DATA_ENV = "SYNARA_DESKTOP_SMOKE_USER_DATA";

export type SynaraDesktopFlavor = "production" | "development" | "canary" | "cua" | "remote";
export const SYNARA_PACKAGED_DESKTOP_FLAVORS = ["production", "canary", "cua", "remote"] as const;
export type SynaraPackagedDesktopFlavor = (typeof SYNARA_PACKAGED_DESKTOP_FLAVORS)[number];

/** Remote follows its own update lane; the channel stays arch-independent since electron-updater derives `<channel>-linux[-arch]`. */
export function desktopUpdateChannel(flavor: SynaraDesktopFlavor): string {
  return flavor === "remote" ? flavor : SYNARA_DESKTOP_UPDATE_CHANNEL;
}

/**
 * Each flavor owns its mobile companion port so two installed apps never
 * share a companion (and its paired devices). Only Stable honours the
 * SYNARA_MOBILE_PORT override; every other flavor keeps its fixed port.
 */
const SYNARA_MOBILE_COMPANION_PORTS: Record<SynaraDesktopFlavor, number> = {
  // 58092 belonged to the retired Synara Beta; it stays unassigned.
  production: 58091,
  remote: 58093,
  canary: 58094,
  cua: 58095,
  development: 58096,
};

/**
 * Stable keeps the legacy `~/.synara-mobile` directory (or SYNARA_MOBILE_HOME);
 * every other flavor stores its companion under `<flavor home>/mobile`.
 */
export function synaraMobileCompanionLocation(input: {
  readonly flavor: SynaraDesktopFlavor;
  readonly stableOverrides?: {
    readonly home?: string | undefined;
    readonly port?: string | undefined;
  };
}):
  | { readonly kind: "stable"; readonly home: string | undefined; readonly port: number }
  | { readonly kind: "flavorHome"; readonly port: number } {
  if (input.flavor === "production") {
    const home = input.stableOverrides?.home?.trim() || undefined;
    const port = Number(input.stableOverrides?.port ?? SYNARA_MOBILE_COMPANION_PORTS.production);
    return { kind: "stable", home, port };
  }
  return { kind: "flavorHome", port: SYNARA_MOBILE_COMPANION_PORTS[input.flavor] };
}

export interface SynaraDesktopIdentity {
  readonly flavor: SynaraDesktopFlavor;
  readonly displayName: string;
  readonly bundleId: string;
  readonly scheme: string;
  readonly origin: string;
  readonly entryUrl: string;
  readonly userDataDirectoryName: string;
  readonly defaultHomeDirectoryName: string;
  readonly defaultAccountUrl?: string;
  readonly usesScriptedUpdates: boolean;
}

export function resolveSynaraDesktopFlavor(input: {
  readonly isDevelopment: boolean;
  readonly requestedFlavor?: string | undefined;
  readonly allowDevelopmentOverride?: boolean | undefined;
}): SynaraDesktopFlavor {
  const requestedFlavor = input.requestedFlavor?.trim().toLowerCase();
  if (requestedFlavor === "beta") {
    throw new Error("Synara Beta has been retired. Choose a supported desktop flavor.");
  }
  if (requestedFlavor === "cua") {
    return "cua";
  }
  if (requestedFlavor === "canary") {
    return "canary";
  }
  if (requestedFlavor === "remote") {
    return requestedFlavor;
  }
  if (
    requestedFlavor === "development" &&
    (input.isDevelopment || input.allowDevelopmentOverride === true)
  ) {
    return "development";
  }
  return input.isDevelopment ? "development" : "production";
}

export function resolveSynaraDesktopRuntimeFlavor(input: {
  readonly isPackaged: boolean;
  readonly isDevelopment: boolean;
  readonly packagedFlavor?: unknown;
  readonly requestedFlavor?: string | undefined;
  readonly allowDevelopmentOverride?: boolean | undefined;
}): SynaraDesktopFlavor {
  if (input.isPackaged && input.packagedFlavor !== undefined) {
    const flavor = input.packagedFlavor;
    if (flavor === "production" || flavor === "canary" || flavor === "cua" || flavor === "remote") {
      return flavor;
    }
    throw new Error("The packaged Synara desktop flavor is invalid. Rebuild the application.");
  }
  if (input.isPackaged && input.allowDevelopmentOverride !== true) {
    return "production";
  }
  return resolveSynaraDesktopFlavor(input);
}

export function canOverrideDesktopSmokeUserData(input: {
  readonly packagedFlavor?: unknown;
  readonly sourceBuildMarker?: string | undefined;
}): boolean {
  return (
    input.packagedFlavor === "cua" ||
    input.packagedFlavor === "remote" ||
    (input.packagedFlavor === undefined &&
      input.sourceBuildMarker === SYNARA_SOURCE_DESKTOP_BUILD_MARKER)
  );
}

export function synaraDesktopIdentity(flavor: SynaraDesktopFlavor): SynaraDesktopIdentity {
  if (flavor === "cua") {
    return {
      flavor,
      displayName: "Synara Cua",
      bundleId: SYNARA_CUA_BUNDLE_ID,
      scheme: SYNARA_CUA_DESKTOP_SCHEME,
      origin: SYNARA_CUA_DESKTOP_ORIGIN,
      entryUrl: SYNARA_CUA_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "synara-cua",
      defaultHomeDirectoryName: ".synara-cua",
      usesScriptedUpdates: true,
    };
  }
  if (flavor === "canary") {
    return {
      flavor,
      displayName: "Synara Canary",
      bundleId: SYNARA_CANARY_BUNDLE_ID,
      scheme: SYNARA_CANARY_DESKTOP_SCHEME,
      origin: SYNARA_CANARY_DESKTOP_ORIGIN,
      entryUrl: SYNARA_CANARY_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "synara-canary",
      defaultHomeDirectoryName: ".synara-canary",
      usesScriptedUpdates: true,
    };
  }
  if (flavor === "remote") {
    return {
      flavor,
      displayName: "Synara Remote",
      bundleId: SYNARA_REMOTE_BUNDLE_ID,
      scheme: SYNARA_REMOTE_DESKTOP_SCHEME,
      origin: SYNARA_REMOTE_DESKTOP_ORIGIN,
      entryUrl: SYNARA_REMOTE_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "synara-remote",
      defaultHomeDirectoryName: ".synara-remote",
      defaultAccountUrl: "https://synara-account-api-trial.synara-orgs.workers.dev",
      usesScriptedUpdates: false,
    };
  }
  if (flavor === "development") {
    return {
      flavor,
      displayName: "Synara (Dev)",
      bundleId: SYNARA_DEVELOPMENT_BUNDLE_ID,
      scheme: SYNARA_DESKTOP_SCHEME,
      origin: SYNARA_DESKTOP_ORIGIN,
      entryUrl: SYNARA_DESKTOP_ENTRY_URL,
      userDataDirectoryName: "synara-dev",
      defaultHomeDirectoryName: ".synara-dev",
      usesScriptedUpdates: false,
    };
  }
  return {
    flavor,
    displayName: "Synara",
    bundleId: SYNARA_PRODUCTION_BUNDLE_ID,
    scheme: SYNARA_DESKTOP_SCHEME,
    origin: SYNARA_DESKTOP_ORIGIN,
    entryUrl: SYNARA_DESKTOP_ENTRY_URL,
    userDataDirectoryName: "synara",
    defaultHomeDirectoryName: ".synara",
    usesScriptedUpdates: false,
  };
}

/** Source launches are ad-hoc signed; sharing a release identifier mismatches its privacy grants and the re-sign reset clears them. */
export function synaraSourceDesktopIdentity(
  identity: SynaraDesktopIdentity,
): SynaraDesktopIdentity {
  if (identity.flavor !== "remote") return identity;
  return {
    ...identity,
    displayName: `${identity.displayName} (Source)`,
    bundleId: `${identity.bundleId}.source`,
  };
}
