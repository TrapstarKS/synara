// FILE: peerBridgeRoute.test.ts
// Purpose: Verifies the owner-only `/peers/:environmentId/ws` relay to the companion bridge,
//          and its identity and flavor checks before any renderer frame crosses.
// Layer: server transport integration tests

import http from "node:http";
import { once } from "node:events";
import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId } from "@synara/contracts";
import { Effect, Exit, Layer, Scope } from "effect";
import { HttpRouter } from "effect/unstable/http";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData, WebSocketServer } from "ws";

import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore";
import { SessionCredentialServiceLive } from "./auth/Layers/SessionCredentialService";
import {
  AuthError,
  type AuthRequest,
  ServerAuth,
  type ServerAuthShape,
} from "./auth/Services/ServerAuth";
import { ServerConfig } from "./config";
import { makeBoundedNodeHttpServer } from "./nodeHttpServer";
import {
  bindPeerIdentityInCompanion,
  decodePeerAttachmentImage,
  peerAttachmentIdParam,
  MOBILE_BRIDGE_SECRET_HEADER,
  makePeerBridgeRouteLayer,
  type PeerBridgeTarget,
  type PeerIdentityResult,
  probePeerEnvironment,
  readMobileBridgeSecret,
  relayPeerBridge,
  resolvePeerIdFromCompanion,
} from "./peerBridgeRoute";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite";
import { RemoteSessionRegistryLive } from "./remoteSessions/sessionRegistry";
import type { CompanionAdmin } from "./wsPeersRpc";

// Synthetic values only; nothing here is a real credential.
const SECRET = "fixture-bridge-secret-0123456789abcdef";

interface FakeBridge {
  readonly server: WebSocketServer;
  readonly port: number;
  readonly upgrades: http.IncomingMessage[];
  /** The companion side of each accepted link. */
  readonly links: WebSocket[];
  /** Every `server.getEnvironment` request the remote received. */
  readonly probes: Array<Record<string, unknown>>;
  /** Every `server.readAttachment` request the remote received. */
  readonly attachmentReads: Array<Record<string, unknown>>;
}

/** A remote Synara's descriptor, as `server.getEnvironment` encodes it. */
const remoteDescriptor = (overrides: Record<string, unknown> = {}) => ({
  environmentId: "env-remote",
  channel: "stable",
  label: "Fixture computer",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0",
  capabilities: { repositoryIdentity: true },
  ...overrides,
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/**
 * Stands in for the companion's `/mobile/bridge/<peerId>/ws`, enforcing its secret rule,
 * with the remote Synara behind it answering `server.getEnvironment` with `descriptor`
 * (`null` stays silent).
 */
async function startFakeBridge(
  descriptor: unknown = remoteDescriptor(),
  attachment: unknown = null,
): Promise<FakeBridge> {
  const upgrades: http.IncomingMessage[] = [];
  const links: WebSocket[] = [];
  const probes: Array<Record<string, unknown>> = [];
  const attachmentReads: Array<Record<string, unknown>> = [];
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: ({ req }, done) => {
      upgrades.push(req);
      if (req.headers[MOBILE_BRIDGE_SECRET_HEADER] !== SECRET) return done(false, 401);
      if (req.url !== "/mobile/bridge/peer-1/ws") return done(false, 404);
      done(true);
    },
  });
  await once(server, "listening");
  server.on("connection", (socket) => {
    links.push(socket);
    socket.once("message", (data) => {
      const request = JSON.parse(String(data)) as Record<string, unknown>;
      probes.push(request);
      if (descriptor === null) return;
      socket.send(
        JSON.stringify({
          _tag: "Exit",
          requestId: request.id,
          exit: { _tag: "Success", value: descriptor },
        }),
      );
      // After the probe, the remote answers only `server.readAttachment` (`null` stays silent).
      socket.on("message", (next) => {
        let read: Record<string, unknown>;
        try {
          read = JSON.parse(String(next)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (read.tag !== "server.readAttachment") return;
        attachmentReads.push(read);
        if (attachment === null) return;
        socket.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: read.id,
            exit: { _tag: "Success", value: attachment },
          }),
        );
      });
    });
  });
  cleanups.push(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP");
  return { server, port: address.port, upgrades, links, probes, attachmentReads };
}

