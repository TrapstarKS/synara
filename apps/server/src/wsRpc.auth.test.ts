import { assert, it } from "@effect/vitest";
import type { ServerProviderStatus } from "@synara/contracts";
import { Effect } from "effect";
import { vi } from "vitest";

import { AuthError } from "./auth/Services/ServerAuth";
import { MindProjectCapReachedError } from "./mind/Errors";
import { RemoteSessionRegistry } from "./remoteSessions/sessionRegistry";
import {
  CurrentDesktopUpdateAuthority,
  desktopUpdateAuthorityForSession,
} from "./desktopUpdateRpc";
import { CurrentWsSessionRole } from "./wsConnectionSessions";
import { projectProviderStatusesForWsSession, requireOwnerForProviderUpdate } from "./wsOwnerOnly";
import {
  authenticateRpcWebSocketUpgrade,
  authorizeDeviceFrameWebSocketUpgrade,
  canManageExternalMcp,
  createMindMemory,
  listHubProposalsAsOwner,
  peerActorSession,
  peerRouteSession,
  resolveHubProposalAsOwner,
} from "./wsRpc";

it("reserves external MCP management for owner sessions", () => {
  assert.isTrue(canManageExternalMcp("owner"));
  assert.isFalse(canManageExternalMcp("client"));
});

it.effect("saves a Mind memory only for the owner, as the user, within the project cap", () =>
  Effect.gen(function* () {
    const remember = vi.fn((_: unknown) =>
      Effect.succeed({
        memoryId: "memory-1" as never,
        created: true,
        reinforced: false,
        replayed: false,
      }),
    );
    const input = { projectId: "project-1" as never, text: "Use SQLite." };

    const denied = yield* createMindMemory({ remember }, input).pipe(
      Effect.provideService(CurrentWsSessionRole, "client"),
      Effect.flip,
    );
    assert.include(denied.message, "Owner authorization");
    assert.strictEqual(remember.mock.calls.length, 0);

    const saved = yield* createMindMemory({ remember }, input).pipe(
      Effect.provideService(CurrentWsSessionRole, "owner"),
    );
    assert.deepEqual(saved, { memoryId: "memory-1", created: true });
    assert.deepEqual(remember.mock.calls[0]?.[0], {
      projectId: "project-1",
      text: "Use SQLite.",
      type: "semantic",
      actor: { kind: "user" },
      threadId: null,
      turnId: null,
    });

    const capped = yield* createMindMemory(
      {
        remember: () =>
          Effect.fail(
            new MindProjectCapReachedError({
              projectId: "project-1",
              count: 500,
              cap: 500,
              message: "Project memory cap reached (500).",
            }),
          ),
      },
      input,
    ).pipe(Effect.provideService(CurrentWsSessionRole, "owner"), Effect.flip);
    assert.strictEqual(capped.message, "Project memory cap reached (500).");
  }),
);

it.effect("resolveProposal applies as the user for the owner and paired computers", () =>
  Effect.gen(function* () {
    const applied = {
      proposalId: "proposal-1",
      kind: "update",
      state: "applied",
      callerThreadId: "coordinator-thread",
      targetProjectId: "project-1",
      payload: { expectedRevision: 1, name: "Renamed" },
      createdAt: "2026-12-09T00:00:00.000Z",
      resolvedAt: "2026-12-09T00:01:00.000Z",
    } as never;
    const resolveHubProposal = vi.fn((_input: unknown, _principal: unknown) =>
      Effect.succeed(applied),
    );
    const listHubProposals = vi.fn((_input: unknown, _principal: unknown) =>
      Effect.succeed({ proposals: [] }),
    );
    const input = { proposalId: "proposal-1" as never, resolution: "accepted" as const };

    // Paired computers may resolve hub proposals (owner decision); other clients may not.
    for (const role of ["client"] as const) {
      const denied = yield* resolveHubProposalAsOwner({ resolveHubProposal }, input).pipe(
        Effect.provideService(CurrentWsSessionRole, role),
        Effect.flip,
      );
      assert.include(denied.message, "Owner authorization");
      const deniedList = yield* listHubProposalsAsOwner({ listHubProposals }, {}).pipe(
        Effect.provideService(CurrentWsSessionRole, role),
        Effect.flip,
      );
      assert.include(deniedList.message, "Owner authorization");
    }
    assert.strictEqual(resolveHubProposal.mock.calls.length, 0);
    assert.strictEqual(listHubProposals.mock.calls.length, 0);

    const resolved = yield* resolveHubProposalAsOwner({ resolveHubProposal }, input).pipe(
      Effect.provideService(CurrentWsSessionRole, "owner"),
    );
    assert.strictEqual(resolved, applied);
    assert.deepEqual(resolveHubProposal.mock.calls[0], [input, { kind: "user" }]);

    const filter = { projectId: "project-1" as never };
    yield* listHubProposalsAsOwner({ listHubProposals }, filter).pipe(
      Effect.provideService(CurrentWsSessionRole, "owner"),
    );
    assert.deepEqual(listHubProposals.mock.calls[0], [filter, { kind: "user" }]);

    const peerResolved = yield* resolveHubProposalAsOwner({ resolveHubProposal }, input).pipe(
      Effect.provideService(CurrentWsSessionRole, "peer"),
    );
    assert.strictEqual(peerResolved, applied);
    assert.deepEqual(resolveHubProposal.mock.calls[1], [input, { kind: "user" }]);
  }),
);

