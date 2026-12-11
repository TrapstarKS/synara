import { WS_CHANNELS, WS_METHODS } from "@synara/contracts";
import { PEER_WS_METHOD_ACCESS } from "@synara/shared/peerSessionPolicy";
import { describe, expect, it, vi } from "vitest";

import type { EnvironmentApi } from "./environmentApi";
import {
  PEER_HUB_READ_METHODS,
  PROJECT_AGENT_WS_METHODS,
  createPeerProjectAgentApi,
  readEnvironmentProjectAgentApi,
} from "./peerProjectAgentApi";

function fakePeer() {
  const request = vi.fn(async (_method: string, _input?: unknown) => ({}));
  const listeners = new Map<string, (message: { data: unknown }) => void>();
  const subscribe = vi.fn((channel: string, listener: (message: { data: unknown }) => void) => {
    listeners.set(channel, listener);
    return () => listeners.delete(channel);
  });
  const environment = {
    kind: "peer",
    environmentId: "env-mac",
    readNativeApi: () => undefined,
    request,
    subscribe,
    onStateChange: vi.fn(),
  } as unknown as EnvironmentApi;
  return { environment, request, subscribe, listeners };
}

describe("peer Hub API", () => {
  it("reads a paired computer's Hub through its relay with the same wire methods", async () => {
    const { environment, request } = fakePeer();
    const api = createPeerProjectAgentApi(environment);
    await api.getOverview({ projectId: "hub-1" as never });
    await api.listTasks({ projectId: "hub-1" as never, includeArchived: true });
    await api.listSummaries();
    expect(request.mock.calls).toEqual([
      [WS_METHODS.projectAgentGetOverview, { projectId: "hub-1" }],
      [WS_METHODS.projectAgentListTasks, { projectId: "hub-1", includeArchived: true }],
      [WS_METHODS.projectAgentListSummaries, {}],
    ]);
  });

  it("covers every Hub read the owner's server allows a paired computer", () => {
    const wsKeyByName: Record<string, string> = Object.fromEntries(
      Object.entries(PROJECT_AGENT_WS_METHODS),
    );
    for (const name of PEER_HUB_READ_METHODS) {
      const method = wsKeyByName[name];
      expect(method, name).toBeDefined();
      const key = Object.entries(WS_METHODS).find(([, value]) => value === method)?.[0];
      expect(PEER_WS_METHOD_ACCESS[key as keyof typeof PEER_WS_METHOD_ACCESS], name).toBe("allow");
    }
  });

  it("starts the Hub event stream with a request and delivers events from its channel", async () => {
    const { environment, request, listeners } = fakePeer();
    const api = createPeerProjectAgentApi(environment);
    await api.subscribe({ projectId: "hub-1" as never });
    expect(request).toHaveBeenCalledWith(WS_METHODS.subscribeProjectAgentEvents, {
      projectId: "hub-1",
    });
    const received: unknown[] = [];
    const stop = api.onEvent((event) => received.push(event));
    listeners.get(WS_CHANNELS.projectAgentEvent)?.({ data: { type: "snapshot" } });
    expect(received).toEqual([{ type: "snapshot" }]);
    stop();
    expect(listeners.has(WS_CHANNELS.projectAgentEvent)).toBe(false);
  });

  it("keeps one stable API per paired computer and uses the NativeApi for this one", () => {
    const { environment } = fakePeer();
    expect(readEnvironmentProjectAgentApi(environment)).toBe(
      readEnvironmentProjectAgentApi(environment),
    );
    const projectAgent = {} as never;
    const local = {
      kind: "local",
      environmentId: null,
      readNativeApi: () => ({ projectAgent }),
    } as unknown as EnvironmentApi;
    expect(readEnvironmentProjectAgentApi(local)).toBe(projectAgent);
  });
});
