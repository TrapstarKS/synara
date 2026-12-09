// The peers RPCs against a fake companion admin socket: owner-only, display
// fields only, and a missing companion reads as an empty list with a reason.
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { WS_METHODS } from "@synara/contracts";
import { Effect, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "peers-rpc-"));
  requests = [];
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
      if (req.method === "GET" && req.url === "/peers") return reply(200, { peers });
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
      if (req.method === "POST" && req.url === "/peers/remove")
        return reply(200, { ok: true, revoked: true });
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
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("fake-");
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

  it("fails add and remove with a coded error when the companion is absent", async () => {
    const error = await run(
      handlers()[WS_METHODS.peersRemove]({ peerId: "peer-1" }).pipe(Effect.flip),
    );
    expect(error.code).toBe("companion-unavailable");
  });

  it("refuses a client-role session before reaching the companion", async () => {
    await startFakeAdmin();
    const all = handlers();
    for (const effect of [
      all[WS_METHODS.peersList](),
      all[WS_METHODS.peersAdd]({ link: "https://laptop.example/mobile#pair=fake-code" }),
      all[WS_METHODS.peersRemove]({ peerId: "peer-1" }),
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
