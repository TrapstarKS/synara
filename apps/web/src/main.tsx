import React from "react";
import ReactDOM from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";

import "@fontsource-variable/jetbrains-mono";
import "./index.css";

import { appHistory } from "./appNavigation";
import { revealHubsRailItemOnce } from "./appSettings";
import { getRouter } from "./router";
import { APP_DISPLAY_NAME } from "./branding";
import { isDesktopPresentation } from "~/lib/hosts/workspacePresentation";
import { readWorkspaceFrame } from "./lib/hosts/workspaceFrame";
import { readExecutionContext } from "./lib/hosts/executionContext";
import { readDesktopWindowTranslucency } from "./lib/desktopWindowTranslucency";
import { installGlassOverlayCutout } from "./lib/glassOverlayCutout";
import { installMobileViewportRecovery } from "./lib/mobileViewportRecovery";
import { trackProductNavigation } from "./lib/productAnalytics";
import { installRendererErrorDiagnostics } from "./lib/rendererErrorDiagnostics";
import { installFeedbackLog } from "./lib/feedbackLog";
import { initializeI18n } from "./i18n";

const disposeI18n = initializeI18n();
if (import.meta.hot) import.meta.hot.dispose(disposeI18n);

const disposeFeedbackLog = installFeedbackLog();
if (import.meta.hot) import.meta.hot.dispose(() => disposeFeedbackLog?.());

const disposeRendererDiagnostics = installRendererErrorDiagnostics();
if (import.meta.hot) import.meta.hot.dispose(() => disposeRendererDiagnostics?.());

// Outside the desktop branch: the guard inside skips desktop, and this covers the companion PWA.
const disposeMobileViewportRecovery = installMobileViewportRecovery();
if (import.meta.hot) import.meta.hot.dispose(disposeMobileViewportRecovery);

// Before the first render: settings hooks read the stored rail on mount.
revealHubsRailItemOnce();

const router = getRouter(appHistory);
// Start loading the active chat route chunk immediately before the first React
// commit so RestoreOrCreateChatRoute navigates without waiting on a post-mount effect.
void Promise.resolve(router.loadRouteChunk(router.routesById["/_chat/$threadId"])).catch(
  () => undefined,
);
const disposeProductNavigation = router.subscribe("onResolved", ({ toLocation, pathChanged }) => {
  if (pathChanged) trackProductNavigation(toLocation.pathname);
});
if (import.meta.hot) import.meta.hot.dispose(disposeProductNavigation);
const rootElement = document.getElementById("root") as HTMLElement;

// "Synara — <computer>" tells windows apart on the taskbar; the desktop shell keeps only the
// computer part and supplies its own app name.
const executionLabel = readExecutionContext()?.execution.label.trim();
document.title = executionLabel ? `${APP_DISPLAY_NAME} — ${executionLabel}` : APP_DISPLAY_NAME;
if (readWorkspaceFrame()) document.documentElement.dataset.workspaceFrame = "true";

if (isDesktopPresentation) {
  document.documentElement.dataset.runtime = "electron";
  // Desktop windows backed by macOS vibrancy or the Hyprland compositor blur are transparent
  // (see getWindowMaterialOptions in apps/desktop). A `backdrop-filter` cannot hide page
  // content over a see-through region there, so floating overlays get the page cut out from
  // under them instead.
  if (readDesktopWindowTranslucency() !== null) {
    document.documentElement.dataset.windowTransparent = "true";
    const disposeGlassOverlayCutout = installGlassOverlayCutout(rootElement);
    if (import.meta.hot) import.meta.hot.dispose(disposeGlassOverlayCutout);
  }
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <RouterProvider router={router} />
  </React.StrictMode>,
);
