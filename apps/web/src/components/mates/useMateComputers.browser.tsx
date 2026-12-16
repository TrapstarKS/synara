import {
  DEFAULT_MATE_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  WS_CHANNELS,
  type MateStreamEvent,
} from "@synara/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { renderHook } from "vitest-browser-react";

import type { WorkspaceSession } from "~/lib/hosts/workspaceSessions";
import type { PeerEnvironment } from "~/lib/peers/environmentRegistry";
import { makeMate } from "~/mates/matesTestFixtures";
import { sidebarMateLayout } from "~/mates/remoteMates.logic";
import { useMateComputers } from "~/mates/useMateComputers";

const peerApi = vi.hoisted(() => ({
  retain: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock("~/lib/peers/environmentApi", async (original) => ({
  ...(await original<typeof import("~/lib/peers/environmentApi")>()),
  getSharedPeerEnvironmentApi: () => peerApi,
}));

afterEach(() => {
  vi.restoreAllMocks();
  peerApi.retain.mockReset();
  peerApi.subscribe.mockReset();
});

it("uses one live Mates stream per paired computer and retires it when a workspace takes over", async () => {
  const id = EnvironmentId.makeUnsafe("mac-a");
  const peer: PeerEnvironment = {
    ref: { environmentId: id },
    peerId: "paired-mac",
    name: "Mac",
    state: "online",
    route: "tailnet",
    lastSeenAt: null,
    os: "darwin",
  };
  const mate = makeMate();
  const snapshot: MateStreamEvent = {
    type: "snapshot",
    snapshot: { mates: [mate], tasks: [], settings: DEFAULT_MATE_SETTINGS, delegations: [] },
  };
  const release = vi.fn();
  const stop = vi.fn();
  peerApi.retain.mockReturnValue(release);
  peerApi.subscribe.mockReturnValue(stop);
  type Props = { enabled: boolean; sessions: WorkspaceSession[] };
  const initialProps: Props = { enabled: false, sessions: [] };
  const hook = await renderHook(
    (props: Props = initialProps) =>
      useMateComputers({
        ...props,
        peers: [{ ...peer }],
        connections: { [id]: "online" },
        partitions: undefined,
      }),
    { initialProps },
  );
  try {
    expect(peerApi.subscribe).not.toHaveBeenCalled();
    await hook.rerender({ enabled: true, sessions: [] });
    const [channel, emit] = peerApi.subscribe.mock.calls[0]!;
    expect(channel).toBe(WS_CHANNELS.matesEvent);
    emit({ data: snapshot });
    await vi.waitFor(() =>
      expect(hook.result.current[0]?.summary?.mates?.[0]?.id).toEqual(mate.id),
    );
    emit({ data: { type: "mate-upserted", mate: { ...mate, status: "waiting" } } });
    await vi.waitFor(() =>
      expect(hook.result.current[0]?.summary?.mates?.[0]?.status).toBe("waiting"),
    );
    const created = makeMate({
      id: ProjectId.makeUnsafe("new"),
      threadId: ThreadId.makeUnsafe("new-chat"),
    });
    emit({ data: { type: "mate-upserted", mate: created } });
    await vi.waitFor(() =>
      expect(
        sidebarMateLayout([mate], hook.result.current).order.map((entry) => [
          entry.where,
          entry.mate.threadId,
        ]),
      ).toContainEqual(["remote", created.threadId]),
    );
    emit({ data: { type: "mate-removed", mateId: created.id } });
    await vi.waitFor(() => expect(hook.result.current[0]?.summary?.mates).toHaveLength(1));
    expect(peerApi.subscribe).toHaveBeenCalledOnce();
    const selected = sidebarMateLayout([], hook.result.current).computers[0]!;
    const session: WorkspaceSession = {
      host: {
        hostId: "workspace-a",
        hostName: peer.name,
        wsPath: "/ws/remote/workspace-a",
        executionScope: {
          accountAuthority: "example.test",
          channel: "stable",
          environmentId: id,
          organizationId: "org",
          userId: "user",
        },
      },
      summary: {
        projects: [],
        threads: [],
        path: "/mates",
        state: "open",
        mates: hook.result.current[0]?.summary?.mates ?? [],
      },
    };
    await hook.rerender({ enabled: true, sessions: [session] });
    expect(hook.result.current).toEqual([session]);
    const layout = sidebarMateLayout([], hook.result.current, selected);
    expect(layout.scope).toBe(selected.scope);
    expect(layout.order[0]?.mate.id).toBe(mate.id);
    expect(stop).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    emit({ data: snapshot });
    await hook.rerender({ enabled: true, sessions: [{ ...session, error: "connection failed" }] });
    expect(hook.result.current).toEqual([]);
    expect(peerApi.subscribe).toHaveBeenCalledTimes(2);
    const [, reconnected, options] = peerApi.subscribe.mock.calls[1]!;
    reconnected({ data: snapshot });
    await vi.waitFor(() => expect(hook.result.current).toHaveLength(1));
    options.onAccessError();
    reconnected({ data: { type: "mate-upserted", mate } });
    await vi.waitFor(() => expect(hook.result.current).toEqual([]));
  } finally {
    await hook.unmount();
  }
  expect(stop).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(2);
});
