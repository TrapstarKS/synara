import {
  EnvironmentId,
  MessageId,
  TurnId,
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
  type ClientOrchestrationCommand,
  type ModelSelection,
} from "@synara/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { renderHook } from "vitest-browser-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useLiveThreadModelSelection } from "./useLiveThreadModelSelection";
import { resetComposerDraftStore } from "../../composerDraftStoreTestFixtures";
import { useStore } from "../../store";
import { makeActivity, makeState, makeThread } from "../../storeTestFixtures";
import { useChatTurnFollowUps } from "./useChatTurnFollowUps";

const mac = EnvironmentId.makeUnsafe("env-mac");
const now = "2026-12-15T18:00:00.000Z";
const source: ModelSelection = { provider: "codex", model: "gpt-5.5", instanceId: "codex" };
const target: ModelSelection = { ...source, instanceId: "codex_mac" };
const thread = makeThread({
  modelSelection: source,
  messages: [
    {
      id: MessageId.makeUnsafe("first"),
      turnId: TurnId.makeUnsafe("first-turn"),
      role: "user",
      text: "first",
      createdAt: now,
      streaming: false,
      source: "native",
    },
  ],
});
const send = {
  text: "keep going",
  dispatchMode: "queue" as const,
  failureMessage: "send failed",
  uncertainMessage: "unknown",
  modelSelection: target,
};

afterEach(() => {
  useStore.setState(useStore.getInitialState(), true);
  resetComposerDraftStore();
  vi.restoreAllMocks();
});

