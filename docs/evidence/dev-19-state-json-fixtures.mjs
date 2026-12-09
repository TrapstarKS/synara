import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [oldLib, newLib] = process.argv.slice(2);
const Old = await import(join(oldLib, "store.mjs"));
const New = await import(join(newLib, "store.mjs"));
const { parseStateKey } = await import(join(newLib, "peers.mjs"));
const keyA = parseStateKey(Buffer.alloc(32, 1).toString("base64url"));
const keyB = parseStateKey(Buffer.alloc(32, 2).toString("base64url"));
const legacy = {
  version: 1,
  adminToken: "fake-admin",
  checkpoint: { seq: 7 },
  outbox: [{ id: "e1", kind: "completed" }],
  pairing: { hash: "h", expiresAt: 9e15 },
  devices: [
    {
      id: "d1",
      tokenHash: "x",
      name: "iPhone",
      expiresAt: 9e15,
      preferences: { completed: true, failed: true, approval: true, input: true },
    },
    {
      id: "d2",
      tokenHash: "y",
      name: "Hub",
      hubOrigin: "https://b.ts.net:8443",
      expiresAt: 9e15,
      preferences: {},
    },
  ],
  peers: [
    { id: "p1", name: "B", origin: "https://b.ts.net:8443", token: "fake-peer-token", os: "macOS" },
  ],
  futureField: { keep: true },
};
const dir = (s) => {
  const d = mkdtempSync(join(tmpdir(), "dev19-"));
  writeFileSync(join(d, "state.json"), JSON.stringify(s));
  return d;
};
const file = (d) => JSON.parse(readFileSync(join(d, "state.json"), "utf8"));
const results = [];
const step = (name, fn) => {
  fn();
  results.push("ok  " + name);
};

step("1 legacy v1 -> new (no key): opens equal, save byte-equal", () => {
  const d = dir(legacy);
  const s = New.openStore(d);
  assert.deepEqual(s.state, legacy);
  s.save();
  assert.deepEqual(file(d), legacy);
});
step("2 legacy v1 -> new (key): memory equal, file keeps plaintext + adds *Sealed only", () => {
  const d = dir(legacy);
  const s = New.openStore(d, { key: keyA });
  assert.deepEqual(s.state, legacy);
  s.save();
  const f = file(d);
  assert.equal(f.peers[0].token, "fake-peer-token");
  assert.match(f.peers[0].tokenSealed, /^v1\./);
  const { tokenSealed: _sealed, ...rest } = f.peers[0];
  assert.deepEqual({ ...f, peers: [rest] }, legacy);
});
const full = structuredClone(legacy);
full.pairing.kind = "phone";
full.devices[0].kind = "phone";
full.devices.push({
  id: "d3",
  tokenHash: "z",
  kind: "peer",
  name: "Bridge",
  hubOrigin: "https://b.ts.net:8443",
  phoneId: "d2",
  expiresAt: 9e15,
  preferences: {},
});
full.peers[0].bridgeToken = "fake-bridge";
full.peers[0].expiresAt = 9e15;
full.peers[0].renew = true;
full.pendingPeers = [
  {
    id: "r1",
    hubOrigin: "https://c.ts.net:8443",
    name: "C",
    requestedAt: 1,
    expiresAt: 9e15,
    acceptedAt: 2,
  },
];
full.tombstones = [
  { origin: "https://e.ts.net:8443", at: 1, reason: "removed", bridgeToken: "fake-tomb-bridge" },
  { origin: "https://f.ts.net:8443", at: 1, reason: "declined" },
];
step(
  "3 new-shape (DEV-02/03/04/07/08/18, key) -> old store: opens, all new fields preserved by old save",
  () => {
    const d = dir(full);
    const n = New.openStore(d, { key: keyA });
    n.save();
    const written = file(d);
    const o = Old.openStore(d);
    assert.equal(o.state.peers[0].token, "fake-peer-token");
    assert.equal(o.state.tombstones[0].bridgeToken, "fake-tomb-bridge");
    o.save();
    assert.deepEqual(file(d), written);
    const back = New.openStore(d, { key: keyA });
    assert.deepEqual(back.state, full);
  },
);
step(
  "4 rollback edits token (old Object.assign keeps stale *Sealed) -> new(key): plaintext wins",
  () => {
    const d = dir(full);
    New.openStore(d, { key: keyA }).save();
    const o = Old.openStore(d);
    Object.assign(o.state.peers[0], { token: "fake-new-token" });
    o.save();
    const n = New.openStore(d, { key: keyA });
    assert.equal(n.state.peers[0].token, "fake-new-token");
    assert.equal(n.state.peers[0].tokenSealed, undefined);
  },
);
step("5 key replaced (A -> B): plaintext still opens, resealed with B", () => {
  const d = dir(full);
  New.openStore(d, { key: keyA }).save();
  const n = New.openStore(d, { key: keyB });
  assert.deepEqual(n.state, full);
  n.save();
  assert.deepEqual(New.openStore(d, { key: keyB }).state, full);
});
step(
  "6 keyed then keyless run (CLI/service/Linux): tokens kept, sealed copies dropped, nothing lost",
  () => {
    const d = dir(full);
    New.openStore(d, { key: keyA }).save();
    const n = New.openStore(d);
    assert.deepEqual(n.state, full);
    n.save();
    assert.equal(file(d).peers[0].tokenSealed, undefined);
  },
);
step("7 replay: open/save x3 with key is stable (modulo IV)", () => {
  const d = dir(full);
  for (let i = 0; i < 3; i++) New.openStore(d, { key: keyA }).save();
  assert.deepEqual(New.openStore(d, { key: keyA }).state, full);
});
// Future release (plaintext dropped): document the rollback boundary.
const sealedOnly = (d) => {
  const f = file(d);
  for (const r of [...f.peers, ...f.tombstones]) {
    delete r.token;
    delete r.bridgeToken;
  }
  writeFileSync(join(d, "state.json"), JSON.stringify(f));
};
step("8 [N+1 sim] sealed-only -> new(key) restores; keyless keeps sealed untouched", () => {
  const d = dir(full);
  New.openStore(d, { key: keyA }).save();
  sealedOnly(d);
  assert.equal(New.openStore(d, { key: keyA }).state.peers[0].token, "fake-peer-token");
  const k = New.openStore(d);
  assert.equal(k.state.peers[0].token, undefined);
  k.save();
  assert.equal(New.openStore(d, { key: keyA }).state.peers[0].token, "fake-peer-token");
});
step("9 [N+1 sim] sealed-only -> old store or wrong key: token unavailable (LOSS beyond N)", () => {
  const d = dir(full);
  New.openStore(d, { key: keyA }).save();
  sealedOnly(d);
  assert.equal(Old.openStore(d).state.peers[0].token, undefined);
  assert.equal(New.openStore(d, { key: keyB }).state.peers[0].token, undefined);
});
step("10 corrupt state.json: both versions throw (no backup/recovery path)", () => {
  const d = mkdtempSync(join(tmpdir(), "dev19-"));
  writeFileSync(join(d, "state.json"), '{"version":1,');
  assert.throws(() => Old.openStore(d));
  assert.throws(() => New.openStore(d));
});
console.log(results.join("\n"));
