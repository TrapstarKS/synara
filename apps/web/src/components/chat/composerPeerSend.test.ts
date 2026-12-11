import {
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  ThreadId,
  type ClientOrchestrationCommand,
  type ModelSelection,
  type OrchestrationSettleTurnDispatchResult,
} from "@synara/contracts";
import { PEER_PROJECTLESS_CHAT_PROJECT_ID } from "@synara/shared/peerSessionPolicy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerImageAttachment } from "../../composerDraftDomain";
import type { ComposerTurnApi } from "../../lib/composerTurnSettlement";
import {
  useComposerPeerSelectionStore,
  type PeerThreadCreateCommand,
} from "../../lib/peers/composerPeerTarget";
import {
  pressSendToPeer,
  sendComposerTurnToPeer,
  type ComposerPeerPressTarget,
  type ComposerPeerSendInput,
} from "./composerPeerSend";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const PROJECT = ProjectId.makeUnsafe("project-remote");
const MODEL = { provider: "codex", instanceId: "codex", model: "gpt-5" } as ModelSelection;

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
  };
}

/** The transport's verdict when the request was written but its answer was lost. */
function lostAcknowledgement() {
  return Object.assign(new Error("The connection dropped."), {
    _tag: "WsTransportRequestInterruptedError",
    code: "WS_REQUEST_RECONNECTED",
    method: ORCHESTRATION_WS_METHODS.dispatchCommand,
    retryable: false,
    delivery: "unknown",
  });
}

function fakeApi() {
  const dispatchCommand =
    vi.fn<(command: ClientOrchestrationCommand) => Promise<{ sequence: number }>>();
  const settleTurnDispatch =
    vi.fn<(input: { command: unknown }) => Promise<OrchestrationSettleTurnDispatchResult>>();
  const api = {
    orchestration: { dispatchCommand, settleTurnDispatch },
  } as unknown as ComposerTurnApi;
  return { api, dispatchCommand, settleTurnDispatch };
}

function pngImage(name = "shot.png"): ComposerImageAttachment {
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
  return {
    type: "image",
    id: `local-${name}`,
    name,
    mimeType: "image/png",
    sizeBytes: bytes.byteLength,
    previewUrl: "blob:preview",
    file: new File([bytes as BlobPart], name, { type: "image/png" }),
  };
}

/** The peer's `server.uploadAttachment`: stages and returns the turn's reference. */
function fakeUploader() {
  let next = 0;
  return vi.fn(async (input: { readonly action: string; readonly attachmentId?: string }) => {
    if (input.action === "cancel") return { action: "cancel", cancelled: true } as const;
    next += 1;
    return {
      action: "upload",
      attachment: {
        type: "image",
        id: `att_v2_${String(next).padStart(32, "0")}`,
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 9,
      },
    } as const;
  });
}

