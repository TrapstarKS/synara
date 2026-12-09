import {
  CommandId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  type ClientOrchestrationCommand,
  type NativeApi,
} from "@synara/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const executionContext = vi.hoisted(() => ({ environmentId: undefined as string | undefined }));
const localTransport = vi.hoisted(() => ({
  request: vi.fn(),
  subscribe: vi.fn(),
  onStateChange: vi.fn(),
}));
const localNativeApi = vi.hoisted(() => ({ marker: "local-native-api" }));

vi.mock("../hosts/executionContext", () => ({
  readExecutionContext: () =>
    executionContext.environmentId
      ? { execution: { environmentId: executionContext.environmentId } }
      : undefined,
}));
vi.mock("../hosts/connectionClients", () => ({
  getConnectionClients: () => ({ controller: localTransport, execution: localTransport }),
}));
vi.mock("../../nativeApi", () => ({ readNativeApi: () => localNativeApi }));
vi.mock("../../wsTransport", () => ({
  WsTransport: vi.fn(),
  rawSocketUrl: () => "ws://127.0.0.1:58091/ws?client=test",
}));

import {
  EnvironmentApiProvider,
  resolvesToLocalEnvironment,
  useEnvironmentApi,
} from "./EnvironmentApiProvider";
import {
  LOCAL_ENVIRONMENT_API,
  createPeerEnvironmentApi,
  peerEnvironmentSocketUrl,
  readEnvironmentComposerTurnApi,
  readEnvironmentDispatchCommand,
  type EnvironmentApi,
  type EnvironmentTransport,
} from "./environmentApi";
import { registerLocalEnvironment, resetEnvironmentRegistry } from "./environmentRegistry";

const LOCAL = EnvironmentId.makeUnsafe("env-local");
const PEER = EnvironmentId.makeUnsafe("env-peer/a");

function fakeTransport() {
  const transport = {
    request: vi.fn(async () => "peer-result"),
    subscribe: vi.fn(() => () => undefined),
    onStateChange: vi.fn(() => () => undefined),
    getState: vi.fn(() => "open" as const),
    dispose: vi.fn(async () => undefined),
  } satisfies Record<keyof EnvironmentTransport, unknown>;
  // The mocks resolve fixed values; the generic transport signatures are not modelled.
  return transport as typeof transport & EnvironmentTransport;
}

function captureApi(element: (probe: React.ReactNode) => React.ReactNode): EnvironmentApi {
  let captured: EnvironmentApi | undefined;
  function Probe() {
    captured = useEnvironmentApi();
    return null;
  }
  renderToStaticMarkup(element(<Probe />));
  if (!captured) throw new Error("probe did not render");
  return captured;
}

beforeEach(() => {
  executionContext.environmentId = undefined;
  resetEnvironmentRegistry();
  localTransport.request.mockReset();
  localTransport.subscribe.mockReset();
  localTransport.onStateChange.mockReset();
});

afterEach(() => {
  resetEnvironmentRegistry();
  vi.restoreAllMocks();
});

describe("peerEnvironmentSocketUrl", () => {
  it("targets the relay on the window's own server and keeps its query", () => {
    expect(peerEnvironmentSocketUrl(PEER, "ws://127.0.0.1:58091/ws?client=test#x")).toBe(
      "ws://127.0.0.1:58091/peers/env-peer%2Fa/ws?client=test",
    );
  });

  it("uses the window socket URL by default", () => {
    expect(peerEnvironmentSocketUrl(PEER)).toBe(
      "ws://127.0.0.1:58091/peers/env-peer%2Fa/ws?client=test",
    );
  });
});

