import { desktopFlavorFromBundleId, isBetaFeatureEnabled } from "@synara/shared/betaFeatures";
import { SYNARA_DESKTOP_BUNDLE_ID_ENV } from "@synara/shared/desktopIdentity";

export const SERVER_DESKTOP_FLAVOR = desktopFlavorFromBundleId(
  process.env[SYNARA_DESKTOP_BUNDLE_ID_ENV],
);

export const isServerBetaFeatureEnabled = (feature: string): boolean =>
  isBetaFeatureEnabled(feature, SERVER_DESKTOP_FLAVOR);

export function isLocalDesktopBuild(): boolean {
  return (
    process.env.SYNARA_MODE === "desktop" &&
    process.env.SYNARA_LOCAL_DESKTOP_FEATURES === "1" &&
    desktopFlavorFromBundleId(process.env[SYNARA_DESKTOP_BUNDLE_ID_ENV]) === "production"
  );
}