/** Mirrors the selection store: what a press records is what the next press reads. */
function pressState() {
  const state: { createCommand: PeerThreadCreateCommand | null; threadCreated: boolean } = {
    createCommand: null,
    threadCreated: false,
  };
  const input = (api: ComposerTurnApi, text = "Fix the flaky build"): ComposerPeerSendInput => ({
    api,
    environmentId: PEER,
    projectId: PROJECT,
    modelSelection: MODEL,
    text,
    createCommand: state.createCommand,
    threadCreated: state.threadCreated,
    recordCreateCommand: (command) => {
      state.createCommand = command;
    },
    markThreadCreated: () => {
      state.threadCreated = true;
    },
    now: () => "2026-12-10T00:00:00.000Z",
  });
  return { state, input };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("navigator", {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sendComposerTurnToPeer", () => {
  it("creates the thread there, then starts its first turn, once each", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockResolvedValue({ sequence: 1 });
    const { state, input } = pressState();

    const result = await sendComposerTurnToPeer(input(api));

    expect(dispatchCommand).toHaveBeenCalledTimes(2);
    const [create, turn] = dispatchCommand.mock.calls.map(([command]) => command);
    expect(create).toMatchObject({
      type: "thread.create",
      projectId: PROJECT,
      title: "Fix the flaky build",
      modelSelection: MODEL,
      runtimeMode: "approval-required",
      branch: null,
      worktreePath: null,
    });
    expect(turn).toMatchObject({
      type: "thread.turn.start",
      threadId: create?.type === "thread.create" ? create.threadId : undefined,
      message: { role: "user", text: "Fix the flaky build", attachments: [] },
      runtimeMode: "approval-required",
      dispatchMode: "queue",
    });
    expect(create?.commandId).not.toBe(turn?.commandId);
    expect(result).toEqual({ kind: "sent", threadId: state.createCommand?.threadId });
    expect(state.threadCreated).toBe(true);
  });

  it("uploads attachments to the new thread, then sends them with the first turn", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockResolvedValue({ sequence: 1 });
    const uploadAttachment = fakeUploader();
    const { input } = pressState();

    const result = await sendComposerTurnToPeer({
      ...input(api),
      text: "",
      images: [pngImage()],
      uploadAttachment: uploadAttachment as never,
    });

    expect(result.kind).toBe("sent");
    const [create, turn] = dispatchCommand.mock.calls.map(([command]) => command);
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    expect(uploadAttachment.mock.calls[0]![0]).toMatchObject({
      action: "upload",
      threadId: create?.type === "thread.create" ? create.threadId : undefined,
      type: "image",
    });
    expect(turn).toMatchObject({
      type: "thread.turn.start",
      message: {
        text: "",
        attachments: [{ type: "image", id: expect.stringMatching(/^att_v2_/u) }],
      },
    });
  });

  it("cancels the staged attachments when the first turn is rejected", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand
      .mockResolvedValueOnce({ sequence: 1 })
      .mockRejectedValueOnce(new Error("The thread does not accept messages."));
    const uploadAttachment = fakeUploader();
    const { input } = pressState();

    await expect(
      sendComposerTurnToPeer({
        ...input(api),
        images: [pngImage()],
        uploadAttachment: uploadAttachment as never,
      }),
    ).resolves.toMatchObject({ kind: "failed", stage: "message" });
    expect(uploadAttachment.mock.calls.map(([call]) => call.action)).toEqual(["upload", "cancel"]);
  });

  it("refuses attachments it has no way to upload, before sending anything", async () => {
    const { api, dispatchCommand } = fakeApi();
    const { input } = pressState();
    await expect(
      sendComposerTurnToPeer({ ...input(api), images: [pngImage()] }),
    ).resolves.toMatchObject({ kind: "failed", stage: "message" });
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("sets the chosen Orchestra worker on the new thread before its first turn", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockResolvedValue({ sequence: 1 });
    const { input } = pressState();
    const worker = {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: { effort: "low" },
    } as unknown as ModelSelection;

    const result = await sendComposerTurnToPeer({ ...input(api), orchestraWorker: worker });

    expect(dispatchCommand.mock.calls.map(([command]) => command.type)).toEqual([
      "thread.create",
      "thread.meta.update",
      "thread.turn.start",
    ]);
    const create = dispatchCommand.mock.calls[0]![0];
    expect(dispatchCommand.mock.calls[1]![0]).toMatchObject({
      type: "thread.meta.update",
      threadId: create.type === "thread.create" ? create.threadId : undefined,
      orchestraWorker: worker,
    });
    expect(result.kind).toBe("sent");
  });

  it("sends nothing for an empty message", async () => {
    const { api, dispatchCommand } = fakeApi();
    const { input } = pressState();
    await expect(sendComposerTurnToPeer(input(api, "   "))).resolves.toMatchObject({
      kind: "failed",
    });
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("forgets a refused create so the next press builds a new one", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockRejectedValueOnce(new Error("Project not found"));
    const { state, input } = pressState();

    await expect(sendComposerTurnToPeer(input(api))).resolves.toMatchObject({
      kind: "failed",
      stage: "create",
    });
    expect(dispatchCommand).toHaveBeenCalledTimes(1);
    expect(state.createCommand).toBeNull();
  });

  it("replays the same create after a lost acknowledgement instead of creating twice", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockRejectedValueOnce(lostAcknowledgement());
    const { state, input } = pressState();

    await expect(sendComposerTurnToPeer(input(api))).resolves.toEqual({ kind: "uncertain" });
    const firstCreate = state.createCommand;
    expect(firstCreate).not.toBeNull();
    expect(state.threadCreated).toBe(false);

    dispatchCommand.mockResolvedValue({ sequence: 2 });
    await expect(sendComposerTurnToPeer(input(api))).resolves.toEqual({
      kind: "sent",
      threadId: firstCreate?.threadId,
    });
    const creates = dispatchCommand.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === "thread.create");
    expect(creates).toEqual([firstCreate, firstCreate]);
  });

  it("keeps a created thread and settles an unconfirmed message before sending another", async () => {
    const { api, dispatchCommand, settleTurnDispatch } = fakeApi();
    dispatchCommand
      .mockResolvedValueOnce({ sequence: 1 })
      .mockRejectedValueOnce(lostAcknowledgement());
    const { state, input } = pressState();

    await expect(sendComposerTurnToPeer(input(api))).resolves.toEqual({ kind: "uncertain" });
    expect(state.threadCreated).toBe(true);

    // The second press asks that computer about the first message; it arrived.
    settleTurnDispatch.mockResolvedValueOnce({ status: "accepted", sequence: 3 });
    await expect(sendComposerTurnToPeer(input(api))).resolves.toEqual({
      kind: "sent",
      threadId: state.createCommand?.threadId,
    });
    expect(settleTurnDispatch).toHaveBeenCalledTimes(1);
    expect(dispatchCommand).toHaveBeenCalledTimes(2);
  });

  it("reports a refused message without creating another thread", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand
      .mockResolvedValueOnce({ sequence: 1 })
      .mockRejectedValueOnce(new Error("Provider unavailable"))
      .mockResolvedValue({ sequence: 2 });
    const { state, input } = pressState();

    await expect(sendComposerTurnToPeer(input(api))).resolves.toMatchObject({
      kind: "failed",
      stage: "message",
    });
    await expect(sendComposerTurnToPeer(input(api))).resolves.toMatchObject({ kind: "sent" });
    const types = dispatchCommand.mock.calls.map(([command]) => command.type);
    expect(types).toEqual(["thread.create", "thread.turn.start", "thread.turn.start"]);
    expect(state.threadCreated).toBe(true);
  });
});

