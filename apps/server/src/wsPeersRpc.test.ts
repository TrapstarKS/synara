// The peers RPCs against a fake companion admin socket: owner-only, display
// fields only, and a missing companion reads as an empty list with a reason.
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { WS_METHODS } from "@synara/contracts";
import { Effect, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeCompanionPeerAgentPermission } from "./agentGateway/peerAgentTools";
import { provideWsConnectionSession } from "./wsConnectionSessions";
import {
  type CompanionAdmin,
  companionDirectory,
  makeCompanionAdmin,
  makePeerStateFeed,
  makePeersRpcHandlers,
} from "./wsPeersRpc";

const OWNER_SESSION = {
  role: "owner" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "owner" },
};
const CLIENT_SESSION = {
  role: "client" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "paired-client" },
};

let directory: string;
let server: http.Server | undefined;
let requests: Array<{ method: string; url: string; body: unknown }>;
let peers: Array<Record<string, unknown>>;
let devices: Array<Record<string, unknown>>;
let pairResponse: Record<string, unknown>;
const PAIR_CODE = "A".repeat(43);

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "peers-rpc-"));
  requests = [];
  pairResponse = {
    url: `https://hub.example/mobile#pair=${PAIR_CODE}`,
    peerUrl: `https://studio.example.ts.net:8443/mobile#pair=${PAIR_CODE}`,
    expiresInMinutes: 15,
  };
  peers = [
    {
      id: "peer-1",
      name: "Studio Mac",
      origin: "https://studio.example.ts.net:8443",
      os: "darwin",
      route: "tailnet",
      online: true,
      lastSeenAt: Date.UTC(2026, 11, 1),
      token: "fake-peer-token",
      bridgeToken: "fake-bridge-token",
    },
    { id: "", name: "broken" },
  ];
  const future = Date.now() + 86_400_000;
  devices = [
    { id: "phone-1", kind: "phone", name: "Phone", expiresAt: future, push: true },
    {
      id: "bridge-1",
      kind: "peer",
      name: "Studio Mac",
      expiresAt: future,
      push: false,
      maintenanceGrant: {
        grantedAt: Date.UTC(2026, 11, 1),
        expiresAt: Date.UTC(2026, 11, 31),
        grantedBy: "local",
      },
    },
    { id: "bridge-2", kind: "peer", name: "Laptop", expiresAt: future, maintenanceGrant: null },
    { id: "bridge-old", kind: "peer", name: "Old", expiresAt: Date.now() - 1 },
    {
      id: "bridge-3",
      kind: "peer",
      name: "Odd",
      expiresAt: future,
      maintenanceGrant: { grantedAt: "x", expiresAt: 1, grantedBy: "peer" },
    },
  ];
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await fs.rm(directory, { recursive: true, force: true });
});

