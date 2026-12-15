import {
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
  type WsPeerActor,
  WsRpcError,
} from "@synara/contracts";
import { Deferred, Effect, Exit, Fiber, Layer, Logger, Schema } from "effect";
import { Headers } from "effect/unstable/http";
import { Rpc } from "effect/unstable/rpc";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";

import { classifyWsRequest } from "@synara/shared/wsRequestClass";

import {
  makeWsRequestAdmission,
  PEER_METHOD_DENIED,
  PeerMaintenanceGrants,
  WS_REQUEST_REJECTION_LOG_INTERVAL_MS,
  WsRequestAdmissionMiddleware,
  wsRequestAdmissionMiddlewareLayer,
} from "./wsRequestAdmission";
import { CurrentDesktopUpdateAuthority } from "./desktopUpdateRpc";
import { makeMaintenanceRelayGuard, PeerMaintenanceRelayGuard } from "./maintenanceAudit";
import {
  WS_CONNECTION_SESSION_HEADER,
  WsConnectionSessions,
  type WsSessionRole,
} from "./wsConnectionSessions";

const runAdmitted = (
  role: WsSessionRole,
  method: string,
  stream: boolean,
  peer: {
    readonly peerId?: string;
    readonly peerActor?: WsPeerActor;
    readonly grantedPeerIds?: readonly string[];
  } = {},
  payload: unknown = {},
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const middleware = yield* WsRequestAdmissionMiddleware;
      const rpc = stream
        ? Rpc.make(method, { success: Schema.String, error: WsRpcError, stream: true })
        : Rpc.make(method, { success: Schema.String });
      return yield* middleware(
        Effect.gen(function* () {
          const authority = yield* CurrentDesktopUpdateAuthority;
          return authority ? `handled:${authority}` : "handled";
        }) as never,
        {
          clientId: 1,
          requestId: 1n as never,
          rpc,
          payload,
          headers: Headers.fromInput({ [WS_CONNECTION_SESSION_HEADER]: "session" }),
        } as never,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        wsRequestAdmissionMiddlewareLayer.pipe(
          Layer.provide(
            Layer.succeed(WsConnectionSessions, {
              register: () => Effect.succeed("session"),
              lookup: (key) =>
                key === "session"
                  ? {
                      role,
                      attachmentPrincipal: { ownerKind: "session", ownerId: "peer-test" },
                      ...(peer.peerId ? { peerId: peer.peerId } : {}),
                      peerActor: peer.peerActor,
                    }
                  : undefined,
              onClose: () => true,
            }),
          ),
        ),
      ),
      Effect.provideService(PeerMaintenanceGrants, (peerId) =>
        Effect.succeed(peer.grantedPeerIds?.includes(peerId) === true),
      ),
      Effect.provideService(
        PeerMaintenanceRelayGuard,
        makeMaintenanceRelayGuard({ audit: () => Effect.void }),
      ),
    ),
  );