it.effect("reserves provider updates for owner sessions", () =>
  Effect.gen(function* () {
    const guard = requireOwnerForProviderUpdate({ provider: "codex" });
    yield* guard.pipe(Effect.provideService(CurrentWsSessionRole, "owner"));
    for (const role of ["peer", "client"] as const) {
      const error = yield* Effect.flip(
        guard.pipe(Effect.provideService(CurrentWsSessionRole, role)),
      );
      assert.strictEqual(error._tag, "ServerProviderUpdateError");
      assert.strictEqual(error.provider, "codex");
      assert.include(error.reason, "Owner authorization");
    }
    // A connection without a registered session keeps the default `client` role.
    assert.strictEqual((yield* Effect.flip(guard))._tag, "ServerProviderUpdateError");
  }),
);

it.effect("lets a peer update providers only with the maintenance authority", () =>
  Effect.gen(function* () {
    const guard = requireOwnerForProviderUpdate({ provider: "codex" });
    const granted = desktopUpdateAuthorityForSession("peer-1", "peer", "peer-1");
    yield* guard.pipe(
      Effect.provideService(CurrentWsSessionRole, "peer"),
      Effect.provideService(CurrentDesktopUpdateAuthority, granted),
    );
    // The authority alone does not lift a `client`, and a peer without it stays refused.
    for (const [role, authority] of [
      ["client", granted],
      ["peer", desktopUpdateAuthorityForSession("peer-1", "peer")],
      ["peer", "owner:someone"],
    ] as const) {
      const error = yield* Effect.flip(
        guard.pipe(
          Effect.provideService(CurrentWsSessionRole, role),
          Effect.provideService(CurrentDesktopUpdateAuthority, authority),
        ),
      );
      assert.strictEqual(error._tag, "ServerProviderUpdateError");
    }
  }),
);

it("takes the peer route only on a downgraded peer connection with a well-formed id", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  assert.deepStrictEqual(peerRouteSession("peer", id), { peerId: id });
  assert.deepStrictEqual(peerRouteSession("owner", id), {});
  assert.deepStrictEqual(peerRouteSession("client", id), {});
  assert.deepStrictEqual(peerRouteSession("peer", undefined), {});
  for (const bad of ["", "a/b", "x".repeat(129), "id?granted=1"])
    assert.deepStrictEqual(peerRouteSession("peer", bad), {}, bad);
});

it("attests a human peer only from the exact header on a downgraded peer connection", () => {
  assert.deepStrictEqual(peerActorSession("peer", "human"), { peerActor: "human" });
  assert.deepStrictEqual(peerActorSession("peer", "agent"), { peerActor: "agent" });
  // Absent or forged is an agent, never a human (BOTN-D09).
  for (const forged of [undefined, "", "Human", "human ", "owner", "human,human"])
    assert.deepStrictEqual(peerActorSession("peer", forged), { peerActor: "agent" }, forged);
  // Only a `peer` session carries an actor.
  assert.deepStrictEqual(peerActorSession("owner", "human"), {});
  assert.deepStrictEqual(peerActorSession("client", "human"), {});
});

it.effect("reserves provider account labels for owner sessions", () =>
  Effect.gen(function* () {
    const readiness = {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      status: "ready",
      available: true,
      authStatus: "authenticated",
      authType: "max",
      checkedAt: "2026-04-15T10:00:00.000Z",
    } satisfies ServerProviderStatus;
    const status = { ...readiness, accountEmail: "work@example.com", accountOrganization: "Org" };
    const project = projectProviderStatusesForWsSession([status]);

    assert.deepEqual(yield* project.pipe(Effect.provideService(CurrentWsSessionRole, "owner")), [
      status,
    ]);
    assert.deepEqual(yield* project.pipe(Effect.provideService(CurrentWsSessionRole, "client")), [
      readiness,
    ]);
    assert.deepEqual(yield* project, [readiness]);
  }),
);