async function startFakeAdmin() {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method!, url: req.url!, body });
      const reply = (status: number, data: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.method === "GET" && req.url === "/peers")
        return reply(200, { peers, hubBridgeAvailable: true });
      if (req.method === "POST" && req.url === "/peers") {
        if (!String(body.link).includes("#pair=")) return reply(400, { error: "No code." });
        peers.push({
          id: "peer-2",
          name: body.name,
          origin: "https://laptop.example",
          online: false,
        });
        return reply(200, { id: "peer-2", name: body.name, origin: "https://laptop.example" });
      }
      if (req.method === "POST" && req.url === "/peers/rename") {
        const peer = peers.find((entry) => entry.id === body.id);
        if (!peer) return reply(404, { error: "Unknown id" });
        peer.name = body.name;
        return reply(200, { id: body.id, name: body.name });
      }
      if (req.method === "GET" && req.url === "/devices") return reply(200, { devices });
      if (req.method === "POST" && req.url?.startsWith("/maintenance-grant/"))
        return body.id === "missing"
          ? reply(404, { error: "Unknown computer session" })
          : reply(200, { ok: true, grant: null });
      if (req.method === "GET" && req.url === "/peer-requests")
        return reply(200, {
          requests: [
            {
              id: "request-1",
              name: "Laptop",
              origin: "https://laptop.example.ts.net:8443",
              requestedAt: Date.UTC(2026, 11, 1),
              expiresAt: Date.UTC(2026, 11, 1, 0, 10),
              accepted: false,
            },
            { id: "request-2", origin: "not a url", requestedAt: 1, expiresAt: 2 },
          ],
        });
      if (
        req.method === "POST" &&
        (req.url === "/peer-requests/accept" || req.url === "/peer-requests/decline")
      )
        return body.id === "request-1"
          ? reply(200, { ok: true })
          : reply(404, { error: "Unknown or expired pairing request" });
      if (req.method === "POST" && req.url === "/peers/remove") {
        peers = peers.filter((peer) => peer.id !== body.id);
        return reply(200, { ok: true, revoked: true });
      }
      if (req.method === "POST" && req.url === "/peers/agents") {
        const peer = peers.find((entry) => entry.id === body.id);
        if (!peer) return reply(404, { error: "Unknown computer" });
        peer.agentsAllowed = body.allowed;
        return reply(200, { id: body.id, agentsAllowed: body.allowed });
      }
      // Like the companion: a tailnet computer is asked again (202), one it cannot reach
      // that way needs a new owner code (409), and an unknown id is refused (404).
      if (req.method === "POST" && req.url === "/peers/renew") {
        if (body.id === "peer-1") return reply(202, { pending: true });
        if (body.id === "off-tailnet")
          return reply(409, { error: "Pair this computer again with an owner code." });
        return reply(404, { error: "Unknown computer" });
      }
      if (req.method === "POST" && req.url === "/pair") return reply(200, pairResponse);
      if (req.method === "POST" && req.url === "/peers/hub-bridge")
        return body.enabled
          ? reply(409, { error: "This computer has no configured hub" })
          : reply(200, { id: body.id, hubBridge: false });
      return reply(404, { error: "Unknown command" });
    });
  });
  await new Promise<void>((resolve) =>
    server!.listen(path.join(directory, "admin.sock"), () => resolve()),
  );
}

const handlers = () => makePeersRpcHandlers({ admin: makeCompanionAdmin(directory, "darwin") });

const run = <A, E>(
  effect: Effect.Effect<A, E>,
  session: typeof OWNER_SESSION | typeof CLIENT_SESSION = OWNER_SESSION,
) => Effect.runPromise(provideWsConnectionSession(effect, session));

