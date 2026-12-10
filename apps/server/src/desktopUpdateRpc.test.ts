// Purpose: Ensures resource leases and ordinary clients cannot restart the desktop owner.
// Layer: Server RPC admission tests, including busy and failed idleness reads.
import { Effect } from "effect";
import {
  type DesktopUpdateState,
  ThreadId,
  TurnId,
  type ProviderSession,
  type ServerProviderStatus,
} from "@synara/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { desktopUpdateBridgeAvailable, requestDesktopUpdate } from "./desktopUpdateBridge";
import {
  authorizeRemoteDesktopUpdateSession,
  desktopUpdateAuthorityForSession,
  hasDesktopUpdateThreadWork,
  hasDesktopUpdateProviderWork,
  localConnectionDesktopUpdateAuthority,
  MAINTENANCE_NO_DESKTOP_APP_REASON,
  makeDesktopUpdateRpcHandlers,
  readDesktopUpdateActiveWork,
} from "./desktopUpdateRpc";
import { InsufficientMigrationBackupSpaceError } from "./persistence/MigrationBackup";
import { provideWsConnectionSession } from "./wsConnectionSessions";

vi.mock("./desktopUpdateBridge", () => ({
  desktopUpdateBridgeAvailable: vi.fn(() => true),
  requestDesktopUpdate: vi.fn(async () => ({
    accepted: true,
    status: { supported: true, state: null, busy: false, message: null },
  })),
}));

const asWork = <E>(readBusy: Effect.Effect<boolean, E>) =>
  readBusy.pipe(Effect.map((busy) => ({ busy })));

const ownerSession = {
  role: "owner" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "owner" },
  desktopUpdateAuthority: desktopUpdateAuthorityForSession("owner", "owner"),
};

const idleThread = {
  id: ThreadId.makeUnsafe("idle"),
  deletedAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  session: null,
  latestTurn: null,
};

beforeEach(() => {
  vi.mocked(requestDesktopUpdate)
    .mockReset()
    .mockImplementation(async () => ({
      accepted: true,
      status: { supported: true, state: null, busy: false, message: null },
    }));
  vi.mocked(desktopUpdateBridgeAvailable).mockReturnValue(true);
});