const auth = {
  authenticateWebSocketUpgrade: (request: AuthRequest) => {
    const token = request.headers.authorization;
    if (token !== "Bearer owner" && token !== "Bearer client")
      return Effect.fail(new AuthError({ message: "Unauthorized", status: 401 }));
    return Effect.succeed({
      sessionId: AuthSessionId.makeUnsafe("11111111-1111-4111-8111-111111111111"),
      subject: "fixture",
      method: "bearer-session-token",
      role: token === "Bearer owner" ? "owner" : "client",
    });
  },
} as unknown as ServerAuthShape;

/** Serves only the peer bridge route on an ephemeral loopback port. */
async function startBackend(target: PeerBridgeTarget): Promise<string> {
  const scope = await Effect.runPromise(Scope.make("sequential"));
  cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      Layer.mergeAll(
        Layer.succeed(ServerAuth, auth),
        RemoteSessionRegistryLive,
        SessionCredentialServiceLive.pipe(
          Layer.provide(SqlitePersistenceMemory),
          Layer.provide(ServerSecretStoreLive),
        ),
      ).pipe(
        Layer.provideMerge(
          ServerConfig.layerTest(
            process.cwd(),
            { prefix: "synara-peer-bridge-" },
            { host: "127.0.0.1" },
          ),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
      scope,
    ),
  );
  const port = await Effect.runPromise(
    Scope.provide(
      Effect.gen(function* () {
        const server = yield* makeBoundedNodeHttpServer(() => http.createServer(), {
          host: "127.0.0.1",
          port: 0,
        });
        yield* server.serve(yield* HttpRouter.toHttpEffect(makePeerBridgeRouteLayer(() => target)));
        if (server.address._tag !== "TcpAddress") throw new Error("Expected TCP");
        return server.address.port;
      }).pipe(Effect.provide(context)),
      scope,
    ),
  );
  return `ws://127.0.0.1:${port}`;
}

const targetFor = (
  bridge: FakeBridge,
  overrides: Partial<PeerBridgeTarget> = {},
): PeerBridgeTarget => ({
  resolvePeerId: async (environmentId) => (environmentId === "env-1" ? "peer-1" : null),
  readSecret: async () => SECRET,
  bridgeUrl: (peerId) => `ws://127.0.0.1:${bridge.port}/mobile/bridge/${peerId}/ws`,
  channel: "stable",
  bindIdentity: async () => "match",
  ...overrides,
});

/** The companion's compare-and-record rule, kept in memory for one test. */
function memoryIdentity(recorded: Map<string, string> = new Map()) {
  return async (peerId: string, environmentId: string): Promise<PeerIdentityResult> => {
    const current = recorded.get(peerId);
    if (current === undefined) {
      recorded.set(peerId, environmentId);
      return "recorded";
    }
    return current === environmentId ? "match" : "mismatch";
  };
}

/** The handshake status: 101 when upgraded, otherwise the HTTP refusal. */
function handshake(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; socket?: WebSocket }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.once("unexpected-response", (request, response) => {
      response.resume();
      request.destroy();
      resolve({ status: response.statusCode ?? 0 });
    });
    socket.once("open", () => {
      cleanups.push(async () => socket.terminate());
      resolve({ status: 101, socket });
    });
    socket.once("error", reject);
  });
}

const nextMessage = (socket: WebSocket) => once(socket, "message") as Promise<[RawData, boolean]>;
const closeCode = async (socket: WebSocket) => ((await once(socket, "close")) as [number])[0];