async function mount(
  options: { oldHost?: boolean; missing?: boolean; busy?: boolean; empty?: boolean } = {},
) {
  const commands: ClientOrchestrationCommand[] = [];
  const setThreadError = vi.fn();
  const activeThread = {
    ...thread,
    messages: options.empty ? [] : thread.messages,
    hasPendingApprovals: options.busy === true,
  };
  useStore.setState({ peerStateByEnvironmentId: { [mac]: makeState(activeThread) } });
  const request = vi.fn(async (method: string, params: { command: ClientOrchestrationCommand }) => {
    if (method === WS_METHODS.serverGetComposerCatalog) {
      return {
        ...(options.oldHost ? {} : { supportsAccountHandoff: true }),
        providers: (options.missing ? [source] : [source, target]).map((selection) => ({
          driver: "codex",
          instanceId: selection.instanceId,
          enabled: true,
          status: "ready",
          available: true,
          authStatus: "authenticated",
          checkedAt: now,
        })),
        orchestraMode: false,
      };
    }
    expect(method).toBe(ORCHESTRATION_WS_METHODS.dispatchCommand);
    commands.push(params.command);
    return { sequence: commands.length };
  });
  const input = {
    threadId: thread.id,
    activeThread,
    isServerThread: true,
    setThreadError,
    selectedModel: target.model,
    selectedProvider: target.provider,
    setIsRevertingCheckpoint: vi.fn(),
    computerControlChangeSequence: { current: 0 },
    sendInFlightRef: { current: false },
    environmentApi: { kind: "peer", environmentId: mac, request },
    turnDispatchSettings: { modelSelection: target },
  } as unknown as Parameters<typeof useChatTurnFollowUps>[0];
  const { result } = await renderHook(() => useChatTurnFollowUps(input));
  async function handoffOutcome(success: boolean) {
    await vi.waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({
      type: "thread.meta.update",
      threadId: thread.id,
      providerHandoff: true,
      expectedModelSelection: source,
      modelSelection: target,
    });
    expect(commands[0]).not.toHaveProperty("providerHandoffStopsBackgroundTasks");
    const commandId = commands[0]!.commandId;
    const activity = makeActivity({
      id: "provider-handoff:" + commandId,
      kind: "provider.handoff",
      createdAt: "2099-01-01T00:00:00.000Z",
    });
    // The same id in the local partition must never release the send.
    useStore.setState(makeState({ ...thread, activities: [activity] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(commands).toHaveLength(1);
    const failed = makeActivity({
      id: "provider-handoff-failed:" + commandId,
      kind: "provider.handoff.failed",
      payload: { detail: "sign in again" },
    });
    useStore.setState({
      peerStateByEnvironmentId: {
        [mac]: makeState({
          ...thread,
          modelSelection: success ? target : source,
          activities: [success ? activity : failed],
        }),
      },
    });
  }
  return { ...result.current, commands, request, handoffOutcome, setThreadError };
}

it("sends once after the host confirms the requested account", async () => {
  const peer = await mount();
  const sending = peer.onSendRemoteFollowUp(send);
  await peer.handoffOutcome(true);
  expect(await sending).toBe(true);
  expect(peer.commands).toHaveLength(2);
  expect(peer.commands[1]).toMatchObject({
    type: "thread.turn.start",
    expectedModelSelection: target,
    message: { text: send.text },
    createdAt: "2099-01-01T00:00:00.001Z",
  });
  expect(peer.commands[1]).not.toHaveProperty("providerOptions");
});

it("resumes a stopped chat on the chosen account without granting computer access", async () => {
  const peer = await mount();
  const resuming = peer.onResumeTurn();
  await peer.handoffOutcome(true);
  expect(await resuming).toBe(true);
  expect(peer.commands[1]).toMatchObject({
    type: "thread.turn.resume",
    expectedModelSelection: target,
  });
  expect(peer.commands[1]).not.toHaveProperty("computerControlGeneration");
});

it("keeps the message when the new account fails to start", async () => {
  const peer = await mount();
  const sending = peer.onSendRemoteFollowUp(send);
  await peer.handoffOutcome(false);
  expect(await sending).toBe(false);
  expect(peer.commands).toHaveLength(1);
  expect(peer.setThreadError).toHaveBeenCalledWith(
    thread.id,
    expect.stringContaining("sign in again"),
  );
});

it.each([{ oldHost: true }, { missing: true }, { busy: true }])(
  "never falls back to the old account for %o",
  async (options) => {
    const peer = await mount(options);
    expect(await peer.onSendRemoteFollowUp(send)).toBe(false);
    expect(peer.commands).toHaveLength(0);
    expect(peer.setThreadError).toHaveBeenCalledWith(thread.id, expect.any(String));
  },
);

it("leaves an earlier queued message on the thread's account", async () => {
  const peer = await mount();
  const { text, dispatchMode, failureMessage, uncertainMessage } = send;
  const queued = { text, dispatchMode, failureMessage, uncertainMessage };
  expect(await peer.onSendRemoteFollowUp(queued)).toBe(true);
  expect(peer.request).toHaveBeenCalledTimes(1);
  expect(peer.commands[0]?.type).toBe("thread.turn.start");
  expect(peer.commands[0]).not.toHaveProperty("modelSelection");
  expect(peer.commands[0]).not.toHaveProperty("expectedModelSelection");
});

it("edits on the new account only after the switch completes", async () => {
  const peer = await mount();
  const editing = peer.onEditUserMessage(thread.messages[0]!.id, "correction");
  await peer.handoffOutcome(true);
  expect(await editing).toBe(true);
  expect(peer.commands[1]).toMatchObject({
    type: "thread.message.edit-and-resend",
    expectedModelSelection: target,
  });
});

it("uses the picked account on a first turn without a handoff", async () => {
  const peer = await mount({ empty: true });
  expect(await peer.onSendRemoteFollowUp(send)).toBe(true);
  expect(peer.commands).toHaveLength(1);
  expect(peer.commands[0]).toMatchObject({
    type: "thread.turn.start",
    modelSelection: target,
    expectedModelSelection: source,
  });
});

it("sends on the same account without starting another session", async () => {
  const peer = await mount();
  const picked = { ...source, model: "another-model" };
  expect(await peer.onSendRemoteFollowUp({ ...send, modelSelection: picked })).toBe(true);
  expect(peer.request).toHaveBeenCalledTimes(1);
  expect(peer.commands[0]).toMatchObject({
    type: "thread.turn.start",
    expectedModelSelection: source,
  });
});

it.each(["codex", "codex_third"])(
  "updates a host draft on %s only if it followed the previous session",
  async (account) => {
    const draft = { ...source, instanceId: account };
    const readDraft = () => useComposerDraftStore.getState().draftsByThreadId[thread.id];
    useComposerDraftStore.getState().setModelSelection(thread.id, draft);
    const input = {
      threadId: thread.id,
      serverModelSelection: source,
      sessionInstanceId: source.instanceId,
      composerModelSelection: draft,
    };
    const hook = await renderHook(
      (props?: typeof input) => useLiveThreadModelSelection(props ?? input),
      { initialProps: input },
    );
    await hook.rerender({ ...input, serverModelSelection: target });
    expect(readDraft()?.activeProvider).toBe(account);
    await hook.rerender({
      ...input,
      serverModelSelection: target,
      sessionInstanceId: target.instanceId,
    });
    expect(readDraft()?.activeProvider).toBe(account === "codex" ? target.instanceId : account);
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBeNull();
  },
);
