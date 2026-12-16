import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "./store.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import {
  addTombstone,
  bindPeerEnvironment,
  clearTombstone,
  dropMaintenanceGrants,
  findTombstone,
  grantMaintenance,
  maintenanceGrantFor,
  hostUrl,
  mayAutoPair,
  openSecret,
  parseStateKey,
  revealPeerSecrets,
  sealPeerSecrets,
  sealSecret,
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

test("peer secrets seal with AES-GCM and refuse another key or tampering", () => {
  const key = randomBytes(32);
  const sealed = sealSecret("fake-token", key);
  assert.ok(sealed.startsWith("v1.") && !sealed.includes("fake-token"));
  assert.equal(openSecret(sealed, key), "fake-token");
  assert.equal(openSecret(sealed, randomBytes(32)), undefined);
  assert.equal(openSecret(sealed.slice(0, -2) + "AA", key), undefined);
  assert.equal(openSecret("v2.x", key), undefined);
  assert.equal(parseStateKey(key.toString("base64url") + "\n")?.equals(key), true);
  assert.equal(parseStateKey("short"), undefined);
  assert.equal(parseStateKey(undefined), undefined);
});

test("plaintext wins on load and unreadable sealed copies are kept", () => {
  const key = randomBytes(32);
  const state = revealPeerSecrets(
    {
      peers: [
        { id: "a", token: "new", tokenSealed: sealSecret("stale", key) },
        { id: "b", tokenSealed: sealSecret("sealed-only", key) },
        { id: "c", tokenSealed: sealSecret("other", randomBytes(32)) },
      ],
      tombstones: [{ origin: "https://x", bridgeTokenSealed: sealSecret("bridge", key) }],
    },
    key,
  );
  assert.deepEqual(
    state.peers.map((peer) => peer.token),
    ["new", "sealed-only", undefined],
  );
  assert.equal(state.peers[0].tokenSealed, undefined);
  assert.ok(state.peers[2].tokenSealed);
  assert.equal(state.tombstones[0].bridgeToken, "bridge");
  // Without a key nothing is sealed and nothing is lost.
  assert.equal(sealPeerSecrets(state, undefined), state);
  const written = sealPeerSecrets(state, key);
  assert.equal(openSecret(written.peers[1].tokenSealed, key), "sealed-only");
  assert.equal(written.peers[2].tokenSealed, state.peers[2].tokenSealed);
  assert.equal(state.peers[1].tokenSealed, undefined, "memory stays plaintext-only");
});

test("sealed state.json still opens in the previous version and after a rollback", (t) => {
  const directory = createPrivateFixtureDirectory("synara-peer-seal-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "state.json");
  const key = randomBytes(32);
  const sealed = openStore(directory, { key });
  sealed.state.peers = [{ id: "p", origin: "https://pc", token: "fake-a", bridgeToken: "fake-b" }];
  sealed.save();
  const onDisk = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(onDisk.version, 1);
  assert.equal(openSecret(onDisk.peers[0].tokenSealed, key), "fake-a");
  assert.equal(openSecret(onDisk.peers[0].bridgeTokenSealed, key), "fake-b");
  // The previous version reads only the plaintext fields, kept for one release.
  const previous = openStore(directory);
  assert.equal(previous.state.peers[0].token, "fake-a");
  // A rollback that rotated the token in plaintext beats the stale sealed copy.
  onDisk.peers[0].token = "fake-rotated";
  writeFileSync(path, JSON.stringify(onDisk));
  assert.equal(openStore(directory, { key }).state.peers[0].token, "fake-rotated");
  // The next release (sealed only) opens with the key.
  delete onDisk.peers[0].token;
  writeFileSync(path, JSON.stringify(onDisk));
  assert.equal(openStore(directory, { key }).state.peers[0].token, "fake-a");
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

test("bindPeerEnvironment records on first contact, then compares", () => {
  const peer = { id: "peer-1", origin: "https://fixture.example" };
  assert.equal(bindPeerEnvironment(peer, "env/bad"), null);
  assert.equal(peer.environmentId, undefined);
  assert.equal(bindPeerEnvironment(peer, "env-remote"), "recorded");
  assert.equal(peer.environmentId, "env-remote");
  assert.equal(bindPeerEnvironment(peer, "env-remote"), "match");
  assert.equal(bindPeerEnvironment(peer, "env-reinstalled"), "mismatch");
  // A divergence never overwrites the recorded identity.
  assert.equal(peer.environmentId, "env-remote");
  assert.equal(bindPeerEnvironment(peer, 42), null);
});

test("a relayed Mates alert opens only its own computer and conversation", () => {
  const peer = { id: "p1", name: "Windows" };
  const id = "mates:" + "b".repeat(64);
  const alert = {
    kind: "mates",
    id,
    mateId: "m:1",
    url: "/mobile",
    title: "private",
    body: "secret",
  };
  const relay = (fields) => peerEvent(peer, JSON.stringify({ ...alert, ...fields }));
  assert.deepEqual(relay(), {
    kind: "mates",
    id: "p1:" + id,
    mateId: "m:1",
    url: "/mates/host/p1?to=%2Fmates%3Fmate%3Dm%253A1",
    title: "Windows · Mates",
    body: "Nova mensagem.",
  });
  assert.equal(relay({ mateId: null }).url, "/mates/host/p1?to=%2Fmates");
  for (const mateId of ["a&task=other", 123, "/mobile", "", undefined]) {
    assert.equal(relay({ mateId }), null);
  }
  assert.equal(relay({ id: "private" }), null);
});
