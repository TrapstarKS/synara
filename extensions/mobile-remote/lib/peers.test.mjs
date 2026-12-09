import test from "node:test";
import assert from "node:assert/strict";
import {
  addTombstone,
  clearTombstone,
  dropMaintenanceGrants,
  findTombstone,
  grantMaintenance,
  maintenanceGrantFor,
  hostUrl,
  mayAutoPair,
  pairWithPeer,
  pairWithTailnetPeer,
  parsePairingLink,
  peerEvent,
  safeTarget,
} from "./peers.mjs";

test("peer pairing links must be HTTPS companion links", () => {
  assert.deepEqual(parsePairingLink("https://pc.tail.ts.net:8443/mobile#pair=abc"), {
    origin: "https://pc.tail.ts.net:8443",
    code: "abc",
  });
  for (const link of [
    "http://pc.tail.ts.net:8443/mobile#pair=abc",
    "https://pc.tail.ts.net:8443/other#pair=abc",
    "https://pc.tail.ts.net:8443/mobile",
    "https://u:p@pc.tail.ts.net:8443/mobile#pair=abc",
  ])
    assert.throws(() => parsePairingLink(link), link);
});

test("host switches only redirect to same-origin paths", () => {
  for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "", undefined])
    assert.equal(safeTarget(bad), "/");
  assert.equal(hostUrl("abc", "/t%201"), "/mobile/host/abc?to=%2Ft%25201");
});

test("peer alerts are validated, prefixed and routed through the host switch", () => {
  const peer = { id: "p1", name: "Windows" };
  assert.equal(peerEvent(peer, "nope"), null);
  assert.equal(peerEvent(peer, JSON.stringify({ id: "x", kind: "test" })), null);
  const event = peerEvent(
    peer,
    JSON.stringify({ id: "e", kind: "approval", threadId: "t", title: "Fix", url: "//evil" }),
  );
  assert.equal(event.id, "p1:e");
  assert.equal(event.threadId, "p1:t");
  assert.equal(event.title, "Windows · Fix");
  assert.equal(event.url, "/mobile/host/p1?to=%2F");
});

test("pairing with a peer keeps only its session cookie", async () => {
  const calls = [];
  const peer = await pairWithPeer("https://pc.test:8443/mobile#pair=code", "Windows", {
    fetch: async (url, options) => {
      const input = JSON.parse(options.body);
      calls.push([String(url), options.headers.Origin, input.code, input.bridge]);
      const headers = new Headers({ "Set-Cookie": "synara-mobile=tok; Path=/; HttpOnly" });
      headers.append("Set-Cookie", "synara-bridge=btok; Path=/mobile/peer; HttpOnly");
      return new Response("{}", { headers });
    },
  });
  assert.deepEqual(calls, [
    ["https://pc.test:8443/mobile/api/pair", "https://pc.test:8443", "code", true],
  ]);
  assert.equal(peer.token, "tok");
  assert.equal(peer.bridgeToken, "btok");
  assert.equal(peer.origin, "https://pc.test:8443");
  assert.equal(peer.name, "Windows");
});

test("an older peer without a bridge session keeps only the phone path", async () => {
  const peer = await pairWithPeer("https://pc.test:8443/mobile#pair=code", "Mac", {
    fetch: async () =>
      new Response("{}", { headers: { "Set-Cookie": "synara-mobile=tok; Path=/; HttpOnly" } }),
  });
  assert.equal(peer.token, "tok");
  assert.equal("bridgeToken" in peer, false);
});

test("a tailnet peer awaiting its owner's approval returns pending, not a session", async () => {
  const result = await pairWithTailnetPeer("https://pc.test:8443", "https://hub.test", "n", "PC", {
    fetch: async () => new Response('{"pending":true}', { status: 202 }),
  });
  assert.deepEqual(result, { pending: true });
});

test("discovery skips tombstoned origin", () => {
  const origin = "https://pc.tail.ts.net:443";
  let tombstones = addTombstone(undefined, origin, { reason: "removed" });
  assert.equal(tombstones[0].origin, "https://pc.tail.ts.net");
  assert.ok(findTombstone(tombstones, "https://pc.tail.ts.net"));
  assert.equal(mayAutoPair(origin, { peers: [], tombstones }), false);
  assert.equal(mayAutoPair("https://other.tail.ts.net:443", { peers: [], tombstones }), true);
  // Declining again replaces the entry instead of piling up.
  tombstones = addTombstone(tombstones, "https://pc.tail.ts.net", { reason: "declined" });
  assert.deepEqual(
    tombstones.map((entry) => entry.reason),
    ["declined"],
  );
  // Only pairing by hand clears it.
  assert.equal(
    mayAutoPair(origin, { peers: [], tombstones: clearTombstone(tombstones, origin) }),
    true,
  );
});

test("403 does not trigger re-pair", () => {
  // A known computer that lost its session is never asked again by discovery.
  const peers = [{ id: "a", origin: "https://pc.tail.ts.net:443" }];
  assert.equal(mayAutoPair("https://pc.tail.ts.net:443", { peers }), false);
  assert.equal(mayAutoPair("https://pc.tail.ts.net", { peers, tombstones: [] }), false);
});

test("maintenance grant lasts 30 days, only for a computer's bridge session", () => {
  const now = 1_000;
  const day = 86400_000;
  const bridge = {
    id: "b",
    kind: "peer",
    hubOrigin: "https://pc.tail.ts.net",
    expiresAt: now + 90 * day,
  };
  const phone = { id: "p", kind: "phone", expiresAt: now + 90 * day };
  const devices = [bridge, phone];
  assert.equal(maintenanceGrantFor(devices, "b", now), null);
  assert.throws(() => grantMaintenance(phone, "local", now));
  assert.throws(() => grantMaintenance(bridge, "peer", now), "a peer is never a grantor");
  assert.deepEqual(grantMaintenance(bridge, "owner-device", now), {
    grantedAt: now,
    expiresAt: now + 30 * day,
    grantedBy: "owner-device",
  });
  assert.equal(maintenanceGrantFor(devices, "b", now + 30 * day - 1).grantedBy, "owner-device");
  // Expired counts as absent.
  assert.equal(maintenanceGrantFor(devices, "b", now + 30 * day), null);
  grantMaintenance(bridge, undefined, now);
  assert.equal(bridge.maintenanceGrant.grantedBy, "local");
  // An expired bridge session keeps no grant.
  assert.equal(maintenanceGrantFor(devices, "b", now + 90 * day), null);
  // Tombstoning the computer drops it.
  dropMaintenanceGrants(devices, "https://pc.tail.ts.net:443");
  assert.equal(maintenanceGrantFor(devices, "b", now), null);
});