describe("peers RPCs over the companion admin socket", () => {
  it("lists peers with display fields only and drops malformed entries", async () => {
    await startFakeAdmin();
    const result = await run(handlers()[WS_METHODS.peersList]());
    expect(result).toEqual({
      peers: [
        {
          id: "peer-1",
          name: "Studio Mac",
          os: "darwin",
          route: "tailnet",
          environmentId: null,
          state: "online",
          lastSeenAt: "2026-12-01T00:00:00.000Z",
          agentsAllowed: false,
          hubBridge: false,
        },
      ],
      hubBridgeAvailable: true,
    });
    expect(JSON.stringify(result)).not.toContain("fake-");
  });

  it("tells a bridge-ready computer from one paired before the bridge credential", async () => {
    peers = [
      { id: "ready", name: "Studio", online: true, bridge: true },
      { id: "legacy", name: "PC-4060", online: false, bridge: false },
      { id: "unknown", name: "Old companion", online: false },
      { id: "forged", name: "Forged", online: false, bridge: "yes" },
    ];
    await startFakeAdmin();
    const result = await run(handlers()[WS_METHODS.peersList]());
    expect(result.peers.map(({ id, bridgeReady }) => ({ id, bridgeReady }))).toEqual([
      { id: "ready", bridgeReady: true },
      { id: "legacy", bridgeReady: false },
      { id: "unknown", bridgeReady: undefined },
      { id: "forged", bridgeReady: undefined },
    ]);
    expect(result.peers.filter((peer) => "bridgeReady" in peer)).toHaveLength(2);
  });

  it("reports a missing companion as an empty list with a reason", async () => {
    const result = await run(handlers()[WS_METHODS.peersList]());
    expect(result).toEqual({ peers: [], unavailableReason: "companion-unavailable" });
  });

  it("adds a peer by link and returns its summary", async () => {
    await startFakeAdmin();
    const peer = await run(
      handlers()[WS_METHODS.peersAdd]({
        link: "https://laptop.example/mobile#pair=fake-code",
        name: "Laptop",
      }),
    );
    expect(requests[0]).toEqual({
      method: "POST",
      url: "/peers",
      body: { link: "https://laptop.example/mobile#pair=fake-code", name: "Laptop" },
    });
    expect(peer).toMatchObject({
      id: "peer-2",
      name: "Laptop",
      state: "offline",
      route: "tailnet",
    });
  });

  it("surfaces a companion refusal and rejects a bare code", async () => {
    await startFakeAdmin();
    const refused = await run(
      handlers()[WS_METHODS.peersAdd]({ link: "https://laptop.example/mobile" }).pipe(Effect.flip),
    );
    expect(refused.message).toBe("No code.");
    const bareCode = await run(
      handlers()[WS_METHODS.peersAdd]({ code: "fake-code" }).pipe(Effect.flip),
    );
    expect(bareCode.message).toMatch(/pairing link/);
    expect(requests).toHaveLength(1);
  });

  it("removes a peer through the companion's revoke-and-tombstone route", async () => {
    await startFakeAdmin();
    await run(handlers()[WS_METHODS.peersRemove]({ peerId: "peer-1" }));
    expect(requests).toEqual([{ method: "POST", url: "/peers/remove", body: { id: "peer-1" } }]);
  });

  it("renames a peer through the companion and returns the listed summary", async () => {
    await startFakeAdmin();
    const peer = await run(
      handlers()[WS_METHODS.peersRename]({ peerId: "peer-1", name: "Studio" }),
    );
    expect(requests[0]).toEqual({
      method: "POST",
      url: "/peers/rename",
      body: { id: "peer-1", name: "Studio" },
    });
    expect(peer).toMatchObject({ id: "peer-1", name: "Studio" });
    expect(JSON.stringify(peer)).not.toContain("fake-");
    const unknown = await run(
      handlers()[WS_METHODS.peersRename]({ peerId: "nope", name: "A" }).pipe(Effect.flip),
    );
    expect(unknown.message).toBe("Unknown id");
  });

  it("lists pending pairing requests with the host only and drops malformed ones", async () => {
    await startFakeAdmin();
    const result = await run(handlers()[WS_METHODS.peersListRequests]());
    expect(result).toEqual({
      requests: [
        {
          id: "request-1",
          name: "Laptop",
          host: "laptop.example.ts.net:8443",
          requestedAt: "2026-12-01T00:00:00.000Z",
          expiresAt: "2026-12-01T00:10:00.000Z",
          accepted: false,
        },
      ],
    });
  });

  it("reports a missing companion as no pairing requests with a reason", async () => {
    const result = await run(handlers()[WS_METHODS.peersListRequests]());
    expect(result).toEqual({ requests: [], unavailableReason: "companion-unavailable" });
  });

  it("accepts and declines a pairing request through the admin routes", async () => {
    await startFakeAdmin();
    await run(handlers()[WS_METHODS.peersAcceptRequest]({ requestId: "request-1" }));
    await run(handlers()[WS_METHODS.peersDeclineRequest]({ requestId: "request-1" }));
    expect(requests).toEqual([
      { method: "POST", url: "/peer-requests/accept", body: { id: "request-1" } },
      { method: "POST", url: "/peer-requests/decline", body: { id: "request-1" } },
    ]);
    const expired = await run(
      handlers()[WS_METHODS.peersAcceptRequest]({ requestId: "gone" }).pipe(Effect.flip),
    );
    expect(expired.message).toBe("Unknown or expired pairing request");
  });

  it("agents permission is off by default; turning it off blocks the next command", async () => {
    await startFakeAdmin();
    const permission = makeCompanionPeerAgentPermission(makeCompanionAdmin(directory, "darwin"));
    expect(await permission.isAllowed("peer-1")).toBe(false);

    await run(handlers()[WS_METHODS.peersSetAgentsAllowed]({ peerId: "peer-1", allowed: true }));
    expect(requests.at(-1)).toEqual({
      method: "POST",
      url: "/peers/agents",
      body: { id: "peer-1", allowed: true },
    });
    expect((await run(handlers()[WS_METHODS.peersList]())).peers[0]?.agentsAllowed).toBe(true);
    expect(await permission.isAllowed("peer-1")).toBe(true);

    await run(handlers()[WS_METHODS.peersSetAgentsAllowed]({ peerId: "peer-1", allowed: false }));
    expect(await permission.isAllowed("peer-1")).toBe(false);

    // Removing the computer drops the permission with its record.
    await run(handlers()[WS_METHODS.peersSetAgentsAllowed]({ peerId: "peer-1", allowed: true }));
    await run(handlers()[WS_METHODS.peersRemove]({ peerId: "peer-1" }));
    expect(await permission.isAllowed("peer-1")).toBe(false);
  });

  it("matches the permission by recorded environmentId and refuses a truthy non-boolean", async () => {
    peers = [
      { id: "peer-1", name: "Studio Mac", environmentId: "env-studio", agentsAllowed: true },
      { id: "peer-2", name: "Laptop", agentsAllowed: "true" },
    ];
    await startFakeAdmin();
    const permission = makeCompanionPeerAgentPermission(makeCompanionAdmin(directory, "darwin"));
    expect(await permission.isAllowed("env-studio")).toBe(true);
    expect(await permission.isAllowed("peer-2")).toBe(false);
    expect(await permission.isAllowed("env-unknown")).toBe(false);
  });

  it("refuses agents when the companion is unreachable", async () => {
    const permission = makeCompanionPeerAgentPermission(makeCompanionAdmin(directory, "darwin"));
    expect(await permission.isAllowed("peer-1")).toBe(false);
  });

  it("sets the hub fallback with only the peer id and the switch value", async () => {
    await startFakeAdmin();
    await run(handlers()[WS_METHODS.peersSetHubBridge]({ peerId: "peer-1", enabled: false }));
    expect(requests).toEqual([
      { method: "POST", url: "/peers/hub-bridge", body: { id: "peer-1", enabled: false } },
    ]);
    const setHubBridge = handlers()[WS_METHODS.peersSetHubBridge];
    const refused = await run(setHubBridge({ peerId: "peer-1", enabled: true }).pipe(Effect.flip));
    expect(refused.message).toBe("This computer has no configured hub");
  });

  it("asks a computer to pair again, or says it needs a new code", async () => {
    await startFakeAdmin();
    const renew = handlers()[WS_METHODS.peersRenew];
    expect(await run(renew({ peerId: "peer-1" }))).toEqual({ result: "requested" });
    expect(await run(renew({ peerId: "off-tailnet" }))).toEqual({ result: "needs-code" });
    const unknown = await run(renew({ peerId: "gone" }).pipe(Effect.flip));
    expect(unknown.message).toBe("Unknown computer");
    expect(requests.map(({ url, body }) => ({ url, body }))).toEqual([
      { url: "/peers/renew", body: { id: "peer-1" } },
      { url: "/peers/renew", body: { id: "off-tailnet" } },
      { url: "/peers/renew", body: { id: "gone" } },
    ]);
  });

  it("creates this computer's pairing link, preferring the tailnet address", async () => {
    await startFakeAdmin();
    const create = handlers()[WS_METHODS.peersCreatePairingLink];
    const before = Date.now();
    const created = await run(create());
    expect(created.link).toBe(`https://studio.example.ts.net:8443/mobile#pair=${PAIR_CODE}`);
    const expiresAt = Date.parse(created.expiresAt);
    expect(expiresAt).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);

    // A companion without `peerUrl` still yields its public link.
    pairResponse = { url: `https://hub.example/mobile#pair=${PAIR_CODE}` };
    expect((await run(create())).link).toBe(`https://hub.example/mobile#pair=${PAIR_CODE}`);

    pairResponse = { url: "http://hub.example/mobile#pair=short" };
    const invalid = await run(create().pipe(Effect.flip));
    expect(invalid.message).toBe("The mobile companion returned an invalid pairing link.");
    expect(requests.map(({ url }) => url)).toEqual(["/pair", "/pair", "/pair"]);
  });

  it("fails creating a pairing link with a coded error when the companion is absent", async () => {
    const error = await run(handlers()[WS_METHODS.peersCreatePairingLink]().pipe(Effect.flip));
    expect(error.code).toBe("companion-unavailable");
  });

  it("fails renewing with a coded error when the companion is absent", async () => {
    const error = await run(
      handlers()[WS_METHODS.peersRenew]({ peerId: "peer-1" }).pipe(Effect.flip),
    );
    expect(error.code).toBe("companion-unavailable");
  });

  it("fails add and remove with a coded error when the companion is absent", async () => {
    const error = await run(
      handlers()[WS_METHODS.peersRemove]({ peerId: "peer-1" }).pipe(Effect.flip),
    );
    expect(error.code).toBe("companion-unavailable");
  });

  it("lists the computers that hold a bridge session here with their update grant", async () => {
    await startFakeAdmin();
    const result = await run(handlers()[WS_METHODS.peersMaintenanceList]());
    expect(result).toEqual({
      computers: [
        {
          sessionId: "bridge-1",
          name: "Studio Mac",
          grant: {
            grantedAt: "2026-12-01T00:00:00.000Z",
            expiresAt: "2026-12-31T00:00:00.000Z",
            grantedBy: "local",
          },
        },
        { sessionId: "bridge-2", name: "Laptop", grant: null },
        // A malformed grant reads as none.
        { sessionId: "bridge-3", name: "Odd", grant: null },
      ],
    });
  });

  it("reports a missing companion as no computers with a reason", async () => {
    const result = await run(handlers()[WS_METHODS.peersMaintenanceList]());
    expect(result).toEqual({ computers: [], unavailableReason: "companion-unavailable" });
  });

  it("grants as the local owner and revokes through the admin socket", async () => {
    await startFakeAdmin();
    await run(
      handlers()[WS_METHODS.peersSetMaintenanceGrant]({ sessionId: "bridge-2", granted: true }),
    );
    await run(
      handlers()[WS_METHODS.peersSetMaintenanceGrant]({ sessionId: "bridge-2", granted: false }),
    );
    expect(requests).toEqual([
      {
        method: "POST",
        url: "/maintenance-grant/grant",
        body: { id: "bridge-2", grantedBy: "local" },
      },
      { method: "POST", url: "/maintenance-grant/revoke", body: { id: "bridge-2" } },
    ]);
    const error = await run(
      handlers()
        [WS_METHODS.peersSetMaintenanceGrant]({ sessionId: "missing", granted: true })
        .pipe(Effect.flip),
    );
    expect(error.message).toBe("Unknown computer session");
  });

  it("refuses a client-role session before reaching the companion", async () => {
    await startFakeAdmin();
    const all = handlers();
    for (const effect of [
      all[WS_METHODS.peersList](),
      all[WS_METHODS.peersAdd]({ link: "https://laptop.example/mobile#pair=fake-code" }),
      all[WS_METHODS.peersRemove]({ peerId: "peer-1" }),
      all[WS_METHODS.peersRename]({ peerId: "peer-1", name: "Studio" }),
      all[WS_METHODS.peersListRequests](),
      all[WS_METHODS.peersAcceptRequest]({ requestId: "request-1" }),
      all[WS_METHODS.peersDeclineRequest]({ requestId: "request-1" }),
      all[WS_METHODS.peersMaintenanceList](),
      all[WS_METHODS.peersSetMaintenanceGrant]({ sessionId: "bridge-1", granted: true }),
      all[WS_METHODS.peersSetAgentsAllowed]({ peerId: "peer-1", allowed: true }),
      all[WS_METHODS.peersSetHubBridge]({ peerId: "peer-1", enabled: true }),
      all[WS_METHODS.peersRenew]({ peerId: "peer-1" }),
      all[WS_METHODS.peersCreatePairingLink](),
    ]) {
      const error = await run(
        Effect.flip(effect as Effect.Effect<unknown, { message: string }>),
        CLIENT_SESSION,
      );
      expect(error.message).toMatch(/owner authorization/i);
    }
    expect(requests).toEqual([]);
  });
});