describe("desktop updater RPC authorization", () => {
  it.each([
    { status: "running" as const, activeTurnId: TurnId.makeUnsafe("retained-turn") },
    { status: "closed" as const, activeTurnId: TurnId.makeUnsafe("retained-turn") },
    { status: "closed" as const },
  ])("waits for retained process cleanup (session=$status)", async (retainedState) => {
    const threadId = ThreadId.makeUnsafe("retained-owner");
    let retained: readonly ProviderSession[] = [
      {
        provider: "pi",
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-10-23T00:00:00.000Z",
        updatedAt: "2026-10-23T00:00:00.000Z",
        ...retainedState,
      },
    ];
    const handlers = makeDesktopUpdateRpcHandlers(
      asWork(
        hasDesktopUpdateProviderWork(
          [],
          [],
          () => Effect.succeed(false),
          () => Effect.sync(() => retained),
        ),
      ),
    );
    const install = () =>
      Effect.runPromise(
        provideWsConnectionSession(
          handlers.action({
            action: "install",
            expectedVersion: "1.0.1-remote.1",
            confirmRestart: true,
            restartToken: "received-token",
          }),
          {
            role: "owner",
            attachmentPrincipal: { ownerKind: "session", ownerId: "owner" },
            desktopUpdateAuthority: desktopUpdateAuthorityForSession("owner", "owner"),
          },
        ),
      );
    expect(await install()).toMatchObject({ accepted: false, status: { busy: true } });
    expect(
      vi.mocked(requestDesktopUpdate).mock.calls.some(([request]) => request.action === "install"),
    ).toBe(false);

    retained = [];
    expect(await install()).toMatchObject({ accepted: true, status: { busy: false } });
    expect(
      vi.mocked(requestDesktopUpdate).mock.calls.some(([request]) => request.action === "install"),
    ).toBe(true);
  });

  it("refuses restart when retained process ownership cannot be read", async () => {
    const readBusy = hasDesktopUpdateProviderWork(
      [],
      [],
      () => Effect.succeed(false),
      () => Effect.die(new Error("retained ownership unavailable")),
    );
    const handlers = makeDesktopUpdateRpcHandlers(asWork(readBusy));
    const result = await Effect.runPromise(
      provideWsConnectionSession(
        handlers.action({
          action: "install",
          expectedVersion: "1.0.1-remote.1",
          confirmRestart: true,
          restartToken: "received-token",
        }),
        {
          role: "owner",
          attachmentPrincipal: { ownerKind: "session", ownerId: "owner" },
          desktopUpdateAuthority: desktopUpdateAuthorityForSession("owner", "owner"),
        },
      ),
    );
    expect(result).toMatchObject({ accepted: false, status: { busy: true } });
    expect(
      vi.mocked(requestDesktopUpdate).mock.calls.some(([request]) => request.action === "install"),
    ).toBe(false);
  });

  it("refuses restart for a ready provider whose foreground turn ended but background work is live", async () => {
    const threadId = ThreadId.makeUnsafe("background-owner");
    const readBusy = hasDesktopUpdateProviderWork([{ threadId, status: "ready" }], [threadId], () =>
      Effect.succeed(true),
    );
    const handlers = makeDesktopUpdateRpcHandlers(asWork(readBusy));
    const result = await Effect.runPromise(
      provideWsConnectionSession(
        handlers.action({
          action: "install",
          expectedVersion: "1.0.1-remote.1",
          confirmRestart: true,
          restartToken: "received-token",
        }),
        {
          role: "owner",
          attachmentPrincipal: { ownerKind: "session", ownerId: "owner" },
          desktopUpdateAuthority: desktopUpdateAuthorityForSession("owner", "owner"),
        },
      ),
    );
    expect(result.accepted).toBe(false);
    expect(result.status.busy).toBe(true);
    expect(
      vi.mocked(requestDesktopUpdate).mock.calls.some(([request]) => request.action === "install"),
    ).toBe(false);
  });

  it("keeps background ownership checks through session-list gaps and fails closed if unavailable", async () => {
    const threadId = ThreadId.makeUnsafe("background-owner-gap");
    expect(
      await Effect.runPromise(
        hasDesktopUpdateProviderWork([], [threadId], () => Effect.succeed(true)),
      ),
    ).toBe(true);
    expect(await Effect.runPromise(hasDesktopUpdateProviderWork([], [threadId], undefined))).toBe(
      true,
    );
    expect(
      await Effect.runPromise(
        hasDesktopUpdateProviderWork([], [threadId], () =>
          Effect.die(new Error("ownership unavailable")),
        ),
      ),
    ).toBe(true);
    expect(
      await Effect.runPromise(
        hasDesktopUpdateProviderWork([{ threadId, status: "ready" }], [threadId], () =>
          Effect.succeed(false),
        ),
      ),
    ).toBe(false);
    expect(await Effect.runPromise(hasDesktopUpdateProviderWork([], [], undefined))).toBe(false);
  });

  it("allows a settled chat whose idle provider remains projected as running", () => {
    const settled = {
      deletedAt: null,
      session: { status: "running", activeTurnId: null },
      latestTurn: { state: "completed" },
      pendingInteractions: [{ status: "confirmed" }],
      claudeCacheReview: { status: "failed" },
    } satisfies Parameters<typeof hasDesktopUpdateThreadWork>[0];
    expect(hasDesktopUpdateThreadWork(settled)).toBe(false);
    expect(
      hasDesktopUpdateThreadWork({
        ...settled,
        session: { status: "running", activeTurnId: TurnId.makeUnsafe("active") },
      }),
    ).toBe(true);
    expect(
      hasDesktopUpdateThreadWork({
        ...settled,
        session: { status: "starting", activeTurnId: null },
      }),
    ).toBe(true);
    expect(hasDesktopUpdateThreadWork({ ...settled, latestTurn: { state: "running" } })).toBe(true);
    expect(
      hasDesktopUpdateThreadWork({ ...settled, pendingInteractions: [{ status: "pending" }] }),
    ).toBe(true);
  });
  it("rejects anonymous, ordinary client, and attachment-only sessions before parent IPC", async () => {
    const handlers = makeDesktopUpdateRpcHandlers(asWork(Effect.succeed(false)));
    for (const session of [
      undefined,
      {
        role: "client" as const,
        attachmentPrincipal: {
          ownerKind: "session" as const,
          ownerId: "remote-device:attachment-lease",
        },
      },
      {
        role: "owner" as const,
        attachmentPrincipal: {
          ownerKind: "local-loopback" as const,
          ownerId: "local-loopback" as const,
        },
      },
    ]) {
      const result = await Effect.runPromise(
        provideWsConnectionSession(handlers.status, session).pipe(Effect.exit),
      );
      expect(result._tag).toBe("Failure");
    }
    expect(requestDesktopUpdate).not.toHaveBeenCalled();
  });

  it("admits authenticated owners and approved remote RPC sessions, then revokes remote authority", async () => {
    const handlers = makeDesktopUpdateRpcHandlers(asWork(Effect.succeed(false)));
    const revoke = authorizeRemoteDesktopUpdateSession("paired");
    const remoteAuthority = desktopUpdateAuthorityForSession("paired", "client");
    const session = {
      role: "client" as const,
      attachmentPrincipal: { ownerKind: "session" as const, ownerId: "paired" },
      desktopUpdateAuthority: remoteAuthority,
    };
    expect(
      (await Effect.runPromise(provideWsConnectionSession(handlers.status, session))).supported,
    ).toBe(true);
    expect(
      (
        await Effect.runPromise(
          provideWsConnectionSession(handlers.status, {
            ...session,
            role: "owner",
            desktopUpdateAuthority: desktopUpdateAuthorityForSession("owner", "owner"),
          }),
        )
      ).supported,
    ).toBe(true);
    revoke();
    expect(
      (
        await Effect.runPromise(
          provideWsConnectionSession(handlers.status, session).pipe(Effect.exit),
        )
      )._tag,
    ).toBe("Failure");
  });

  it("admits a peer only with the maintenance authority admission grants", async () => {
    const handlers = makeDesktopUpdateRpcHandlers(asWork(Effect.succeed(false)));
    const peer = {
      role: "peer" as const,
      attachmentPrincipal: { ownerKind: "session" as const, ownerId: "peer-1" },
    };
    expect(desktopUpdateAuthorityForSession("peer-1", "peer")).toBeUndefined();
    const denied = await Effect.runPromise(
      provideWsConnectionSession(handlers.status, {
        ...peer,
        desktopUpdateAuthority: desktopUpdateAuthorityForSession("peer-1", "peer"),
      }).pipe(Effect.exit),
    );
    expect(denied._tag).toBe("Failure");
    expect(requestDesktopUpdate).not.toHaveBeenCalled();
    const authority = desktopUpdateAuthorityForSession("peer-1", "peer", "peer-1");
    expect(authority).toBe("maintenance:peer-1");
    expect(
      (
        await Effect.runPromise(
          provideWsConnectionSession(handlers.status, {
            ...peer,
            desktopUpdateAuthority: authority,
          }),
        )
      ).supported,
    ).toBe(true);
  });

  it.each([Effect.succeed(true), Effect.fail(new Error("idleness unavailable"))])(
    "refuses install when work is active or idleness cannot be verified",
    async (readBusy) => {
      const handlers = makeDesktopUpdateRpcHandlers(asWork(readBusy));
      const result = await Effect.runPromise(
        provideWsConnectionSession(
          handlers.action({
            action: "install",
            expectedVersion: "1.0.1-remote.1",
            confirmRestart: true,
            restartToken: "received-token",
          }),
          {
            role: "owner",
            attachmentPrincipal: { ownerKind: "session", ownerId: "owner" },
            desktopUpdateAuthority: desktopUpdateAuthorityForSession("owner", "owner"),
          },
        ),
      );
      expect(result.accepted).toBe(false);
      expect(result.status.busy).toBe(true);
      expect(
        vi
          .mocked(requestDesktopUpdate)
          .mock.calls.some(([request]) => request.action === "install"),
      ).toBe(false);
    },
  );

  it("rechecks idleness when work starts during the parent status round trip", async () => {
    let busy = false;
    vi.mocked(requestDesktopUpdate).mockImplementationOnce(async () => {
      busy = true;
      return {
        accepted: true,
        status: { supported: true, state: null, busy: false, message: null },
      };
    });
    const handlers = makeDesktopUpdateRpcHandlers(asWork(Effect.sync(() => busy)));
    const result = await Effect.runPromise(
      provideWsConnectionSession(
        handlers.action({
          action: "install",
          expectedVersion: "1.0.1-remote.1",
          confirmRestart: true,
          restartToken: "received-token",
        }),
        {
          role: "owner",
          attachmentPrincipal: { ownerKind: "session", ownerId: "owner" },
          desktopUpdateAuthority: desktopUpdateAuthorityForSession("owner", "owner"),
        },
      ),
    );
    expect(result.accepted).toBe(false);
    expect(result.status.busy).toBe(true);
    expect(
      vi.mocked(requestDesktopUpdate).mock.calls.some(([request]) => request.action === "install"),
    ).toBe(false);
  });

  it("counts active threads and reports the count in status", async () => {
    const running = {
      ...idleThread,
      id: ThreadId.makeUnsafe("running"),
      latestTurn: { state: "running" as const },
    };
    const approval = {
      ...idleThread,
      id: ThreadId.makeUnsafe("approval"),
      hasPendingApprovals: true,
    };
    const work = readDesktopUpdateActiveWork({
      threads: [idleThread, running, approval],
      // A queued turn on an already-active thread is counted once.
      queuedThreadIds: ["running", "queued"],
      hasOtherWork: false,
      providerWork: Effect.succeed(false),
    });
    expect(await Effect.runPromise(work)).toEqual({
      busy: true,
      activeThreadCount: 3,
      activeThreadIds: ["running", "queued", "approval"],
    });
    const status = await Effect.runPromise(
      provideWsConnectionSession(makeDesktopUpdateRpcHandlers(work).status, ownerSession),
    );
    expect(status).toMatchObject({ busy: true, activeThreadCount: 3 });

    const idle = readDesktopUpdateActiveWork({
      threads: [idleThread],
      queuedThreadIds: [],
      hasOtherWork: false,
      providerWork: Effect.succeed(false),
    });
    expect(await Effect.runPromise(idle)).toEqual({
      busy: false,
      activeThreadCount: 0,
      activeThreadIds: [],
    });
  });

  it("read failure reports busy without a count", async () => {
    const handlers = makeDesktopUpdateRpcHandlers(Effect.fail(new Error("read model unavailable")));
    const status = await Effect.runPromise(
      provideWsConnectionSession(handlers.status, ownerSession),
    );
    expect(status.busy).toBe(true);
    expect(status).not.toHaveProperty("activeThreadCount");
  });

  it("lets the desktop window's own loopback connection read its inventory", async () => {
    // The desktop window connects over loopback with its private token and no session ticket.
    // Without an authority this read failed, so the fleet dialog listed this Mac as
    // "Can't update from here" and the downloaded update never installed.
    const handlers = makeDesktopUpdateRpcHandlers(
      Effect.succeed({ busy: false, activeThreadCount: 0 }),
    );
    const localSession = (role: "owner" | "peer", authority: string | undefined) => ({
      role,
      attachmentPrincipal: { ownerKind: "session" as const, ownerId: "local" },
      desktopUpdateAuthority: authority,
    });
    await expect(
      Effect.runPromise(
        provideWsConnectionSession(handlers.inventory, localSession("owner", undefined)),
      ),
    ).rejects.toThrow("Desktop updates require");
    const inventory = await Effect.runPromise(
      provideWsConnectionSession(
        handlers.inventory,
        localSession("owner", localConnectionDesktopUpdateAuthority("owner")),
      ),
    );
    expect(inventory).toMatchObject({ updateCapability: "manual", activeThreadCount: 0 });
    // A local peer connection still needs admission's live maintenance grant.
    expect(localConnectionDesktopUpdateAuthority("peer")).toBeUndefined();
    expect(localConnectionDesktopUpdateAuthority("client")).toBeUndefined();
  });

  it("inventory without bridge", async () => {
    vi.mocked(desktopUpdateBridgeAvailable).mockReturnValue(false);
    const work = Effect.succeed({ busy: false, activeThreadCount: 0 });
    const inventory = await Effect.runPromise(
      provideWsConnectionSession(makeDesktopUpdateRpcHandlers(work).inventory, ownerSession),
    );
    expect(inventory).toMatchObject({
      updateCapability: "none",
      unsupportedReason: MAINTENANCE_NO_DESKTOP_APP_REASON,
      desktopUpdate: null,
      activeThreadCount: 0,
      continuesThreads: false,
      providers: [],
      updating: false,
    });
    expect(requestDesktopUpdate).not.toHaveBeenCalled();
  });

  it.each([
    { setting: Effect.succeed(true), expected: true },
    { setting: Effect.succeed(false), expected: false },
    // A failed settings read falls back to the setting's default.
    { setting: Effect.fail(new Error("settings unavailable")), expected: true },
  ])("inventory continuesThreads follows the restart setting ($expected)", async (row) => {
    const handlers = makeDesktopUpdateRpcHandlers(
      Effect.succeed({ busy: false, activeThreadCount: 0 }),
      Effect.succeed([]),
      undefined,
      undefined,
      row.setting,
    );
    const inventory = await Effect.runPromise(
      provideWsConnectionSession(handlers.inventory, ownerSession),
    );
    expect(inventory.continuesThreads).toBe(row.expected);
  });

  it("inventory counts active threads", async () => {
    const state = {
      enabled: true,
      status: "downloading" as const,
      currentVersion: "1.2.3",
      hostArch: "arm64" as const,
      appArch: "arm64" as const,
      runningUnderArm64Translation: false,
      availableVersion: "1.2.4",
      downloadedVersion: null,
      downloadPercent: 40,
      checkedAt: null,
      message: null,
      errorContext: null,
      canRetry: false,
      installFailureCount: 0,
      flavor: "remote" as const,
      releaseUrl: null,
    };
    vi.mocked(requestDesktopUpdate).mockResolvedValueOnce({
      accepted: true,
      status: { supported: true, state, busy: false, message: null, notAppliedVersion: "1.2.4" },
    });
    const providerStatus = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "0.1.0",
        latestVersion: "0.2.0",
        canUpdate: true,
        updateCommand: "npm install -g @openai/codex@latest",
      },
    } as unknown as ServerProviderStatus;
    const handlers = makeDesktopUpdateRpcHandlers(
      Effect.succeed({ busy: true, activeThreadCount: 2 }),
      Effect.succeed([providerStatus]),
    );
    const inventory = await Effect.runPromise(
      provideWsConnectionSession(handlers.inventory, ownerSession),
    );
    expect(inventory).toMatchObject({
      flavor: "remote",
      appVersion: "1.2.3",
      updateCapability: "desktop-ipc",
      desktopUpdate: state,
      activeThreadCount: 2,
      notAppliedVersion: "1.2.4",
      providers: [{ provider: "codex", latestVersion: "0.2.0", oneClick: true }],
      updating: true,
    });
    expect(inventory).not.toHaveProperty("unsupportedReason");

    // A failed busy read must not look idle to a host waiting for zero active threads.
    const failed = makeDesktopUpdateRpcHandlers(Effect.fail(new Error("read model unavailable")));
    expect(
      (await Effect.runPromise(provideWsConnectionSession(failed.inventory, ownerSession)))
        .activeThreadCount,
    ).toBe(1);
    expect(
      await Effect.runPromise(provideWsConnectionSession(failed.inventory, ownerSession)),
    ).not.toHaveProperty("notAppliedVersion");
  });

  it("refuses a caller from another channel before any updater command", async () => {
    // No bridge state: the server reports its own (production) flavor.
    const handlers = makeDesktopUpdateRpcHandlers(Effect.succeed({ busy: false }));
    const error = await Effect.runPromise(
      Effect.flip(
        provideWsConnectionSession(
          handlers.action({ action: "download", callerFlavor: "remote" }),
          ownerSession,
        ),
      ),
    );
    expect(error).toMatchObject({ _tag: "WsRpcError", code: "flavor_mismatch" });
    expect(vi.mocked(requestDesktopUpdate).mock.calls.map(([request]) => request.action)).toEqual([
      "status",
    ]);

    const same = await Effect.runPromise(
      provideWsConnectionSession(
        handlers.action({ action: "download", callerFlavor: "production" }),
        ownerSession,
      ),
    );
    expect(same).toMatchObject({ accepted: true });
  });

  it("refuses a Stable caller on a Remote host using the host's reported flavor", async () => {
    vi.mocked(requestDesktopUpdate).mockResolvedValueOnce({
      accepted: true,
      status: {
        supported: true,
        state: { flavor: "remote" } as DesktopUpdateState,
        busy: false,
        message: null,
      },
    });
    const handlers = makeDesktopUpdateRpcHandlers(Effect.succeed({ busy: false }));
    const error = await Effect.runPromise(
      Effect.flip(
        provideWsConnectionSession(
          handlers.action({
            action: "install",
            confirmRestart: true,
            expectedVersion: "1.0.1",
            callerFlavor: "production",
          }),
          ownerSession,
        ),
      ),
    );
    expect(error).toMatchObject({ _tag: "WsRpcError", code: "flavor_mismatch" });
    expect(vi.mocked(requestDesktopUpdate).mock.calls.map(([request]) => request.action)).toEqual([
      "status",
    ]);
  });

  it.each(["not_newer", "already_updating"] as const)(
    "surfaces the host's %s refusal as a typed error",
    async (refusal) => {
      vi.mocked(requestDesktopUpdate)
        .mockResolvedValueOnce({
          accepted: true,
          status: { supported: true, state: null, busy: false, message: null },
        })
        .mockResolvedValueOnce({
          accepted: false,
          status: { supported: true, state: null, busy: false, message: "Refused by host." },
          refusal,
        });
      const handlers = makeDesktopUpdateRpcHandlers(Effect.succeed({ busy: false }));
      const error = await Effect.runPromise(
        Effect.flip(
          provideWsConnectionSession(
            handlers.action({ action: "install", confirmRestart: true, expectedVersion: "1.0.0" }),
            ownerSession,
          ),
        ),
      );
      expect(error).toMatchObject({ code: refusal, message: "Refused by host." });
    },
  );

  it("forwards prepare while chats run and never asks for a restart token", async () => {
    const handlers = makeDesktopUpdateRpcHandlers(
      Effect.succeed({ busy: true, activeThreadCount: 2 }),
    );
    const result = await Effect.runPromise(
      provideWsConnectionSession(handlers.action({ action: "prepare" }), ownerSession),
    );
    expect(result.accepted).toBe(true);
    expect(result.restartToken).toBeUndefined();
    expect(vi.mocked(requestDesktopUpdate).mock.calls.map(([request]) => request.action)).toEqual([
      "status",
      "prepare",
    ]);
  });

  describe("install with interruptRunning", () => {
    const install = {
      action: "install" as const,
      expectedVersion: "1.0.1-remote.1",
      confirmRestart: true as const,
      restartToken: "received-token",
    };
    const running = ThreadId.makeUnsafe("running");
    const busyWork = Effect.succeed({
      busy: true,
      activeThreadCount: 1,
      activeThreadIds: [running],
    });

    it("records running chats for resume before the install IPC", async () => {
      const order: string[] = [];
      vi.mocked(requestDesktopUpdate).mockImplementation(async (request) => {
        order.push(request.action);
        return {
          accepted: true,
          status: { supported: true, state: null, busy: false, message: null },
        };
      });
      const prepare = vi.fn((input: { readonly threadIds: ReadonlyArray<ThreadId> }) =>
        Effect.sync(() => {
          order.push("resume");
          return { recordedThreadIds: input.threadIds };
        }),
      );
      const handlers = makeDesktopUpdateRpcHandlers(busyWork, undefined, prepare);
      const result = await Effect.runPromise(
        provideWsConnectionSession(
          handlers.action({ ...install, interruptRunning: true }),
          ownerSession,
        ),
      );
      expect(result).toMatchObject({ accepted: true, interrupted: true, resumable: 1 });
      expect(prepare.mock.calls[0]?.[0].threadIds).toEqual([running]);
      expect(order).toEqual(["status", "resume", "install"]);
    });

    it("refuses while busy without the flag", async () => {
      const prepare = vi.fn(() => Effect.succeed({ recordedThreadIds: [running] }));
      const handlers = makeDesktopUpdateRpcHandlers(busyWork, undefined, prepare);
      const result = await Effect.runPromise(
        provideWsConnectionSession(handlers.action(install), ownerSession),
      );
      expect(result.accepted).toBe(false);
      expect(prepare).not.toHaveBeenCalled();
      expect(
        vi.mocked(requestDesktopUpdate).mock.calls.map(([request]) => request.action),
      ).not.toContain("install");
    });

    it.each([
      ["the record write fails", Effect.succeed(busyWork), true],
      ["the busy read failed", Effect.succeed(Effect.succeed({ busy: true })), false],
    ])("does not install when %s", async (_label, work, prepareCalled) => {
      const prepare = vi.fn(() => Effect.fail(new Error("disk full")));
      const handlers = makeDesktopUpdateRpcHandlers(Effect.flatten(work), undefined, prepare);
      const error = await Effect.runPromise(
        Effect.flip(
          provideWsConnectionSession(
            handlers.action({ ...install, interruptRunning: true }),
            ownerSession,
          ),
        ),
      );
      expect(error).toMatchObject({ _tag: "WsRpcError", code: "resume_prepare_failed" });
      expect(prepare).toHaveBeenCalledTimes(prepareCalled ? 1 : 0);
      expect(
        vi.mocked(requestDesktopUpdate).mock.calls.map(([request]) => request.action),
      ).not.toContain("install");
    });

    it("does not install when the record write outlives its bound", async () => {
      const handlers = makeDesktopUpdateRpcHandlers(busyWork, undefined, () => Effect.never);
      const error = await Effect.runPromise(
        Effect.flip(
          provideWsConnectionSession(
            handlers.action({ ...install, interruptRunning: true }),
            ownerSession,
          ),
        ),
      );
      expect(error).toMatchObject({ code: "resume_prepare_failed" });
      expect(
        vi.mocked(requestDesktopUpdate).mock.calls.map(([request]) => request.action),
      ).not.toContain("install");
    });

    describe("pre-update backup", () => {
      const record = (order: string[]) => {
        vi.mocked(requestDesktopUpdate).mockImplementation(async (request) => {
          order.push(request.action);
          return {
            accepted: true,
            status: { supported: true, state: null, busy: false, message: null },
          };
        });
        return vi.fn((input: { readonly threadIds: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => {
            order.push("resume");
            return { recordedThreadIds: input.threadIds };
          }),
        );
      };

      it("checks space, writes the snapshot, then the resume record, then installs", async () => {
        const order: string[] = [];
        const prepare = record(order);
        const create = vi.fn((version: string) =>
          Effect.sync(() => order.push(`backup:${version}`)),
        );
        const handlers = makeDesktopUpdateRpcHandlers(busyWork, undefined, prepare, {
          preflight: Effect.sync(() => order.push("preflight")),
          create,
        });
        await Effect.runPromise(
          provideWsConnectionSession(
            handlers.action({ ...install, interruptRunning: true }),
            ownerSession,
          ),
        );
        expect(order).toEqual([
          "status",
          "preflight",
          `backup:${install.expectedVersion}`,
          "resume",
          "install",
        ]);
      });

      it("refuses without space before anything is stopped", async () => {
        const order: string[] = [];
        const prepare = record(order);
        const create = vi.fn(() => Effect.void);
        const handlers = makeDesktopUpdateRpcHandlers(busyWork, undefined, prepare, {
          preflight: Effect.fail(new InsufficientMigrationBackupSpaceError(2048, 1024, "/backups")),
          create,
        });
        const error = await Effect.runPromise(
          Effect.flip(
            provideWsConnectionSession(
              handlers.action({ ...install, interruptRunning: true }),
              ownerSession,
            ),
          ),
        );
        expect(error).toMatchObject({ code: "insufficient_backup_space" });
        expect(error.message).toContain("Nothing was stopped.");
        expect(prepare).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(order).toEqual(["status"]);
      });

      it("does not install when the snapshot fails", async () => {
        const order: string[] = [];
        const handlers = makeDesktopUpdateRpcHandlers(
          Effect.succeed({ busy: false, activeThreadCount: 0, activeThreadIds: [] }),
          undefined,
          record(order),
          { preflight: Effect.void, create: () => Effect.fail(new Error("EIO")) },
        );
        const error = await Effect.runPromise(
          Effect.flip(provideWsConnectionSession(handlers.action(install), ownerSession)),
        );
        expect(error).toMatchObject({ code: "pre_update_backup_failed" });
        expect(error.message).toContain("Nothing was stopped.");
        expect(order).not.toContain("install");
      });

      it("never snapshots for prepare", async () => {
        const preflight = vi.fn(() => Effect.void);
        const create = vi.fn(() => Effect.void);
        const handlers = makeDesktopUpdateRpcHandlers(busyWork, undefined, undefined, {
          preflight: Effect.suspend(preflight),
          create,
        });
        await Effect.runPromise(
          provideWsConnectionSession(handlers.action({ action: "prepare" }), ownerSession),
        );
        expect(preflight).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      });
    });

    it("installs without interrupting when idle", async () => {
      const prepare = vi.fn(() => Effect.succeed({ recordedThreadIds: [] }));
      const handlers = makeDesktopUpdateRpcHandlers(
        Effect.succeed({ busy: false, activeThreadCount: 0, activeThreadIds: [] }),
        undefined,
        prepare,
      );
      const result = await Effect.runPromise(
        provideWsConnectionSession(
          handlers.action({ ...install, interruptRunning: true }),
          ownerSession,
        ),
      );
      expect(result).toMatchObject({ accepted: true, interrupted: false, resumable: 0 });
      expect(prepare).not.toHaveBeenCalled();
      expect(
        vi.mocked(requestDesktopUpdate).mock.calls.map(([request]) => request.action),
      ).toContain("install");
    });
  });
});