describe("peer bridge route admission", () => {
  it("refuses a paired client session before contacting the companion", async () => {
    const bridge = await startFakeBridge();
    const base = await startBackend(targetFor(bridge));
    expect(
      (await handshake(`${base}/peers/env-1/ws`, { authorization: "Bearer client" })).status,
    ).toBe(403);
    expect(
      (await handshake(`${base}/peers/env-1/ws`, { authorization: "Bearer bogus" })).status,
    ).toBe(401);
    expect(
      (await handshake(`${base}/peers/env-1/ws`, { origin: "https://evil.example" })).status,
    ).toBe(403);
    expect(bridge.upgrades).toHaveLength(0);
  });

  it("answers 404 for an unknown computer and 503 without this launch's secret", async () => {
    const bridge = await startFakeBridge();
    const base = await startBackend(targetFor(bridge));
    expect((await handshake(`${base}/peers/env-unknown/ws`)).status).toBe(404);
    expect((await handshake(`${base}/peers/${encodeURIComponent("a/b")}/ws`)).status).toBe(404);
    const noSecret = await startBackend(targetFor(bridge, { readSecret: async () => null }));
    expect((await handshake(`${noSecret}/peers/env-1/ws`)).status).toBe(503);
    expect(bridge.upgrades).toHaveLength(0);
  });

  it("answers 502 when the companion refuses or is not listening", async () => {
    const bridge = await startFakeBridge();
    const wrongSecret = await startBackend(
      targetFor(bridge, { readSecret: async () => "fixture-wrong-secret-0123456789abcdef" }),
    );
    expect((await handshake(`${wrongSecret}/peers/env-1/ws`)).status).toBe(502);
    const down = await startBackend(
      targetFor(bridge, { bridgeUrl: () => "ws://127.0.0.1:9/mobile/bridge/peer-1/ws" }),
    );
    expect((await handshake(`${down}/peers/env-1/ws`)).status).toBe(502);
  });
});

// Real PNG signature plus filler: the remote's bytes are sniffed, never trusted by name.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pngAnswer = { mimeType: "image/png", dataBase64: PNG_BYTES.toString("base64") };
const httpBase = (wsBase: string) => wsBase.replace(/^ws:/, "http:");