describe("peers.subscribe", () => {
  let online: boolean;
  let reads: number;
  const fakeAdmin: CompanionAdmin = {
    request: async () => {
      reads += 1;
      return { status: 200, data: { peers: [{ id: "peer-1", name: "Studio Mac", online }] } };
    },
  };
  const subscribe = (
    all: ReturnType<typeof makePeersRpcHandlers>,
    count: number,
    cursor?: string,
    session: typeof OWNER_SESSION | typeof CLIENT_SESSION = OWNER_SESSION,
  ) =>
    run(
      Stream.runCollect(
        all[WS_METHODS.subscribePeers](cursor ? { cursor } : {}).pipe(Stream.take(count)),
      ),
      session,
    ).then((events) => Array.from(events));

  beforeEach(() => {
    online = true;
    reads = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("peer state stream resumes from cursor", async () => {
    // A long interval leaves only the refresh each first subscriber triggers.
    const all = makePeersRpcHandlers({
      admin: fakeAdmin,
      feed: makePeerStateFeed(fakeAdmin, 3_600_000),
    });
    const [first] = await subscribe(all, 1);
    expect(first).toMatchObject({ type: "snapshot", peers: [{ id: "peer-1", state: "online" }] });
    const cursor = first!.cursor;

    expect(await subscribe(all, 1, cursor)).toEqual([{ type: "resumed", cursor }]);
    expect(await subscribe(all, 1, "previous-run:1")).toEqual([first]);

    online = false;
    const [resumed, changed] = await subscribe(all, 2, cursor);
    expect(resumed).toEqual({ type: "resumed", cursor });
    expect(changed).toMatchObject({ type: "snapshot", peers: [{ state: "offline" }] });
    expect(changed!.cursor).not.toBe(cursor);
  });

  it("watches the companion only while a stream is open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const all = makePeersRpcHandlers({ admin: fakeAdmin, feed: makePeerStateFeed(fakeAdmin) });
    await subscribe(all, 1);
    expect(vi.getTimerCount()).toBe(0);
    const readsAfterClose = reads;
    vi.advanceTimersByTime(60_000);
    expect(reads).toBe(readsAfterClose);
  });

  it("refuses a client-role session before reaching the companion", async () => {
    const all = makePeersRpcHandlers({ admin: fakeAdmin });
    await expect(subscribe(all, 1, undefined, CLIENT_SESSION)).rejects.toThrow(
      /owner authorization/i,
    );
    expect(reads).toBe(0);
  });
});

describe("companionDirectory", () => {
  it("keeps Beta and Remote under their own home and Stable on the mobile home", () => {
    expect(companionDirectory("beta", "/home/u/.synara-beta", {}, "/home/u")).toBe(
      "/home/u/.synara-beta/mobile",
    );
    expect(companionDirectory("remote", "/home/u/.synara-remote", {}, "/home/u")).toBe(
      "/home/u/.synara-remote/mobile",
    );
    expect(companionDirectory("production", "/home/u/.synara", {}, "/home/u")).toBe(
      "/home/u/.synara-mobile",
    );
    expect(
      companionDirectory("unknown", "/x", { SYNARA_MOBILE_HOME: "/data/mobile" }, "/home/u"),
    ).toBe("/data/mobile");
  });
});
