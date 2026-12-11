// FILE: ComposerPeerControls.browser.tsx
// Purpose: Verifies the new-chat device chip, the project picker scoped to a paired computer,
//          the peer model chip and Send routing to that computer (mocked relay).
// Layer: Browser UI test

import "../../index.css";

import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type ClientOrchestrationCommand,
  type ModelSelection,
  type PeersListResult,
} from "@synara/contracts";
import { PEER_PROJECTLESS_CHAT_PROJECT_ID } from "@synara/shared/peerSessionPolicy";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { useTranslation } from "~/i18n";
import type { ComposerTurnApi } from "~/lib/composerTurnSettlement";
import {
  chooseComposerPeerChats,
  chooseComposerPeerProject,
  useComposerPeerSelectionStore,
} from "~/lib/peers/composerPeerTarget";
import {
  applyPeersList,
  registerLocalEnvironment,
  resetEnvironmentRegistry,
} from "~/lib/peers/environmentRegistry";
import { peerThreadPath } from "~/lib/peers/peerThreadCreate";
import { useStore } from "../../store";
import { initialState } from "../../storeState";
import type { Project } from "../../types";
import {
  ComposerDevicePicker,
  ComposerPeerModelPicker,
  useComposerPeerTarget,
  type ReadPeerRequest,
} from "./ComposerPeerControls";
import { pressSendToPeer } from "./composerPeerSend";
import { ProjectPicker } from "./ProjectPicker";

const LOCAL = EnvironmentId.makeUnsafe("env-local");
const PEER = EnvironmentId.makeUnsafe("env-studio");
const OFFLINE_PEER = EnvironmentId.makeUnsafe("env-laptop");
const DRAFT = ThreadId.makeUnsafe("draft-new-chat");
const PEER_MODEL = {
  provider: "claudeAgent",
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
} as ModelSelection;
const LOCAL_MODEL = { provider: "codex", instanceId: "codex", model: "gpt-5" } as ModelSelection;

const peersList: PeersListResult = {
  peers: [
    {
      id: "peer-studio",
      name: "Mac Studio",
      os: "macOS",
      route: "tailnet",
      environmentId: PEER,
      state: "online",
      lastSeenAt: null,
    },
    {
      id: "peer-laptop",
      name: "Old Laptop",
      os: "Linux",
      route: "tailnet",
      environmentId: OFFLINE_PEER,
      state: "offline",
      lastSeenAt: null,
    },
  ],
};

function project(id: string, name: string, cwd: string): Project {
  return {
    id: ProjectId.makeUnsafe(id),
    kind: "project",
    name,
    remoteName: name,
    folderName: name,
    localName: null,
    cwd,
    defaultModelSelection: PEER_MODEL,
    expanded: false,
    spaceId: null,
    scripts: [],
  };
}

const LOCAL_PROJECT = project("local-zombie", "Zombie To Roll", "/Users/me/zombie-to-roll");
const PEER_PROJECTS = [
  project("peer-api", "api", "/srv/work/api"),
  project("peer-web", "web", "/srv/work/web"),
];

const fixture = vi.hoisted(() => ({
  request: vi.fn(),
  dispatchCommand: vi.fn(),
  settleTurnDispatch: vi.fn(),
  navigate: vi.fn(),
}));

const readPeerRequest: ReadPeerRequest = () => fixture.request as never;
const turnApi = {
  orchestration: {
    dispatchCommand: fixture.dispatchCommand,
    settleTurnDispatch: fixture.settleTurnDispatch,
  },
} as unknown as ComposerTurnApi;

/** The composer header and Send, wired as ChatView wires them for a new local draft. */
function ComposerHarness({
  text,
  runtimeMode = "approval-required",
}: {
  text: string;
  runtimeMode?: "approval-required" | "full-access";
}) {
  const { t } = useTranslation();
  const target = useComposerPeerTarget(DRAFT, LOCAL_MODEL, readPeerRequest, runtimeMode);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    if (!target) {
      fixture.navigate("local-send");
      return;
    }
    const result = await pressSendToPeer({
      target,
      text,
      hasAttachments: false,
      api: turnApi,
      runtimeMode: target.runtimeMode,
      t,
    });
    if (result.kind === "error") setError(result.message);
    if (result.kind === "sent")
      fixture.navigate(peerThreadPath(result.environmentId, result.threadId));
  };
  return (
    <div className="flex items-center gap-1 bg-background p-3 text-foreground">
      <ComposerDevicePicker draftThreadId={DRAFT} />
      {target ? (
        <ProjectPicker
          align="start"
          side="top"
          triggerVariant="ghost"
          selectionMode="project"
          peerEnvironmentId={target.selection.environmentId}
          selectedProjectId={target.selection.projectId}
          emptyTriggerLabel={
            target.projectless
              ? t("workspace:general_chats")
              : t("workspace:peerComposer_chooseProject")
          }
          onSelectProject={(projectId) => chooseComposerPeerProject(DRAFT, projectId)}
          onResetToHome={() => chooseComposerPeerChats(DRAFT)}
        />
      ) : (
        <ProjectPicker
          align="start"
          side="top"
          triggerVariant="ghost"
          selectionMode="project"
          selectedProjectId={LOCAL_PROJECT.id}
          selectedWorkspaceRoot={LOCAL_PROJECT.cwd}
        />
      )}
      {target ? <ComposerPeerModelPicker target={target} /> : <span>Local model</span>}
      <button type="button" onClick={() => void send()}>
        Send
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

let queryClient: QueryClient;

async function mount(text = "Ship the release notes", runtimeMode?: "full-access") {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ComposerHarness text={text} {...(runtimeMode ? { runtimeMode } : {})} />
    </QueryClientProvider>,
  );
}