describe("peer bridge attachment read (DEV-54)", () => {
  it("allowlists only a plain attachment id", () => {
    expect(peerAttachmentIdParam({ attachmentId: "att_v2_abc-123" })).toBe("att_v2_abc-123");
    for (const refused of [
      undefined,
      "",
      "..",
      "a.png",
      "a%2Fb",
      "..%2F..%2Fstate.sqlite",
      "%E0%A4%A",
      "a b",
      "x".repeat(257),
    ])
      expect(peerAttachmentIdParam({ attachmentId: refused })).toBeNull();
  });

  it("accepts only a raster image whose bytes match its declared type and size", () => {
    expect(decodePeerAttachmentImage(pngAnswer)).toEqual({
      mimeType: "image/png",
      bytes: new Uint8Array(PNG_BYTES),
    });
    const html = Buffer.from("<html><script>alert(1)</script></html>").toString("base64");
    for (const refused of [
      null,
      "image",
      { mimeType: "image/png", dataBase64: html },
      { mimeType: "image/svg+xml", dataBase64: html },
      { mimeType: "text/html", dataBase64: html },
      { mimeType: "image/jpeg", dataBase64: pngAnswer.dataBase64 },
      { mimeType: "image/png", dataBase64: "" },
      { mimeType: "image/png", dataBase64: "not base64!" },
      { mimeType: "image/png", dataBase64: "A".repeat(14 * 1024 * 1024) },
    ])
      expect(decodePeerAttachmentImage(refused)).toBeNull();
  });

  it("serves the remote image from this origin with no-sniff, sandboxed headers", async () => {
    const bridge = await startFakeBridge(remoteDescriptor(), pngAnswer);
    const base = httpBase(await startBackend(targetFor(bridge)));
    const response = await fetch(`${base}/peers/env-1/attachments/att-1`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG_BYTES);
    expect(bridge.attachmentReads).toEqual([
      {
        _tag: "Request",
        id: expect.any(String),
        tag: "server.readAttachment",
        payload: { attachmentId: "att-1" },
        headers: [],
      },
    ]);
    // The identity is proved on every link, the attachment link included.
    expect(bridge.probes).toHaveLength(1);
  });

  it("refuses other paths, bad ids and non-owners before contacting the companion", async () => {
    const bridge = await startFakeBridge(remoteDescriptor(), pngAnswer);
    const base = httpBase(await startBackend(targetFor(bridge)));
    for (const path of [
      "/peers/env-1/attachments/a.png",
      "/peers/env-1/attachments/..%2F..%2Fstate.sqlite",
      "/peers/env-1/attachments/att-1/extra",
      "/peers/env-1/files/att-1",
      "/peers/env-1/api/attachments/upload",
      "/peers/env-unknown/attachments/att-1",
    ])
      expect((await fetch(`${base}${path}`)).status, path).toBe(404);
    expect(
      (
        await fetch(`${base}/peers/env-1/attachments/att-1`, {
          headers: { authorization: "Bearer client" },
        })
      ).status,
    ).toBe(403);
    expect(bridge.upgrades).toHaveLength(0);
  });

  it("answers 404 when the remote sends something that is not the image it declared", async () => {
    const html = Buffer.from("<svg onload=alert(1)>").toString("base64");
    const bridge = await startFakeBridge(remoteDescriptor(), {
      mimeType: "image/png",
      dataBase64: html,
    });
    const base = httpBase(await startBackend(targetFor(bridge)));
    const response = await fetch(`${base}/peers/env-1/attachments/att-1`);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toContain("image");
  });

  it("refuses a remote of another flavor before asking for the image", async () => {
    const bridge = await startFakeBridge(remoteDescriptor({ channel: "beta" }), pngAnswer);
    const base = httpBase(await startBackend(targetFor(bridge)));
    expect((await fetch(`${base}/peers/env-1/attachments/att-1`)).status).toBe(403);
    expect(bridge.attachmentReads).toHaveLength(0);
  });
});

describe("peer bridge relay", () => {
  it("relays frames both ways unparsed and never forwards renderer credentials", async () => {
    const bridge = await startFakeBridge();
    const base = await startBackend(targetFor(bridge));
    // An owner credential needs its durable session; this fixture has none recorded.
    expect(
      (await handshake(`${base}/peers/env-1/ws`, { authorization: "Bearer owner" })).status,
    ).toBe(401);
    expect(bridge.upgrades).toHaveLength(0);
    // The trusted loopback desktop path (no auth required on this fixture).
    const { status, socket } = await handshake(`${base}/peers/env-1/ws?token=fixture-local`, {
      cookie: "fixture_other=fixture-cookie",
    });
    expect(status).toBe(101);
    const renderer = socket!;
    const [upgrade] = bridge.upgrades;
    expect(upgrade?.headers.origin).toBeUndefined();
    expect(upgrade?.headers.cookie).toBeUndefined();
    expect(upgrade?.headers.authorization).toBeUndefined();
    expect(upgrade?.url).toBe("/mobile/bridge/peer-1/ws");
    const link = bridge.links[0]!;
    // The identity probe went first and was answered before the renderer was upgraded.
    expect(bridge.probes).toEqual([
      {
        _tag: "Request",
        id: expect.any(String),
        tag: "server.getEnvironment",
        payload: {},
        headers: [],
      },
    ]);

    const atLink = nextMessage(link);
    renderer.send('{"_tag":"Ping"}');
    const [data, binary] = await atLink;
    expect(binary).toBe(false);
    expect(data.toString()).toBe('{"_tag":"Ping"}');

    const atRenderer = nextMessage(renderer);
    link.send(Buffer.from([0, 1, 2, 255]));
    const [back, backBinary] = await atRenderer;
    expect(backBinary).toBe(true);
    expect([...(back as Buffer)]).toEqual([0, 1, 2, 255]);

    const linkClosed = closeCode(link);
    renderer.close(1000);
    expect(await linkClosed).toBe(1000);
  });

  it("closes the renderer with 1012 when the companion link drops", async () => {
    const bridge = await startFakeBridge();
    const base = await startBackend(targetFor(bridge));
    const { socket } = await handshake(`${base}/peers/env-1/ws`);
    const renderer = socket!;
    await expect.poll(() => bridge.links.length).toBe(1);
    const closed = closeCode(renderer);
    bridge.links[0]!.terminate();
    expect(await closed).toBe(1012);
  });

  it("forwards an explicit close code such as a revocation", async () => {
    const bridge = await startFakeBridge();
    const base = await startBackend(targetFor(bridge));
    const { socket } = await handshake(`${base}/peers/env-1/ws`);
    const renderer = socket!;
    await expect.poll(() => bridge.links.length).toBe(1);
    const closed = closeCode(renderer);
    bridge.links[0]!.close(1008, "Computer removed");
    expect(await closed).toBe(1008);
  });
});