it.effect(
  "requires positive local-token proof when a paid policy is known, even with a browser cookie",
  () =>
    Effect.gen(function* () {
      const remoteSessions = new RemoteSessionRegistry();
      remoteSessions.setRemoteBillingEnforced(true);
      const authenticateWebSocketUpgrade = vi.fn(() =>
        Effect.fail(new AuthError({ message: "Remote authorization unavailable.", status: 503 })),
      );
      const config = { host: "127.0.0.1", authToken: "desktop-secret", publicUrl: undefined };
      const input = {
        config,
        remoteSessions,
        legacyToken: "desktop-secret",
        request: {
          headers: {},
          cookies: { synara_session: "stale-browser-session" },
          url: new URL("http://127.0.0.1/ws?token=desktop-secret"),
        },
        sessionCookieName: "synara_session",
        serverAuth: { authenticateWebSocketUpgrade },
      };
      assert.equal(yield* authenticateRpcWebSocketUpgrade(input), null);
      assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 0);

      for (const invalid of [
        { config: { ...config, authToken: undefined }, legacyToken: null },
        { config: { ...config, authToken: "" }, legacyToken: "" },
        { config, legacyToken: "different" },
        { config: { ...config, host: "0.0.0.0" }, legacyToken: "desktop-secret" },
        {
          config: { ...config, publicUrl: new URL("https://public.example.test") },
          legacyToken: "desktop-secret",
        },
      ]) {
        const error = yield* authenticateRpcWebSocketUpgrade({ ...input, ...invalid }).pipe(
          Effect.flip,
        );
        assert.equal(error.status, 503);
      }
      assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 5);
    }),
);

it.effect("rejects an unauthorized websocket upgrade on a non-loopback bind", () =>
  Effect.gen(function* () {
    const authenticateWebSocketUpgrade = vi.fn(() =>
      Effect.fail(
        new AuthError({
          message: "Authentication required.",
          status: 401,
        }),
      ),
    );

    const error = yield* authenticateRpcWebSocketUpgrade({
      remoteSessions: new RemoteSessionRegistry(),
      config: { host: "0.0.0.0", authToken: "remote-secret", publicUrl: undefined },
      legacyToken: null,
      request: {
        headers: {},
        cookies: {},
        url: new URL("http://192.168.1.50:3773/ws"),
      },
      sessionCookieName: "synara_session",
      serverAuth: { authenticateWebSocketUpgrade },
    }).pipe(Effect.flip);

    assert.equal(error.status, 401);
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 1);
  }),
);

it.effect("does not accept a legacy query token on a non-loopback bind", () =>
  Effect.gen(function* () {
    const authenticateWebSocketUpgrade = vi.fn(() =>
      Effect.fail(
        new AuthError({
          message: "Authentication required.",
          status: 401,
        }),
      ),
    );

    const error = yield* authenticateRpcWebSocketUpgrade({
      remoteSessions: new RemoteSessionRegistry(),
      config: { host: "192.168.1.50", authToken: "remote-secret", publicUrl: undefined },
      legacyToken: "remote-secret",
      request: {
        headers: {},
        cookies: {},
        url: new URL("http://192.168.1.50:3773/ws?token=remote-secret"),
      },
      sessionCookieName: "synara_session",
      serverAuth: { authenticateWebSocketUpgrade },
    }).pipe(Effect.flip);

    assert.equal(error.status, 401);
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 1);
  }),
);

it.effect("accepts an authenticated session on a non-loopback bind", () =>
  Effect.gen(function* () {
    const authenticatedSession = {
      sessionId: "remote-session" as never,
      subject: "owner-bootstrap",
      method: "browser-session-cookie" as const,
      role: "owner" as const,
    };
    const authenticateWebSocketUpgrade = vi.fn(() => Effect.succeed(authenticatedSession));

    const session = yield* authenticateRpcWebSocketUpgrade({
      remoteSessions: new RemoteSessionRegistry(),
      config: { host: "0.0.0.0", authToken: "remote-secret", publicUrl: undefined },
      legacyToken: "remote-secret",
      request: {
        headers: {},
        cookies: { "synara-session": "paired-session-credential" },
        url: new URL("http://192.168.1.50:3773/ws?token=remote-secret"),
      },
      sessionCookieName: "synara_session",
      serverAuth: { authenticateWebSocketUpgrade },
    });

    assert.equal(session, authenticatedSession);
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 1);
  }),
);

