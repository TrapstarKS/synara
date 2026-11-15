import { EventEmitter } from "node:events";
import type { BrowserWindow, Session, WebContents, WebPreferences } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOSTED_WORKSPACE_PARTITION } from "@synara/shared/hostedWorkspace";

const mocks = vi.hoisted(() => ({ fromPartition: vi.fn() }));
vi.mock("electron", () => ({ session: { fromPartition: mocks.fromPartition } }));

import {
  attachHostedWorkspaceGuest,
  hardenHostedWorkspacePreferences,
  isHostedWorkspaceNavigationAllowed,
} from "./hostedWorkspace";

function fixture() {
  const targetSession = {
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
  };
  const makeContents = () =>
    Object.assign(new EventEmitter(), {
      session: targetSession as unknown as Session,
      getURL: () => "https://workspace.example/",
      isDestroyed: () => false,
      setWindowOpenHandler: vi.fn(),
    });
  const contents = makeContents();
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  mocks.fromPartition.mockReturnValue(targetSession);
  return { targetSession, makeContents, contents, owner };
}

describe("hosted workspace guest", () => {
  beforeEach(() => vi.clearAllMocks());

  it("only admits a valid hosted URL in the dedicated partition", () => {
    const preferences: WebPreferences = { preload: "/tmp/privileged.js" };
    for (const src of ["file:///etc/passwd", "javascript:alert(1)", "http://example.com", ""]) {
      expect(
        hardenHostedWorkspacePreferences(preferences, {
          src,
          partition: HOSTED_WORKSPACE_PARTITION,
        }),
      ).toBe(false);
    }
    expect(
      hardenHostedWorkspacePreferences(preferences, {
        src: "https://workspace.example/",
        partition: "persist:synara-browser",
      }),
    ).toBe(false);
    expect(preferences.preload).toBe("/tmp/privileged.js");
  });

  it("removes host privileges before the guest is created", () => {
    const preferences: WebPreferences = {
      preload: "/tmp/privileged.js",
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      webviewTag: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
      additionalArguments: ["secret"],
    };
    expect(
      hardenHostedWorkspacePreferences(preferences, {
        src: "https://workspace.example/",
        partition: HOSTED_WORKSPACE_PARTITION,
      }),
    ).toBe(true);
    expect(preferences).toEqual({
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
    });
  });

  it("leaves the agent browser partition unchanged", () => {
    const { contents, owner } = fixture();
    contents.session = {} as Session;
    attachHostedWorkspaceGuest(contents as unknown as WebContents, owner as BrowserWindow);
    expect(contents.setWindowOpenHandler).not.toHaveBeenCalled();
  });

  it("blocks unsafe navigation and redirects, including in subframes", () => {
    const { contents, owner } = fixture();
    attachHostedWorkspaceGuest(contents as unknown as WebContents, owner as BrowserWindow);
    for (const eventName of ["will-frame-navigate", "will-redirect"]) {
      const unsafe = { url: "file:///tmp/secret", isMainFrame: false, preventDefault: vi.fn() };
      contents.emit(eventName, unsafe);
      expect(unsafe.preventDefault).toHaveBeenCalledOnce();
      const allowed = {
        url: "https://accounts.google.com/",
        isMainFrame: true,
        preventDefault: vi.fn(),
      };
      contents.emit(eventName, allowed);
      expect(allowed.preventDefault).not.toHaveBeenCalled();
    }
  });

  it("keeps provider popup authentication in the isolated session with no preload", () => {
    const { contents, owner } = fixture();
    attachHostedWorkspaceGuest(contents as unknown as WebContents, owner as BrowserWindow);
    const handler = contents.setWindowOpenHandler.mock.calls[0]![0];
    expect(handler({ url: "file:///tmp/secret" })).toEqual({ action: "deny" });
    expect(handler({ url: "https://accounts.google.com/" })).toMatchObject({
      action: "allow",
      overrideBrowserWindowOptions: {
        parent: owner,
        webPreferences: {
          partition: HOSTED_WORKSPACE_PARTITION,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webviewTag: false,
          additionalArguments: [],
        },
      },
    });
    expect(
      handler({ url: "https://accounts.google.com/" }).overrideBrowserWindowOptions.webPreferences,
    ).not.toHaveProperty("preload");

    const child = Object.assign(new EventEmitter(), {
      webContents: fixture().contents,
      isDestroyed: () => false,
      close: vi.fn(),
    });
    // All nested windows use the same guard and close with the originating guest.
    child.webContents.session = contents.session;
    mocks.fromPartition.mockReturnValue(contents.session);
    contents.emit("did-create-window", child);
    expect(child.webContents.setWindowOpenHandler).toHaveBeenCalledOnce();
    contents.emit("destroyed");
    expect(child.close).toHaveBeenCalledOnce();
    child.emit("closed");
    expect(owner.listenerCount("closed")).toBe(0);
  });

  it("denies sensitive permissions and only permits same-origin clipboard writes", () => {
    const { targetSession, contents, owner } = fixture();
    attachHostedWorkspaceGuest(contents as unknown as WebContents, owner as BrowserWindow);
    const check = targetSession.setPermissionCheckHandler.mock.calls[0]![0];
    expect(check(contents, "media", "https://workspace.example", {})).toBe(false);
    expect(check(contents, "notifications", "https://workspace.example", {})).toBe(false);
    expect(check(contents, "clipboard-read", "https://workspace.example", {})).toBe(false);
    expect(check(contents, "clipboard-sanitized-write", "https://workspace.example", {})).toBe(
      true,
    );
    expect(check(contents, "clipboard-sanitized-write", "https://other.example", {})).toBe(false);
    const callback = vi.fn();
    targetSession.setPermissionRequestHandler.mock.calls[0]![0](
      contents,
      "fileSystem",
      callback,
      {},
    );
    expect(callback).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(["javascript:alert(1)", "file:///tmp/secret", "synara://app/", "http://remote.test/"])(
    "rejects privileged or insecure top-level navigation: %s",
    (url) => expect(isHostedWorkspaceNavigationAllowed(url)).toBe(false),
  );

  it("allows harmless embedded documents without allowing top-level data URLs", () => {
    expect(isHostedWorkspaceNavigationAllowed("about:blank")).toBe(true);
    expect(isHostedWorkspaceNavigationAllowed("about:srcdoc", false)).toBe(true);
    expect(isHostedWorkspaceNavigationAllowed("data:text/html,hello", false)).toBe(true);
    expect(isHostedWorkspaceNavigationAllowed("data:text/html,hello")).toBe(false);
    expect(isHostedWorkspaceNavigationAllowed("blob:https://workspace.example/id", false)).toBe(
      true,
    );
    expect(isHostedWorkspaceNavigationAllowed("blob:file:///tmp/id", false)).toBe(false);
    expect(isHostedWorkspaceNavigationAllowed("http://127.0.0.1:8080/")).toBe(true);
  });
});