describe("peer bridge identity and flavor", () => {
  it("records the environmentId on first contact and accepts it afterwards", async () => {
    const bridge = await startFakeBridge();
    const recorded = new Map<string, string>();
    const bindIdentity = memoryIdentity(recorded);
    const base = await startBackend(targetFor(bridge, { bindIdentity }));
    expect((await handshake(`${base}/peers/env-1/ws`)).status).toBe(101);
    expect(recorded.get("peer-1")).toBe("env-remote");
    expect((await handshake(`${base}/peers/env-1/ws`)).status).toBe(101);
    expect(bridge.probes).toHaveLength(2);
  });

  it("refuses a computer whose environmentId diverged as identity-mismatch", async () => {
    const bridge = await startFakeBridge(remoteDescriptor({ environmentId: "env-reinstalled" }));
    const bindIdentity = memoryIdentity(new Map([["peer-1", "env-remote"]]));
    const base = await startBackend(targetFor(bridge, { bindIdentity }));
    const refused = await handshake(`${base}/peers/env-1/ws`);
    expect(refused.status).toBe(409);
    // Only the probe crossed; the link is closed without relaying anything.
    await expect.poll(() => bridge.server.clients.size).toBe(0);
    expect(bridge.probes).toHaveLength(1);
  });

  it("refuses another flavor, or a remote reporting none, before recording anything", async () => {
    for (const descriptor of [
      remoteDescriptor({ channel: "beta" }),
      remoteDescriptor({ channel: undefined }),
    ]) {
      const bridge = await startFakeBridge(descriptor);
      const recorded = new Map<string, string>();
      const base = await startBackend(
        targetFor(bridge, { bindIdentity: memoryIdentity(recorded) }),
      );
      expect((await handshake(`${base}/peers/env-1/ws`)).status).toBe(403);
      expect(recorded.size).toBe(0);
    }
  });

  it("refuses with 502 when the identity cannot be read or recorded", async () => {
    const invalid = await startFakeBridge({ environmentId: "env-remote" });
    expect(
      (await handshake(`${await startBackend(targetFor(invalid))}/peers/env-1/ws`)).status,
    ).toBe(502);
    const companionDown = await startFakeBridge();
    const base = await startBackend(targetFor(companionDown, { bindIdentity: async () => null }));
    expect((await handshake(`${base}/peers/env-1/ws`)).status).toBe(502);
  });

  it("gives up on a silent remote at the probe deadline", async () => {
    const bridge = await startFakeBridge(null);
    const client = new WebSocket(`ws://127.0.0.1:${bridge.port}/mobile/bridge/peer-1/ws`, {
      headers: { [MOBILE_BRIDGE_SECRET_HEADER]: SECRET },
    });
    cleanups.push(async () => client.terminate());
    await once(client, "open");
    expect(await probePeerEnvironment(client, 20)).toBeNull();
    // A frame arriving after the deadline is no longer consumed by the probe.
    expect(client.listenerCount("message")).toBe(0);
  });
});

