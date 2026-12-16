import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";

// A peer is another computer's companion. This hub pairs with it like a phone
// would, then proxies the selected host's UI and relays its lifecycle alerts.
export const hostCookieName = "synara-host";
// Bridge-only session a peer issues next to the phone session (`token`).
export const bridgeCookieName = "synara-bridge";
const kinds = new Set(["completed", "failed", "approval", "input"]);

/** Parses a peer's `/mobile#pair=CODE` link from its `cli.mjs pair`. */
export function parsePairingLink(value) {
  const link = new URL(String(value));
  const loopback = ["127.0.0.1", "localhost"].includes(link.hostname);
  if (
    (link.protocol !== "https:" && !(loopback && link.protocol === "http:")) ||
    link.username ||
    link.password ||
    link.pathname !== "/mobile"
  )
    throw new Error("Use the peer's https://…/mobile#pair=… link.");
  const code = new URLSearchParams(link.hash.slice(1)).get("pair");
  if (!code || code.length > 128) throw new Error("The pairing link has no code.");
  return { origin: link.origin, code };
}

async function requestSession(origin, path, input, name, fetch) {
  const response = await fetch(new URL(path, origin), {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ ...input, bridge: true, name: `Hub ${hostname()}`.slice(0, 80) }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Peer refused pairing (${response.status}).`);
  // A tailnet peer records the request until its owner accepts it.
  if (response.status === 202) return { pending: true };
  const cookies = response.headers.getSetCookie().map((entry) => entry.split(";")[0]);
  const read = (cookie) =>
    cookies.find((entry) => entry.startsWith(cookie + "="))?.slice(cookie.length + 1);
  const token = read("synara-mobile");
  if (!token) throw new Error("Peer did not return a session.");
  // An older peer issues no bridge session; it keeps only the phone path.
  const bridgeToken = read(bridgeCookieName);
  return {
    id: randomUUID(),
    name: String(name).trim().slice(0, 40) || origin,
    origin,
    token,
    ...(bridgeToken ? { bridgeToken } : {}),
  };
}

export function pairWithPeer(link, name, { fetch = globalThis.fetch } = {}) {
  const { origin, code } = parsePairingLink(link);
  return requestSession(origin, "/mobile/api/pair", { code }, name, fetch);
}

/**
 * Pairs through Tailscale identity instead of a code. The peer calls back
 * `hubOrigin` to confirm the nonce, so only this hub can redeem the request.
 */
export function pairWithTailnetPeer(
  origin,
  hubOrigin,
  nonce,
  name,
  { fetch = globalThis.fetch } = {},
) {
  return requestSession(origin, "/mobile/api/peer-pair", { origin: hubOrigin, nonce }, name, fetch);
}

/** Same-origin relative path only; anything else falls back to the root. */
export function safeTarget(value) {
  return typeof value === "string" && /^\/(?![/\\])/.test(value) && value.length <= 2048
    ? value
    : "/";
}

export function hostUrl(id, to) {
  return `/mobile/host/${encodeURIComponent(id)}?to=${encodeURIComponent(safeTarget(to))}`;
}

export function matesHostUrl(id, to) {
  return `/mates/host/${encodeURIComponent(id)}?to=${encodeURIComponent(safeTarget(to))}`;
}

const identifierPattern = /^[\w.:-]{1,256}$/;

export function mateReplyAlert(id, mateId) {
  if (!/^mates:[a-f0-9]{64}$/.test(id)) return null;
  if (mateId !== null && (typeof mateId !== "string" || !identifierPattern.test(mateId)))
    return null;
  return {
    kind: "mates",
    id,
    mateId,
    title: "Mates",
    body: "Nova mensagem.",
    url: mateId === null ? "/mates" : `/mates?mate=${encodeURIComponent(mateId)}`,
  };
}

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : undefined);

/** Validates a relayed peer alert and rewrites it to switch host on open. */
export function peerEvent(peer, raw) {
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return null;
  }
  if (event?.kind === "mates" && typeof event.id === "string") {
    const alert = mateReplyAlert(event.id, event.mateId);
    if (!alert) return null;
    return {
      ...alert,
      id: `${peer.id}:${alert.id}`,
      title: `${peer.name} · ${alert.title}`,
      url: matesHostUrl(peer.id, alert.url),
    };
  }
  if (!event || !kinds.has(event.kind) || typeof event.id !== "string" || event.id.length > 512)
    return null;
  return {
    id: `${peer.id}:${event.id}`,
    kind: event.kind,
    threadId: text(event.threadId, 256) && `${peer.id}:${event.threadId}`,
    title: `${peer.name} · ${text(event.title, 160) ?? "Synara"}`,
    body: text(event.body, 400) ?? "",
    actionTitle: text(event.actionTitle, 40),
    url: hostUrl(peer.id, event.url),
  };
}

const originKey = (origin) => {
  try {
    return new URL(origin).origin;
  } catch {
    return String(origin);
  }
};

/**
 * The tombstone for `origin`: a computer removed or declined here never pairs
 * again on its own, in either direction, until the owner pairs it by hand (S7).
 */
export function findTombstone(tombstones, origin) {
  const key = originKey(origin);
  return (tombstones ?? []).find((entry) => originKey(entry.origin) === key);
}

/** Records or replaces the tombstone for `origin`; returns the new list. */
export function addTombstone(tombstones, origin, fields) {
  return [
    ...(tombstones ?? []).filter((entry) => entry !== findTombstone(tombstones, origin)),
    { origin: originKey(origin), at: Date.now(), ...fields },
  ];
}

/** Drops the tombstone for `origin`; returns the new list. */
export function clearTombstone(tombstones, origin) {
  const found = findTombstone(tombstones, origin);
  return (tombstones ?? []).filter((entry) => entry !== found);
}

/**
 * Tailnet discovery only asks an unknown, untombstoned computer. A known peer
 * that lost its session (401/403) waits for the owner instead of re-pairing.
 */
export function mayAutoPair(origin, { peers, tombstones }) {
  const key = originKey(origin);
  return !peers.some((peer) => originKey(peer.origin) === key) && !findTombstone(tombstones, key);
}

/**
 * Binds a paired computer to the environmentId its Synara reported (S16): recorded on
 * first contact (an optional state.json field, still version 1), compared afterwards.
 * A different id stays a mismatch until the owner removes and pairs the computer again.
 * Returns `null` for a malformed id, leaving the peer untouched.
 */
export function bindPeerEnvironment(peer, environmentId) {
  if (typeof environmentId !== "string" || !identifierPattern.test(environmentId)) return null;
  if (typeof peer.environmentId !== "string") {
    peer.environmentId = environmentId;
    return "recorded";
  }
  return peer.environmentId === environmentId ? "match" : "mismatch";
}

// Peer credentials at rest (S3). The desktop app hands the companion a 32-byte
// key protected by the OS keychain/DPAPI; without one, state stays plaintext (0600).
const secretFields = ["token", "bridgeToken"];
const sealedSuffix = "Sealed";

/** Parses the base64url key the desktop app sends; anything else is no key. */
export function parseStateKey(value) {
  const key = Buffer.from(String(value ?? "").trim(), "base64url");
  return key.length === 32 ? key : undefined;
}

export function sealSecret(value, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return "v1." + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** The plaintext, or undefined for a wrong key, tampering or an unknown format. */
export function openSecret(sealed, key) {
  if (typeof sealed !== "string" || !sealed.startsWith("v1.")) return undefined;
  const raw = Buffer.from(sealed.slice(3), "base64url");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

const secretRecords = (state) => [...(state.peers ?? []), ...(state.tombstones ?? [])];

/**
 * Loaded state: a plaintext field wins (only a version that knew the real
 * token writes it), else the sealed copy is opened. A sealed copy that cannot
 * be opened (no key, other key) is kept untouched so a later run still can.
 */
export function revealPeerSecrets(state, key) {
  for (const record of secretRecords(state))
    for (const field of secretFields) {
      const sealedField = field + sealedSuffix;
      if (typeof record[field] === "string") delete record[sealedField];
      else if (key && record[sealedField] !== undefined) {
        const value = openSecret(record[sealedField], key);
        if (value === undefined) continue;
        record[field] = value;
        delete record[sealedField];
      }
    }
  return state;
}

/** Copy of `state` to write: every known peer secret gets a sealed field. */
export function sealPeerSecrets(state, key) {
  if (!key) return state;
  const seal = (record) => {
    const copy = { ...record };
    for (const field of secretFields)
      if (typeof record[field] === "string")
        copy[field + sealedSuffix] = sealSecret(record[field], key);
    // ponytail: plaintext kept next to the sealed copy for one release so the
    // previous version still opens state.json; the next release drops it here.
    return copy;
  };
  return {
    ...state,
    ...(state.peers ? { peers: state.peers.map(seal) } : {}),
    ...(state.tombstones ? { tombstones: state.tombstones.map(seal) } : {}),
  };
}

const maintenanceGrantMs = 30 * 86400_000;
const grantors = new Set(["local", "owner-device"]);

/**
 * Lets the computer behind bridge session `device` update this one for 30
 * days (D-110). Only the admin socket calls this: a peer never grants itself.
 */
export function grantMaintenance(device, grantedBy = "local", now = Date.now()) {
  if (device?.kind !== "peer")
    throw new Error("Only a paired computer can get a maintenance grant.");
  if (!grantors.has(grantedBy)) throw new Error("Invalid maintenance grantor.");
  device.maintenanceGrant = { grantedAt: now, expiresAt: now + maintenanceGrantMs, grantedBy };
  return device.maintenanceGrant;
}

/** The live grant of bridge session `peerId`; an expired one counts as none. */
export function maintenanceGrantFor(devices, peerId, now = Date.now()) {
  const device = devices.find(
    (entry) => entry.id === peerId && entry.kind === "peer" && entry.expiresAt > now,
  );
  const grant = device?.maintenanceGrant;
  return grant && grant.expiresAt > now ? grant : null;
}

/** A tombstoned computer loses every maintenance grant it held here. */
export function dropMaintenanceGrants(devices, origin) {
  const key = originKey(origin);
  for (const device of devices)
    if (device.hubOrigin && originKey(device.hubOrigin) === key) delete device.maintenanceGrant;
}