describe("createPeerEnvironmentApi", () => {
  it("opens the transport lazily and only once", async () => {
    const transport = fakeTransport();
    const create = vi.fn(() => transport);
    const api = createPeerEnvironmentApi(PEER, create);
    expect(create).not.toHaveBeenCalled();

    await expect(api.request("server.getEnvironment")).resolves.toBe("peer-result");
    api.onStateChange(() => undefined);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(PEER);
    expect(transport.request).toHaveBeenCalledWith("server.getEnvironment");
    expect(api.readNativeApi()).toBeUndefined();
  });

  it("disposes on the last release and reopens on the next use", async () => {
    const first = fakeTransport();
    const second = fakeTransport();
    const create = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const api = createPeerEnvironmentApi(PEER, create);

    const releaseA = api.retain();
    const releaseB = api.retain();
    await api.request("a");
    releaseA();
    releaseA();
    expect(first.dispose).not.toHaveBeenCalled();
    releaseB();
    expect(first.dispose).toHaveBeenCalledTimes(1);

    await api.request("b");
    expect(second.request).toHaveBeenCalledWith("b");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("releasing an unused handle creates nothing", () => {
    const create = vi.fn(fakeTransport);
    createPeerEnvironmentApi(PEER, create).retain()();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("EnvironmentApiProvider", () => {
  it("leaves the current API in place outside any provider", async () => {
    const api = captureApi((probe) => probe);
    expect(api).toBe(LOCAL_ENVIRONMENT_API);
    expect(api.readNativeApi()).toBe(localNativeApi);
    localTransport.request.mockResolvedValue("local-result");
    await expect(api.request("server.getEnvironment")).resolves.toBe("local-result");
  });

  it("routes calls inside a peer provider to the relay transport", async () => {
    registerLocalEnvironment(LOCAL);
    const transport = fakeTransport();
    const create = vi.fn(() => transport);
    const api = captureApi((probe) => (
      <EnvironmentApiProvider environmentId={PEER} createTransport={create}>
        {probe}
      </EnvironmentApiProvider>
    ));

    expect(api.kind).toBe("peer");
    expect(api.environmentId).toBe(PEER);
    await api.request("orchestration.getSnapshot", { a: 1 });
    expect(transport.request).toHaveBeenCalledWith("orchestration.getSnapshot", { a: 1 });
    expect(localTransport.request).not.toHaveBeenCalled();
  });

  it("keeps the current API for the local environment", () => {
    executionContext.environmentId = LOCAL;
    const create = vi.fn(fakeTransport);
    for (const environmentId of [LOCAL, null, undefined]) {
      const api = captureApi((probe) => (
        <EnvironmentApiProvider environmentId={environmentId} createTransport={create}>
          {probe}
        </EnvironmentApiProvider>
      ));
      expect(api).toBe(LOCAL_ENVIRONMENT_API);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("resolves local from the registry or the frozen execution id", () => {
    expect(resolvesToLocalEnvironment(LOCAL, LOCAL)).toBe(true);
    expect(resolvesToLocalEnvironment(null, null)).toBe(true);
    expect(resolvesToLocalEnvironment(PEER, LOCAL)).toBe(false);
    expect(resolvesToLocalEnvironment(LOCAL, null)).toBe(false);
    executionContext.environmentId = LOCAL;
    expect(resolvesToLocalEnvironment(LOCAL, null)).toBe(true);
    expect(resolvesToLocalEnvironment(PEER, null)).toBe(false);
  });

  it("restores the outer API after a nested peer provider", () => {
    const outer: EnvironmentApi[] = [];
    function Outer() {
      outer.push(useEnvironmentApi());
      return null;
    }
    renderToStaticMarkup(
      <>
        <EnvironmentApiProvider environmentId={PEER} createTransport={fakeTransport}>
          {null}
        </EnvironmentApiProvider>
        <Outer />
      </>,
    );
    expect(outer).toEqual([LOCAL_ENVIRONMENT_API]);
  });
});

describe("readEnvironmentDispatchCommand", () => {
  const interrupt: ClientOrchestrationCommand = {
    type: "thread.turn.interrupt",
    requestedBy: "user",
    commandId: CommandId.makeUnsafe("cmd-interrupt"),
    threadId: ThreadId.makeUnsafe("thread-peer"),
    createdAt: "2026-12-09T00:00:00.000Z",
  };

  it("sends a peer command once over the peer relay, never the window's API", async () => {
    const transport = fakeTransport();
    transport.request.mockResolvedValueOnce({ sequence: 7 } as never);
    const dispatch = readEnvironmentDispatchCommand(
      createPeerEnvironmentApi(PEER, () => transport),
    );
    expect(dispatch).not.toBeNull();
    await expect(dispatch!(interrupt)).resolves.toEqual({ sequence: 7 });
    expect(transport.request).toHaveBeenCalledTimes(1);
    expect(transport.request).toHaveBeenCalledWith(ORCHESTRATION_WS_METHODS.dispatchCommand, {
      command: interrupt,
    });
    expect(localTransport.request).not.toHaveBeenCalled();
  });

  it("surfaces a peer transport failure without sending again", async () => {
    const transport = fakeTransport();
    transport.request.mockRejectedValueOnce(new Error("relay closed"));
    const dispatch = readEnvironmentDispatchCommand(
      createPeerEnvironmentApi(PEER, () => transport),
    );
    await expect(dispatch!(interrupt)).rejects.toThrow("relay closed");
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it("uses the window's NativeApi for local and is null until it exists", async () => {
    const dispatchCommand = vi.fn(async () => ({ sequence: 3 }));
    const local: EnvironmentApi = {
      ...LOCAL_ENVIRONMENT_API,
      readNativeApi: () => ({ orchestration: { dispatchCommand } }) as unknown as NativeApi,
    };
    await expect(readEnvironmentDispatchCommand(local)!(interrupt)).resolves.toEqual({
      sequence: 3,
    });
    expect(dispatchCommand).toHaveBeenCalledWith(interrupt);
    expect(
      readEnvironmentDispatchCommand({ ...LOCAL_ENVIRONMENT_API, readNativeApi: () => undefined }),
    ).toBeNull();
  });
});

describe("readEnvironmentComposerTurnApi", () => {
  const turnStart = {
    type: "thread.turn.start",
    commandId: CommandId.makeUnsafe("cmd-turn"),
    threadId: ThreadId.makeUnsafe("thread-peer"),
    message: {
      messageId: MessageId.makeUnsafe("msg-turn"),
      role: "user",
      text: "hello",
      attachments: [],
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt: "2026-12-09T00:00:00.000Z",
  } as const satisfies ClientOrchestrationCommand;

  it("sends and settles a peer turn over the peer relay only", async () => {
    const transport = fakeTransport();
    transport.request
      .mockResolvedValueOnce({ sequence: 4 } as never)
      .mockResolvedValueOnce({ status: "accepted", sequence: 4 } as never);
    const turnApi = readEnvironmentComposerTurnApi(createPeerEnvironmentApi(PEER, () => transport));
    await expect(turnApi!.orchestration.dispatchCommand(turnStart)).resolves.toEqual({
      sequence: 4,
    });
    await expect(
      turnApi!.orchestration.settleTurnDispatch!({ command: turnStart }),
    ).resolves.toEqual({ status: "accepted", sequence: 4 });
    expect(transport.request.mock.calls).toEqual([
      [ORCHESTRATION_WS_METHODS.dispatchCommand, { command: turnStart }],
      [ORCHESTRATION_WS_METHODS.settleTurnDispatch, { command: turnStart }],
    ]);
    expect(localTransport.request).not.toHaveBeenCalled();
  });

  it("is the window's NativeApi for local and null until it exists", () => {
    expect(readEnvironmentComposerTurnApi(LOCAL_ENVIRONMENT_API)).toBe(localNativeApi);
    expect(
      readEnvironmentComposerTurnApi({ ...LOCAL_ENVIRONMENT_API, readNativeApi: () => undefined }),
    ).toBeNull();
  });
});