/** Echoes the key, so messages are asserted without loading translations. */
const t = (message: string, values?: Record<string, unknown>) =>
  values ? `${message} ${JSON.stringify(values)}` : message;

describe("pressSendToPeer", () => {
  const DRAFT = ThreadId.makeUnsafe("draft-press");
  const target = (overrides: Partial<ComposerPeerPressTarget> = {}): ComposerPeerPressTarget => ({
    selection: {
      draftThreadId: DRAFT,
      environmentId: PEER,
      projectId: PROJECT,
      projectless: false,
      modelSlug: null,
      orchestraWorker: null,
      createCommand: null,
      threadCreated: false,
    },
    online: true,
    name: "Mac Studio",
    project: { id: PROJECT },
    baseSelection: MODEL,
    modelSelection: MODEL,
    ...overrides,
  });

  beforeEach(() => {
    useComposerPeerSelectionStore.setState(useComposerPeerSelectionStore.getInitialState(), true);
  });

  afterEach(() => {
    useComposerPeerSelectionStore.setState(useComposerPeerSelectionStore.getInitialState(), true);
  });

  it.each([
    [{ online: false }, "workspace:peerComposer_offline"],
    [{ project: null, projectless: false }, "workspace:peerComposer_chooseProjectFirst"],
    [{ modelSelection: null, baseSelection: null }, "workspace:peerThread_noModel"],
    [{ modelSelection: null }, "workspace:peerThread_loadError"],
  ] as const)("refuses %o before sending anything", async (overrides, message) => {
    const { api, dispatchCommand } = fakeApi();
    const result = await pressSendToPeer({
      target: target(overrides),
      text: "hi",
      hasAttachments: false,
      api,
      t,
    });
    expect(result.kind === "error" ? result.message : "").toContain(message);
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("starts a chat without a project with the reserved project id and no path", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockResolvedValue({ sequence: 1 });
    const result = await pressSendToPeer({
      target: target({ project: null, projectless: true }),
      text: "plan the launch",
      api,
      t,
    });
    expect(result).toMatchObject({ kind: "sent", environmentId: PEER });
    const create = dispatchCommand.mock.calls[0]![0] as PeerThreadCreateCommand;
    expect(create).toMatchObject({
      type: "thread.create",
      projectId: PEER_PROJECTLESS_CHAT_PROJECT_ID,
      branch: null,
      worktreePath: null,
    });
    expect("workingDirectory" in create).toBe(false);
    expect("workspaceRoot" in create).toBe(false);
  });

  it("carries the chosen access mode into the new chat, defaulting to approval-required", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockResolvedValue({ sequence: 1 });
    await pressSendToPeer({ target: target(), text: "one", runtimeMode: "full-access", api, t });
    expect(dispatchCommand.mock.calls[0]![0]).toMatchObject({
      type: "thread.create",
      runtimeMode: "full-access",
    });
    dispatchCommand.mockClear();
    useComposerPeerSelectionStore.setState(useComposerPeerSelectionStore.getInitialState(), true);
    await pressSendToPeer({ target: target(), text: "two", api, t });
    expect(dispatchCommand.mock.calls[0]![0]).toMatchObject({
      type: "thread.create",
      runtimeMode: "approval-required",
    });
  });

  it("refuses a draft flagged with attachments the caller could not supply", async () => {
    const { api, dispatchCommand } = fakeApi();
    await expect(
      pressSendToPeer({ target: target(), text: "hi", hasAttachments: true, api, t }),
    ).resolves.toEqual({ kind: "error", message: "chat:remoteFollowUpAttachmentsUnsupported" });
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("sends an image-only press through the peer's upload", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockResolvedValue({ sequence: 1 });
    const uploadAttachment = fakeUploader();
    const result = await pressSendToPeer({
      target: target(),
      text: "  ",
      images: [pngImage()],
      uploadAttachment: uploadAttachment as never,
      api,
      t,
    });
    expect(result).toMatchObject({ kind: "sent", environmentId: PEER });
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("refuses attachments when the computer offers no upload", async () => {
    const { api, dispatchCommand } = fakeApi();
    await expect(
      pressSendToPeer({ target: target(), text: "hi", images: [pngImage()], api, t }),
    ).resolves.toEqual({ kind: "error", message: "chat:remoteFollowUpAttachmentsUnsupported" });
    expect(dispatchCommand).not.toHaveBeenCalled();
  });

  it("ignores a second press while the first is in flight", async () => {
    const { api, dispatchCommand } = fakeApi();
    let release!: () => void;
    dispatchCommand
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ sequence: 1 });
          }),
      )
      .mockResolvedValue({ sequence: 2 });
    const first = pressSendToPeer({ target: target(), text: "hi", hasAttachments: false, api, t });
    await expect(
      pressSendToPeer({ target: target(), text: "hi", hasAttachments: false, api, t }),
    ).resolves.toEqual({ kind: "ignored" });
    release();
    await expect(first).resolves.toMatchObject({ kind: "sent", environmentId: PEER });
    expect(dispatchCommand.mock.calls.map(([command]) => command.type)).toEqual([
      "thread.create",
      "thread.turn.start",
    ]);
  });

  it("resets the draft to this computer once the chat is sent", async () => {
    const { api, dispatchCommand } = fakeApi();
    dispatchCommand.mockResolvedValue({ sequence: 1 });
    useComposerPeerSelectionStore.setState({ selection: target().selection });
    await expect(
      pressSendToPeer({ target: target(), text: "hi", hasAttachments: false, api, t }),
    ).resolves.toMatchObject({ kind: "sent" });
    expect(useComposerPeerSelectionStore.getState().selection).toBeNull();
  });
});