it.effect("only treats the current desktop install cookie as a credential", () =>
  Effect.gen(function* () {
    const authenticatedSession = {
      sessionId: "browser-session" as never,
      subject: "paired-client",
      method: "browser-session-cookie" as const,
      role: "client" as const,
    };
    const authenticateWebSocketUpgrade = vi.fn(() => Effect.succeed(authenticatedSession));
    const input = {
      remoteSessions: new RemoteSessionRegistry(),
      config: { host: "127.0.0.1", authToken: undefined, publicUrl: undefined },
      legacyToken: null,
      request: {
        headers: {},
        cookies: { synara_session_beta: "beta-credential" },
        url: new URL("http://127.0.0.1:3773/ws"),
      },
      sessionCookieName: "synara_session_synara",
      serverAuth: { authenticateWebSocketUpgrade },
    };

    assert.equal(yield* authenticateRpcWebSocketUpgrade(input), null);
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 0);
    const ownCookie = {
      ...input.request,
      cookies: { ...input.request.cookies, synara_session_synara: "stable-credential" },
    };
    assert.equal(
      yield* authenticateRpcWebSocketUpgrade({ ...input, request: ownCookie }),
      authenticatedSession,
    );
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 1);
  }),
);

it.effect("preserves the legacy query token for loopback desktop sessions", () =>
  Effect.gen(function* () {
    const authenticateWebSocketUpgrade = vi.fn(() =>
      Effect.fail(new AuthError({ message: "Unexpected authentication call.", status: 500 })),
    );

    const session = yield* authenticateRpcWebSocketUpgrade({
      remoteSessions: new RemoteSessionRegistry(),
      config: { host: "127.0.0.1", authToken: "desktop-secret", publicUrl: undefined },
      legacyToken: "desktop-secret",
      request: {
        headers: {},
        cookies: {},
        url: new URL("http://127.0.0.1:3773/ws?token=desktop-secret"),
      },
      sessionCookieName: "synara_session",
      serverAuth: { authenticateWebSocketUpgrade },
    });

    assert.equal(session, null);
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 0);
  }),
);

it.effect("preserves the legacy loopback token on the device frame socket", () =>
  Effect.gen(function* () {
    const authenticateWebSocketUpgrade = vi.fn(() =>
      Effect.fail(new AuthError({ message: "Unexpected authentication call.", status: 500 })),
    );

    const authorized = yield* authorizeDeviceFrameWebSocketUpgrade({
      remoteSessions: new RemoteSessionRegistry(),
      config: { host: "127.0.0.1", authToken: "desktop-secret", publicUrl: undefined },
      legacyToken: "desktop-secret",
      request: {
        headers: {},
        cookies: {},
        url: new URL("http://127.0.0.1:3773/ws/device-frames?token=desktop-secret&udid=device-1"),
      },
      sessionCookieName: "synara_session",
      serverAuth: { authenticateWebSocketUpgrade },
    });

    assert.isTrue(authorized);
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 0);
  }),
);

it.effect("rejects an invalid legacy token on a remotely exposed device frame socket", () =>
  Effect.gen(function* () {
    const authenticateWebSocketUpgrade = vi.fn(() =>
      Effect.fail(new AuthError({ message: "Authentication required.", status: 401 })),
    );

    const authorized = yield* authorizeDeviceFrameWebSocketUpgrade({
      remoteSessions: new RemoteSessionRegistry(),
      config: { host: "0.0.0.0", authToken: "remote-secret", publicUrl: undefined },
      legacyToken: "wrong-secret",
      request: {
        headers: {},
        cookies: {},
        url: new URL("http://192.168.1.50:3773/ws/device-frames?token=wrong-secret&udid=device-1"),
      },
      sessionCookieName: "synara_session",
      serverAuth: { authenticateWebSocketUpgrade },
    });

    assert.isFalse(authorized);
    assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 1);
  }),
);

it.effect(
  "disables the legacy loopback query token when an HTTPS public origin is configured",
  () =>
    Effect.gen(function* () {
      const authenticatedSession = {
        sessionId: "proxy-session" as never,
        subject: "owner-bootstrap",
        method: "browser-session-cookie" as const,
        role: "owner" as const,
      };
      const authenticateWebSocketUpgrade = vi.fn(() => Effect.succeed(authenticatedSession));

      const session = yield* authenticateRpcWebSocketUpgrade({
        remoteSessions: new RemoteSessionRegistry(),
        config: {
          host: "127.0.0.1",
          authToken: "proxy-secret",
          publicUrl: new URL("https://synara.example.test/"),
        },
        legacyToken: "proxy-secret",
        request: {
          headers: {},
          cookies: { "synara-session": "paired-session-credential" },
          url: new URL("http://127.0.0.1:3773/ws?token=proxy-secret"),
        },
        sessionCookieName: "synara_session",
        serverAuth: { authenticateWebSocketUpgrade },
      });

      assert.equal(session, authenticatedSession);
      assert.equal(authenticateWebSocketUpgrade.mock.calls.length, 1);
    }),
);