const deviceChip = (name: string) => page.getByRole("button", { name: `Run on: ${name}` });

beforeEach(() => {
  resetEnvironmentRegistry();
  registerLocalEnvironment(LOCAL);
  applyPeersList(peersList);
  useComposerPeerSelectionStore.setState(useComposerPeerSelectionStore.getInitialState(), true);
  useStore.setState(
    {
      ...useStore.getInitialState(),
      projects: [LOCAL_PROJECT],
      threadsHydrated: true,
      peerStateByEnvironmentId: { [PEER]: { ...initialState, projects: PEER_PROJECTS } },
    },
    true,
  );
  fixture.request.mockReset().mockImplementation(async (method: string) => {
    if (method === WS_METHODS.serverGetComposerCatalog) {
      const account = (instanceId: string, driver: string, displayName?: string) => ({
        instanceId,
        driver,
        ...(displayName ? { displayName } : {}),
        enabled: true,
        status: "ready",
        available: true,
        authStatus: "authenticated",
        checkedAt: "2026-12-10T00:00:00.000Z",
      });
      return {
        orchestraMode: true,
        providers: [
          account("codex", "codex"),
          account("claudeAgent", "claudeAgent"),
          account("claude_alt", "claudeAgent", "alt"),
        ],
      };
    }
    if (method === WS_METHODS.providerListModels) {
      return {
        models: [
          { slug: "claude-opus-5-5", name: "Opus 5.5" },
          { slug: "claude-sonnet-5", name: "Sonnet 5" },
        ],
      };
    }
    throw new Error(`Unexpected ${method}`);
  });
  fixture.dispatchCommand.mockReset().mockResolvedValue({ sequence: 1 });
  fixture.settleTurnDispatch.mockReset();
  fixture.navigate.mockReset();
});

afterEach(() => {
  queryClient?.clear();
  resetEnvironmentRegistry();
  useComposerPeerSelectionStore.setState(useComposerPeerSelectionStore.getInitialState(), true);
  useStore.setState(useStore.getInitialState(), true);
  document.body.innerHTML = "";
});

