// FILE: ExternalCliSessionsSection.browser.tsx
// Purpose: Browser coverage for the CLI sessions list in Settings › Devices: off state,
//          working/done rows as plain text, a refetch updating the list, and the
//          "Import as thread" action.
// Layer: Browser UI test

import "../../index.css";

import type { ExternalCliSession } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { serverQueryKeys } from "~/lib/serverReactQuery";

const fixture = vi.hoisted(() => ({
  list: vi.fn<() => Promise<{ sessions: ExternalCliSession[] }>>(),
  importSession: vi.fn(),
  getShellSnapshot: vi.fn(),
  syncSnapshot: vi.fn(),
  toast: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fixture.navigate,
}));
vi.mock("~/nativeApi", async (importOriginal) => {
  const api = {
    externalCliSessions: { list: fixture.list, import: fixture.importSession },
    orchestration: { getShellSnapshot: fixture.getShellSnapshot },
  };
  return {
    ...(await importOriginal<typeof import("~/nativeApi")>()),
    readNativeApi: () => api,
    ensureNativeApi: () => api,
  };
});

vi.mock("~/store", () => ({
  useStore: (select: (store: { syncServerShellSnapshot: unknown }) => unknown) =>
    select({ syncServerShellSnapshot: fixture.syncSnapshot }),
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: fixture.toast } }));

import { ExternalCliSessionsSection, sortExternalCliSessions } from "./ExternalCliSessionsSection";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function session(overrides: Partial<ExternalCliSession>): ExternalCliSession {
  return {
    id: "a".repeat(64),
    provider: "claude",
    state: "working",
    lastWriteAt: minutesAgo(0),
    startedAt: minutesAgo(30),
    projectLabel: "synara",
    ...overrides,
  };
}

let queryClient: QueryClient;

function renderSection(enabled: boolean) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(serverQueryKeys.settings(), {
    externalCliSessionsEnabled: enabled,
  } as never);
  return render(
    <QueryClientProvider client={queryClient}>
      <ExternalCliSessionsSection />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  fixture.list.mockReset();
  fixture.importSession.mockReset();
  fixture.getShellSnapshot.mockReset().mockResolvedValue({ snapshot: true });
  fixture.syncSnapshot.mockReset();
  fixture.toast.mockReset();
  fixture.navigate.mockReset();
});
afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
});

describe("ExternalCliSessionsSection", () => {
  it("reads nothing while the Privacy setting is off and links to it", async () => {
    renderSection(false);
    await page.getByRole("button", { name: "Open Privacy" }).click();
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/settings",
      search: { section: "privacy" },
    });
    expect(fixture.list).not.toHaveBeenCalled();
  });

  it("shows working and done sessions and updates when the list changes", async () => {
    fixture.list.mockResolvedValue({
      sessions: [
        session({ id: "b".repeat(64), provider: "codex", state: "done", projectLabel: "api" }),
        session({ projectLabel: "<b>web</b>" }),
      ],
    });
    renderSection(true);

    await expect.element(page.getByText("Claude Code · Working · now")).toBeVisible();
    await expect.element(page.getByText("Codex · Done · now")).toBeVisible();
    // Labels come from other apps' folders and stay plain text.
    await expect.element(page.getByText("<b>web</b>")).toBeVisible();

    fixture.list.mockResolvedValue({ sessions: [session({ state: "done" })] });
    await queryClient.invalidateQueries({ queryKey: ["externalCliSessions"] });
    await expect.element(page.getByText("Claude Code · Done · now")).toBeVisible();
    await expect.element(page.getByText("api")).not.toBeInTheDocument();

    fixture.list.mockResolvedValue({ sessions: [] });
    await queryClient.invalidateQueries({ queryKey: ["externalCliSessions"] });
    await expect
      .element(page.getByText("No Claude Code or Codex sessions are running outside Synara."))
      .toBeVisible();
  });

  it("imports a session by id, then opens the thread; a refusal shows an error toast", async () => {
    fixture.list.mockResolvedValue({ sessions: [session({})] });
    fixture.importSession.mockResolvedValue({
      projectId: "project-1",
      threadId: "thread-1",
      status: "imported",
    });
    renderSection(true);

    await page.getByRole("button", { name: "Import as thread" }).click();
    await vi.waitFor(() =>
      expect(fixture.navigate).toHaveBeenCalledWith({
        to: "/$threadId",
        params: { threadId: "thread-1" },
      }),
    );
    // The client sends only the id; the server resolves the transcript.
    expect(fixture.importSession).toHaveBeenCalledWith({ sessionId: "a".repeat(64) });
    expect(fixture.syncSnapshot).toHaveBeenCalledWith({ snapshot: true });
    expect(fixture.toast).toHaveBeenCalledWith({
      type: "success",
      title: "Imported as a thread",
    });

    fixture.importSession.mockRejectedValue(
      new Error("This CLI session is no longer listed. Refresh and try again."),
    );
    await page.getByRole("button", { name: "Import as thread" }).click();
    await vi.waitFor(() =>
      expect(fixture.toast).toHaveBeenLastCalledWith({
        type: "error",
        title: "Couldn't import the session",
        description: "This CLI session is no longer listed. Refresh and try again.",
      }),
    );
    expect(fixture.navigate).toHaveBeenCalledTimes(1);
  });

  it("sorts working sessions first, then by latest activity", () => {
    const old = session({ id: "1".repeat(64), state: "done", lastWriteAt: minutesAgo(9) });
    const recent = session({ id: "2".repeat(64), state: "done", lastWriteAt: minutesAgo(1) });
    const working = session({ id: "3".repeat(64), lastWriteAt: minutesAgo(5) });
    expect(sortExternalCliSessions([old, recent, working]).map((s) => s.id)).toEqual([
      working.id,
      recent.id,
      old.id,
    ]);
  });
});
