import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type ProviderListModelsResult,
} from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chooseComposerComputer,
  chooseComposerPeerChats,
  chooseComposerPeerModel,
  chooseComposerPeerProject,
  markComposerPeerThreadCreated,
  recordComposerPeerCreateCommand,
  resetComposerPeerSelection,
  resolveComposerPeerModelSelection,
  resolveComposerPeerSelection,
  useComposerPeerSelectionStore,
  type PeerThreadCreateCommand,
} from "./composerPeerTarget";
import type { PeerEnvironment } from "./environmentRegistry";
import { buildPeerThreadCreateCommand } from "./peerThreadCreate";

const ONLINE = EnvironmentId.makeUnsafe("env-online");
const OFFLINE = EnvironmentId.makeUnsafe("env-offline");
const DRAFT = ThreadId.makeUnsafe("draft-a");
const OTHER_DRAFT = ThreadId.makeUnsafe("draft-b");
const PROJECT = ProjectId.makeUnsafe("project-remote");

function peer(environmentId: EnvironmentId, state: PeerEnvironment["state"]): PeerEnvironment {
  return {
    ref: { environmentId },
    peerId: `peer-${environmentId}`,
    name: environmentId,
    os: "macOS",
    route: "tailnet",
    state,
    lastSeenAt: null,
  } as PeerEnvironment;
}

const PEERS = [peer(ONLINE, "online"), peer(OFFLINE, "offline")];

const selection = () => useComposerPeerSelectionStore.getState().selection;

const createCommand = (): PeerThreadCreateCommand =>
  buildPeerThreadCreateCommand({
    projectId: PROJECT,
    modelSelection: { provider: "codex", instanceId: "codex", model: "gpt-5" } as ModelSelection,
  });

const resetStore = () =>
  useComposerPeerSelectionStore.setState(useComposerPeerSelectionStore.getInitialState(), true);

beforeEach(resetStore);
afterEach(resetStore);

describe("composer computer selection", () => {
  it("starts on this computer", () => {
    expect(resolveComposerPeerSelection(selection(), DRAFT)).toBeNull();
  });

  it("chooses an online computer for that draft only", () => {
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    expect(resolveComposerPeerSelection(selection(), DRAFT)).toMatchObject({
      environmentId: ONLINE,
      projectId: null,
      modelSlug: null,
      createCommand: null,
      threadCreated: false,
    });
    // Another draft (a new thread) reads as this computer.
    expect(resolveComposerPeerSelection(selection(), OTHER_DRAFT)).toBeNull();
    expect(resolveComposerPeerSelection(selection(), null)).toBeNull();
  });

  it("refuses offline and unknown computers", () => {
    chooseComposerComputer(DRAFT, OFFLINE, PEERS);
    expect(selection()).toBeNull();
    chooseComposerComputer(DRAFT, EnvironmentId.makeUnsafe("env-unknown"), PEERS);
    expect(selection()).toBeNull();
  });

  it("goes back to this computer when chosen, or when a known computer goes offline", () => {
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    chooseComposerComputer(DRAFT, null, PEERS);
    expect(selection()).toBeNull();

    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    chooseComposerComputer(DRAFT, ONLINE, [peer(ONLINE, "offline")]);
    expect(selection()).toBeNull();
  });

  it("starts as a chat without a project and leaves that for a project and back", () => {
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    expect(selection()).toMatchObject({ projectId: null, projectless: true });

    chooseComposerPeerProject(DRAFT, PROJECT);
    expect(selection()).toMatchObject({ projectId: PROJECT, projectless: false });

    recordComposerPeerCreateCommand(DRAFT, createCommand());
    chooseComposerPeerChats(DRAFT);
    expect(selection()).toMatchObject({
      projectId: null,
      projectless: true,
      createCommand: null,
      threadCreated: false,
    });
    // Another draft's choice never changes this one.
    chooseComposerPeerProject(OTHER_DRAFT, PROJECT);
    expect(selection()).toMatchObject({ projectId: null, projectless: true });
  });

  it("keeps the project when the same computer is chosen again", () => {
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    chooseComposerPeerProject(DRAFT, PROJECT);
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    expect(selection()?.projectId).toBe(PROJECT);
  });

  it("ignores project and model choices from another draft", () => {
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    chooseComposerPeerProject(OTHER_DRAFT, PROJECT);
    chooseComposerPeerModel(OTHER_DRAFT, "gpt-5");
    expect(selection()).toMatchObject({ projectId: null, modelSlug: null });
  });

  it("forgets a pending thread when the project or model changes", () => {
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    chooseComposerPeerProject(DRAFT, PROJECT);
    recordComposerPeerCreateCommand(DRAFT, createCommand());
    markComposerPeerThreadCreated(DRAFT);
    expect(selection()).toMatchObject({ threadCreated: true });

    chooseComposerPeerModel(DRAFT, "gpt-5-mini");
    expect(selection()).toMatchObject({
      modelSlug: "gpt-5-mini",
      createCommand: null,
      threadCreated: false,
    });

    recordComposerPeerCreateCommand(DRAFT, createCommand());
    chooseComposerPeerProject(DRAFT, ProjectId.makeUnsafe("project-other"));
    expect(selection()).toMatchObject({ modelSlug: null, createCommand: null });
  });

  it("resets only the draft it is asked to reset", () => {
    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    resetComposerPeerSelection(OTHER_DRAFT);
    expect(selection()?.draftThreadId).toBe(DRAFT);
    resetComposerPeerSelection(DRAFT);
    expect(selection()).toBeNull();

    chooseComposerComputer(DRAFT, ONLINE, PEERS);
    resetComposerPeerSelection();
    expect(selection()).toBeNull();
  });
});

describe("resolveComposerPeerModelSelection", () => {
  const projectDefault = {
    provider: "claudeAgent",
    instanceId: "claudeAgent",
    model: "claude-opus-5-5",
  } as ModelSelection;
  const models = [
    { slug: "claude-sonnet-5", name: "Sonnet 5" },
    { slug: "claude-opus-5-5", name: "Opus 5.5" },
  ] as ProviderListModelsResult["models"];

  it("uses the chosen model, else the project default, on the project's provider instance", () => {
    expect(
      resolveComposerPeerModelSelection({
        projectDefault,
        fallback: null,
        models,
        modelSlug: null,
      }),
    ).toEqual(projectDefault);
    expect(
      resolveComposerPeerModelSelection({
        projectDefault,
        fallback: null,
        models,
        modelSlug: "claude-sonnet-5",
      }),
    ).toEqual({ ...projectDefault, model: "claude-sonnet-5" });
  });

  it("falls back to the composer's selection and the first listed model", () => {
    const fallback = {
      provider: "codex",
      instanceId: "codex-work",
      model: "gone",
    } as ModelSelection;
    expect(
      resolveComposerPeerModelSelection({
        projectDefault: null,
        fallback,
        models,
        modelSlug: null,
      }),
    ).toEqual({ provider: "codex", instanceId: "codex-work", model: "claude-sonnet-5" });
  });

  it("is null until the peer lists models or without any provider instance", () => {
    expect(
      resolveComposerPeerModelSelection({
        projectDefault,
        fallback: null,
        models: undefined,
        modelSlug: null,
      }),
    ).toBeNull();
    expect(
      resolveComposerPeerModelSelection({
        projectDefault: null,
        fallback: null,
        models,
        modelSlug: null,
      }),
    ).toBeNull();
  });
});