describe("new-chat device chip", () => {
  it("is hidden until a computer is paired", async () => {
    applyPeersList({ peers: [] });
    const screen = await mount();
    await expect.element(page.getByText("Local model")).toBeVisible();
    expect(page.getByRole("button", { name: /Run on/ }).query()).toBeNull();
    await screen.unmount();
  });

  it("defaults to this computer and disables offline computers", async () => {
    const screen = await mount();
    await deviceChip("This computer").click();

    await expect
      .element(page.getByRole("menuitem", { name: /This computer/ }))
      .toHaveAttribute("aria-current", "true");
    await expect
      .element(page.getByRole("menuitem", { name: /Mac Studio/ }))
      .not.toHaveAttribute("aria-disabled", "true");
    await expect
      .element(page.getByRole("menuitem", { name: /Old Laptop/ }))
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(page.getByRole("menuitem", { name: /Old Laptop/ }))
      .toHaveTextContent(/Offline/);
    await screen.unmount();
  });

  it("lists the paired computer's projects and its models", async () => {
    const screen = await mount();
    await deviceChip("This computer").click();
    await page.getByRole("menuitem", { name: /Mac Studio/ }).click();

    await expect.element(deviceChip("Mac Studio")).toBeVisible();
    await page.getByTestId("project-picker-trigger").click();
    await expect.element(page.getByRole("option", { name: "api", exact: true })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "web", exact: true })).toBeVisible();
    expect(page.getByRole("option", { name: /zombie-to-roll/ }).query()).toBeNull();
    // Projects are only chosen over there: nothing is added or reset from here.
    expect(page.getByText("New project").query()).toBeNull();
    await page.getByRole("option", { name: "web", exact: true }).click();

    await expect
      .element(page.getByTestId("composer-peer-model-picker"))
      .toHaveTextContent("Opus 5.5");
    expect(fixture.request).toHaveBeenCalledWith(WS_METHODS.providerListModels, {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      refresh: "if-stale",
    });
    // Every account of that computer is asked for its models, not only the project's.
    for (const [provider, instanceId] of [
      ["codex", "codex"],
      ["claudeAgent", "claude_alt"],
    ]) {
      expect(fixture.request).toHaveBeenCalledWith(WS_METHODS.providerListModels, {
        provider,
        instanceId,
        refresh: "if-stale",
      });
    }
    await screen.unmount();
  });

  it("starts a chat without a project on the paired computer, like a project-less chat here", async () => {
    const screen = await mount("Plan the launch", "full-access");
    await deviceChip("This computer").click();
    await page.getByRole("menuitem", { name: /Mac Studio/ }).click();
    // No project is chosen: the chip reads "Chats" and the model picker is ready.
    await expect.element(page.getByTestId("project-picker-trigger")).toHaveTextContent("Chats");
    // The composer's own model is the base; the catalog must have loaded before Send.
    await expect.element(page.getByTestId("composer-peer-model-picker")).toHaveTextContent(/5/);
    await page.getByRole("button", { name: "Send" }).click();

    await vi.waitFor(() => expect(fixture.navigate).toHaveBeenCalledTimes(1));
    const [create] = fixture.dispatchCommand.mock.calls.map(
      ([command]) => command as ClientOrchestrationCommand,
    );
    // Only the reserved id travels: that computer picks the folder, the chosen access mode is kept.
    expect(create).toMatchObject({
      type: "thread.create",
      projectId: PEER_PROJECTLESS_CHAT_PROJECT_ID,
      runtimeMode: "full-access",
    });
    expect(create).not.toHaveProperty("workingDirectory");
    await screen.unmount();
  });

  it("returns to a chat without a project from the project chip", async () => {
    const screen = await mount();
    await deviceChip("This computer").click();
    await page.getByRole("menuitem", { name: /Mac Studio/ }).click();
    await page.getByTestId("project-picker-trigger").click();
    await page.getByRole("option", { name: "web", exact: true }).click();
    await expect.element(page.getByTestId("project-picker-trigger")).toHaveTextContent("web");

    await page.getByTestId("project-picker-trigger").click();
    await page.getByRole("button", { name: "Don't work in a project" }).click();
    await expect.element(page.getByTestId("project-picker-trigger")).toHaveTextContent("Chats");
    expect(useComposerPeerSelectionStore.getState().selection).toMatchObject({
      projectId: null,
      projectless: true,
    });
    await screen.unmount();
  });

  it("creates the chat on the paired computer, opens it there and resets to this computer", async () => {
    const screen = await mount();
    await deviceChip("This computer").click();
    await page.getByRole("menuitem", { name: /Mac Studio/ }).click();
    await page.getByTestId("project-picker-trigger").click();
    await page.getByRole("option", { name: "api", exact: true }).click();
    await expect
      .element(page.getByTestId("composer-peer-model-picker"))
      .toHaveTextContent("Opus 5.5");

    await page.getByRole("button", { name: "Send" }).click();

    await vi.waitFor(() => expect(fixture.navigate).toHaveBeenCalledTimes(1));
    const commands = fixture.dispatchCommand.mock.calls.map(
      ([command]) => command as ClientOrchestrationCommand,
    );
    expect(commands.map((command) => command.type)).toEqual(["thread.create", "thread.turn.start"]);
    const [create, turn] = commands;
    expect(create).toMatchObject({
      projectId: "peer-api",
      modelSelection: PEER_MODEL,
      runtimeMode: "approval-required",
    });
    expect(turn).toMatchObject({
      message: { text: "Ship the release notes", attachments: [] },
    });
    const threadId = create?.type === "thread.create" ? create.threadId : null;
    expect(turn?.type === "thread.turn.start" ? turn.threadId : null).toBe(threadId);
    expect(fixture.navigate).toHaveBeenCalledWith(peerThreadPath(PEER, threadId!));
    await expect.element(deviceChip("This computer")).toBeVisible();
    await expect.element(page.getByText("Local model")).toBeVisible();
    await screen.unmount();
  });

  it("starts on this computer again after the composer goes away", async () => {
    const first = await mount();
    await deviceChip("This computer").click();
    await page.getByRole("menuitem", { name: /Mac Studio/ }).click();
    await expect.element(deviceChip("Mac Studio")).toBeVisible();
    await first.unmount();

    expect(useComposerPeerSelectionStore.getState().selection).toBeNull();
    const second = await mount();
    await expect.element(deviceChip("This computer")).toBeVisible();
    await page.getByRole("button", { name: "Send" }).click();
    expect(fixture.navigate).toHaveBeenCalledWith("local-send");
    await second.unmount();
  });
});
