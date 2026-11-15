import {
  BrowserWindow,
  session,
  type Session,
  type WebContents,
  type WebPreferences,
} from "electron";
import {
  HOSTED_WORKSPACE_PARTITION,
  normalizeHostedWorkspaceUrl,
} from "@synara/shared/hostedWorkspace";

import { isClipboardWritePermission } from "./clipboardPermissions";

const configuredSessions = new WeakSet<Session>();

export function hardenHostedWorkspacePreferences(
  preferences: WebPreferences,
  params: Readonly<Record<string, string>>,
): boolean {
  if (
    params.partition !== HOSTED_WORKSPACE_PARTITION ||
    !normalizeHostedWorkspaceUrl(params.src ?? "")
  ) {
    return false;
  }
  delete preferences.preload;
  preferences.partition = HOSTED_WORKSPACE_PARTITION;
  preferences.contextIsolation = true;
  preferences.sandbox = true;
  preferences.nodeIntegration = false;
  preferences.nodeIntegrationInSubFrames = false;
  preferences.nodeIntegrationInWorker = false;
  preferences.webviewTag = false;
  preferences.webSecurity = true;
  preferences.allowRunningInsecureContent = false;
  preferences.additionalArguments = [];
  return true;
}

export function isHostedWorkspaceNavigationAllowed(url: string, mainFrame = true): boolean {
  if (url === "about:blank") return true;
  if (normalizeHostedWorkspaceUrl(url)) return true;
  if (mainFrame) return false;
  if (url === "about:srcdoc" || url.startsWith("data:")) return true;
  if (url.startsWith("blob:")) return normalizeHostedWorkspaceUrl(url.slice(5)) !== null;
  return false;
}

function configureHostedWorkspaceSession(target: Session): void {
  if (configuredSessions.has(target)) return;
  configuredSessions.add(target);
  target.setPermissionCheckHandler((contents, permission, origin, details) =>
    isClipboardWritePermission(contents, permission, details, origin),
  );
  target.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(isClipboardWritePermission(contents, permission, details));
  });
}

/** This guest has no Synara preload, automation registration or shared browser cookies. */
export function attachHostedWorkspaceGuest(contents: WebContents, owner: BrowserWindow): void {
  if (contents.session !== session.fromPartition(HOSTED_WORKSPACE_PARTITION)) return;
  configureHostedWorkspaceSession(contents.session);

  contents.on("will-frame-navigate", (event) => {
    if (!isHostedWorkspaceNavigationAllowed(event.url, event.isMainFrame)) event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (!isHostedWorkspaceNavigationAllowed(event.url, event.isMainFrame)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (!isHostedWorkspaceNavigationAllowed(url)) return { action: "deny" };
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        width: 600,
        height: 760,
        autoHideMenuBar: true,
        parent: owner,
        webPreferences: {
          partition: HOSTED_WORKSPACE_PARTITION,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          nodeIntegrationInWorker: false,
          webviewTag: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          additionalArguments: [],
        },
      },
    };
  });
  contents.on("did-create-window", (child) => {
    attachHostedWorkspaceGuest(child.webContents, owner);
    const close = () => {
      if (!child.isDestroyed()) child.close();
    };
    owner.once("closed", close);
    contents.once("destroyed", close);
    child.once("closed", () => {
      owner.removeListener("closed", close);
      contents.removeListener("destroyed", close);
    });
  });
}
