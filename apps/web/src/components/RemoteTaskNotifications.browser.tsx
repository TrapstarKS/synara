import { ThreadId, TurnId, type DesktopNotificationBridge } from "@synara/contracts";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const route = vi.hoisted(() => ({ threadId: "another-thread", navigate: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => route.navigate,
  useParams: () => ThreadId.makeUnsafe(route.threadId),
}));
vi.mock("../hooks/useDiffRouteSearch", () => ({ useDiffRouteSearch: () => ({}) }));
vi.mock("../appSettings", () => ({
  useAppSettings: () => ({
    settings: {
      enableTaskCompletionToasts: false,
      enableSystemTaskCompletionNotifications: true,
      notifyAfterSubagentsFinish: false,
    },
  }),
}));

import { TaskCompletionNotifications } from "../notifications/taskCompletion";
import { useStore } from "../store";
import { initialState } from "../storeState";
import { makeReadModel, makeReadModelThread } from "../storeTestFixtures";

const threadId = ThreadId.makeUnsafe("remote-thread");
let root: Root;
let host: HTMLDivElement;
let marker: HTMLMetaElement;
let sequence: number;
let bridge: DesktopNotificationBridge;
let onAction: ((action: string) => void) | undefined;

function syncThread(completed: boolean) {
  const now = new Date().toISOString();
  const snapshot = makeReadModel(
    makeReadModelThread({
      id: threadId,
      title: "Remote work",
      session: {
        threadId,
        providerName: "claudeAgent",
        status: completed ? "ready" : "running",
        runtimeMode: "full-access",
        activeTurnId: completed ? null : TurnId.makeUnsafe("remote-turn"),
        lastError: null,
        updatedAt: now,
      },
      latestTurn: {
        turnId: TurnId.makeUnsafe("remote-turn"),
        state: completed ? "completed" : "running",
        requestedAt: now,
        startedAt: now,
        completedAt: completed ? new Date(Date.now() + 1_000).toISOString() : null,
        assistantMessageId: null,
      },
    }),
  );
  flushSync(() =>
    useStore.getState().syncServerReadModel({ ...snapshot, snapshotSequence: ++sequence }),
  );
}

function mount() {
  syncThread(false);
  flushSync(() => root.render(<TaskCompletionNotifications />));
}

beforeEach(() => {
  sequence = 0;
  onAction = undefined;
  route.threadId = "another-thread";
  route.navigate.mockReset();
  useStore.setState(initialState);
  bridge = {
    notifications: {
      isSupported: vi.fn().mockResolvedValue(true),
      show: vi.fn().mockResolvedValue(true),
    },
    onMenuAction: vi.fn((listener) => {
      onAction = listener;
      return vi.fn();
    }),
  };
  vi.stubGlobal("synaraNotifications", bridge);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  marker = document.createElement("meta");
  marker.name = "synara-mobile-remote";
  marker.content = "true";
  document.head.append(marker);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  marker.remove();
  host.remove();
  useStore.setState(initialState);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("remote desktop native notifications", () => {
  it.each([
    { open: false, focused: true, notify: true },
    { open: true, focused: false, notify: true },
    { open: false, focused: false, notify: true },
    { open: true, focused: true, notify: false },
  ])("completion open=$open focused=$focused sends=$notify", async ({ open, focused, notify }) => {
    route.threadId = open ? threadId : "another-thread";
    vi.mocked(document.hasFocus).mockReturnValue(focused);
    mount();
    syncThread(true);
    if (notify) {
      await expect.poll(() => vi.mocked(bridge.notifications.show).mock.calls.length).toBe(1);
      expect(bridge.notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Remote work",
          threadId,
          suppressWhenForeground: open,
        }),
      );
    } else {
      await Promise.resolve();
      expect(bridge.notifications.isSupported).not.toHaveBeenCalled();
    }
  });

  it("opens the notified thread through the remote bridge", () => {
    mount();
    onAction?.(`notification-open-thread:${threadId}`);
    expect(route.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/$threadId",
        params: { threadId },
      }),
    );
  });

  it("keeps the phone page quiet without the native bridge", async () => {
    vi.stubGlobal("synaraNotifications", undefined);
    mount();
    syncThread(true);
    await Promise.resolve();
    expect(bridge.notifications.isSupported).not.toHaveBeenCalled();
  });
});