describe("WsRequestAdmission", () => {
  it("keeps lightweight shell reads out of the expensive lane", () => {
    expect(classifyWsRequest(ORCHESTRATION_WS_METHODS.getShellSnapshot)).toBe("standard");
    expect(classifyWsRequest(ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot)).toBe(
      "expensive-read",
    );
    expect(classifyWsRequest(ORCHESTRATION_WS_METHODS.getTurnDiff)).toBe("expensive-read");
    expect(classifyWsRequest(ORCHESTRATION_WS_METHODS.repairState)).toBe("expensive-read");
    expect(classifyWsRequest(WS_METHODS.serverPrewarmVoice)).toBe("expensive-read");
    expect(classifyWsRequest(WS_METHODS.projectsResolveWorkspaceFileReferences)).toBe(
      "expensive-read",
    );
    expect(classifyWsRequest(WS_METHODS.terminalAckOutput)).toBe("terminal");
    expect(classifyWsRequest(WS_METHODS.terminalWrite)).toBe("terminal");
    expect(classifyWsRequest(WS_METHODS.serverGetRuntimeStatus)).toBe("control");
  });

  it("reserves independent capacity for control traffic during an expensive-read flood", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const admission = yield* makeWsRequestAdmission;
        const first = yield* admission.acquire(1, ORCHESTRATION_WS_METHODS.getSnapshot);
        const second = yield* admission.acquire(1, WS_METHODS.statsGetProfileStats);
        const rejected = yield* admission
          .acquire(1, WS_METHODS.gitReadWorkingTreeDiff)
          .pipe(Effect.exit);

        expect(rejected._tag).toBe("Failure");
        if (rejected._tag === "Failure") {
          expect(String(rejected.cause)).toContain("RPC_EXPENSIVE_READ_CAPACITY_EXCEEDED");
        }

        const control = yield* admission.acquire(1, ORCHESTRATION_WS_METHODS.dispatchCommand);
        expect(control.requestClass).toBe("control");
        yield* admission.release(first);
        yield* admission.release(first);
        yield* admission.release(second);
        yield* admission.release(control);
        expect(yield* admission.snapshot).toMatchObject({
          active: 0,
          admittedTotal: 3,
          releasedTotal: 3,
          rejectedTotal: 1,
        });
      }),
    );
  });

  it("keeps client budgets independent and releases failed work exactly once", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const admission = yield* makeWsRequestAdmission;
        const clientOne = yield* admission.acquire(1, ORCHESTRATION_WS_METHODS.getSnapshot);
        const clientTwo = yield* admission.acquire(2, ORCHESTRATION_WS_METHODS.getSnapshot);

        const failed = yield* admission
          .guard(1, WS_METHODS.gitStatus, Effect.fail("expected"))
          .pipe(Effect.exit);
        expect(failed._tag).toBe("Failure");

        yield* admission.release(clientOne);
        yield* admission.release(clientTwo);
        expect(yield* admission.snapshot).toMatchObject({
          clients: 0,
          active: 0,
          admittedTotal: 3,
          releasedTotal: 3,
        });
      }),
    );
  });

  it("logs what holds a saturated class, at most once per client and class per interval", async () => {
    const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
    const logger = Logger.make(({ logLevel, message }) => logs.push({ level: logLevel, message }));
    await Effect.runPromise(
      Effect.gen(function* () {
        const admission = yield* makeWsRequestAdmission;
        yield* admission.acquire(1, ORCHESTRATION_WS_METHODS.getSnapshot);
        yield* TestClock.adjust("1500 millis");
        yield* admission.acquire(1, WS_METHODS.statsGetProfileStats);
        yield* TestClock.adjust("500 millis");
        for (let attempt = 0; attempt < 3; attempt += 1) {
          yield* admission.acquire(1, WS_METHODS.gitStatus).pipe(Effect.exit);
        }

        expect(logs).toEqual([
          {
            level: "Warn",
            message: [
              "WebSocket request rejected: class capacity in use",
              {
                clientId: 1,
                method: WS_METHODS.gitStatus,
                requestClass: "expensive-read",
                limit: 2,
                heldBy: [
                  { method: ORCHESTRATION_WS_METHODS.getSnapshot, heldForMs: 2000 },
                  { method: WS_METHODS.statsGetProfileStats, heldForMs: 500 },
                ],
                suppressedSinceLastLog: 0,
              },
            ],
          },
        ]);

        // Another client's lane is its own and is reported on its own.
        yield* admission.acquire(2, ORCHESTRATION_WS_METHODS.getSnapshot);
        yield* admission.acquire(2, ORCHESTRATION_WS_METHODS.getSnapshot);
        yield* admission.acquire(2, WS_METHODS.gitStatus).pipe(Effect.exit);
        expect(logs).toHaveLength(2);

        // After the interval the next rejection logs again with the skipped count.
        yield* TestClock.adjust(WS_REQUEST_REJECTION_LOG_INTERVAL_MS);
        yield* admission.acquire(1, WS_METHODS.gitStatus).pipe(Effect.exit);
        expect(logs).toHaveLength(3);
        expect(logs[2]?.message).toEqual([
          "WebSocket request rejected: class capacity in use",
          expect.objectContaining({ clientId: 1, suppressedSinceLastLog: 2 }),
        ]);
        expect((yield* admission.snapshot).rejectedTotal).toBe(5);
      }).pipe(
        Effect.provide(
          Layer.merge(Logger.layer([logger], { mergeWithExisting: false }), TestClock.layer()),
        ),
        Effect.scoped,
      ),
    );
  });

  it("releases an interrupted request lease exactly once", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const admission = yield* makeWsRequestAdmission;
        const started = yield* Deferred.make<void>();
        const fiber = yield* admission
          .guard(
            1,
            ORCHESTRATION_WS_METHODS.getSnapshot,
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(started);
        expect(yield* admission.snapshot).toMatchObject({ active: 1, releasedTotal: 0 });
        yield* Fiber.interrupt(fiber);
        expect(yield* admission.snapshot).toMatchObject({
          active: 0,
          admittedTotal: 1,
          releasedTotal: 1,
        });
      }),
    );
  });

  describe("peer method admission", () => {
    const cases = [
      ["ws unary", WS_METHODS.projectsWriteFile, WS_METHODS.projectsReadFile, false],
      ["ws stream", WS_METHODS.subscribeProjectDevServerEvents, WS_METHODS.gitStatus, true],
      [
        "orchestration unary",
        ORCHESTRATION_WS_METHODS.importThread,
        ORCHESTRATION_WS_METHODS.getShellSnapshot,
        false,
      ],
      [
        "orchestration stream",
        ORCHESTRATION_WS_METHODS.replayEvents,
        ORCHESTRATION_WS_METHODS.subscribeThread,
        true,
      ],
    ] as const;

    it.each(cases)(
      "%s: refuses a denied method and admits an allowed one",
      async (_, denied, allowed, stream) => {
        const refused = await runAdmitted("peer", denied, stream);
        expect(Exit.isFailure(refused)).toBe(true);
        expect(JSON.stringify(refused)).toContain(PEER_METHOD_DENIED);
        const admitted = await runAdmitted("peer", allowed, stream);
        expect(admitted).toEqual(Exit.succeed("handled"));
      },
    );

    it("allows composer predictions only for a peer's attested human window", async () => {
      const method = WS_METHODS.serverGenerateComposerPrediction;
      const payload = { threadId: "thread", expectedTurnId: "turn", peerActor: "human" };
      for (const peer of [{}, { peerActor: "agent" }] as const) {
        const refused = await runAdmitted("peer", method, false, peer, payload);
        expect(Exit.isFailure(refused)).toBe(true);
        expect(JSON.stringify(refused)).toContain(PEER_METHOD_DENIED);
      }
      const admitted = await runAdmitted("peer", method, false, { peerActor: "human" });
      expect(admitted).toEqual(Exit.succeed("handled"));
    });

    const maintenanceMethods = [
      WS_METHODS.serverGetMaintenanceInventory,
      WS_METHODS.serverDesktopUpdateStatus,
      WS_METHODS.serverDesktopUpdate,
      WS_METHODS.serverUpdateProvider,
    ];

    it.each(maintenanceMethods)("%s: refuses a peer without a live grant", async (method) => {
      for (const peer of [
        {},
        { peerId: "peer-1" },
        { peerId: "peer-1", grantedPeerIds: ["peer-2"] },
      ]) {
        const refused = await runAdmitted("peer", method, false, peer);
        expect(Exit.isFailure(refused)).toBe(true);
        expect(JSON.stringify(refused)).toContain(PEER_METHOD_DENIED);
      }
    });

    it.each(maintenanceMethods)(
      "%s: admits a granted peer with the maintenance authority",
      async (method) => {
        const admitted = await runAdmitted("peer", method, false, {
          peerId: "peer-1",
          grantedPeerIds: ["peer-1"],
        });
        expect(admitted).toEqual(Exit.succeed("handled:maintenance:peer-1"));
      },
    );

    it("applies the maintenance relay guard to a granted peer", async () => {
      const refused = await runAdmitted(
        "peer",
        WS_METHODS.serverDesktopUpdate,
        false,
        { peerId: "peer-1", grantedPeerIds: ["peer-1"] },
        { action: "install", expectedVersion: "1.2.3" },
      );
      expect(Exit.isFailure(refused)).toBe(true);
      expect(JSON.stringify(refused)).toContain("maintenance_confirm_required");
    });

    it("leaves owner sessions unaffected by the peer policy", async () => {
      const admitted = await runAdmitted("owner", WS_METHODS.subscribeProjectDevServerEvents, true);
      expect(admitted).toEqual(Exit.succeed("handled"));
    });
  });
});