describe("relayPeerBridge buffer limit", () => {
  /** Two connected socket pairs: [near end, far end]. */
  async function pair(): Promise<[WebSocket, WebSocket]> {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    cleanups.push(async () => {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP");
    const accepted = once(server, "connection") as Promise<[WebSocket]>;
    const near = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await once(near, "open");
    const [far] = await accepted;
    return [near, far];
  }

  it("closes the sender with 1013 and terminates the other side past the limit", async () => {
    const [clientNear, clientFar] = await pair();
    const [targetNear, targetFar] = await pair();
    const done = relayPeerBridge(clientFar, targetNear, { maxBuffered: -1 });
    const clientClosed = closeCode(clientNear);
    const targetClosed = closeCode(targetFar);
    clientNear.send("too much");
    expect(await clientClosed).toBe(1013);
    expect(await targetClosed).toBe(1006);
    await done;
  });
});

const fakeAdmin = (peers: unknown): CompanionAdmin => ({
  request: async () => ({ status: 200, data: { peers } }),
});

describe("peer resolution and secret", () => {
  it("maps the companion's identity answer and treats anything else as unavailable", async () => {
    const answer = (status: number, data: Record<string, unknown>): CompanionAdmin => ({
      request: async (method, path, payload) => {
        expect([method, path, payload]).toEqual([
          "POST",
          "/peers/identity",
          { id: "peer-1", environmentId: "env-remote" },
        ]);
        return { status, data };
      },
    });
    const bind = (admin: CompanionAdmin) =>
      bindPeerIdentityInCompanion(admin, "peer-1", "env-remote");
    expect(await bind(answer(200, { result: "recorded" }))).toBe("recorded");
    expect(await bind(answer(200, { result: "match" }))).toBe("match");
    expect(await bind(answer(409, { error: "identity-mismatch" }))).toBe("mismatch");
    expect(await bind(answer(200, { result: "mismatch" }))).toBeNull();
    expect(await bind(answer(404, { error: "Unknown computer" }))).toBeNull();
  });

  it("prefers the recorded environmentId, then the companion id", async () => {
    const peers = [
      { id: "peer-a", environmentId: "env-x" },
      { id: "env-x", environmentId: null },
      { id: "peer-b" },
      { id: "bad id/with slash", environmentId: "env-bad" },
      "junk",
    ];
    expect(await resolvePeerIdFromCompanion(fakeAdmin(peers), "env-x")).toBe("peer-a");
    expect(await resolvePeerIdFromCompanion(fakeAdmin(peers), "peer-b")).toBe("peer-b");
    expect(await resolvePeerIdFromCompanion(fakeAdmin(peers), "env-bad")).toBeNull();
    expect(await resolvePeerIdFromCompanion(fakeAdmin("nope"), "peer-b")).toBeNull();
  });

  it("reads the secret file and treats short or missing files as absent", async () => {
    const directory = await FS.mkdtemp(Path.join(OS.tmpdir(), "synara-peer-bridge-secret-"));
    cleanups.push(() => FS.rm(directory, { recursive: true, force: true }));
    const file = Path.join(directory, "secret");
    await FS.writeFile(file, `${SECRET}\n`, { mode: 0o600 });
    expect(await readMobileBridgeSecret(file)).toBe(SECRET);
    await FS.writeFile(file, "short");
    expect(await readMobileBridgeSecret(file)).toBeNull();
    expect(await readMobileBridgeSecret(Path.join(directory, "missing"))).toBeNull();
    expect(await readMobileBridgeSecret(undefined)).toBeNull();
  });
});
