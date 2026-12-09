// Local bridge (`/mobile/bridge/<peerId>/ws`): the desktop backend reaches a paired
// computer through this companion, which holds the peer's bridge credential. The
// backend proves itself with the per-launch secret file (never an env value), and
// the renderer never sees any peer credential.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";
import { WebSocket } from "ws";
import { assertPrivateWindowsPaths } from "./windows.mjs";

/** Env var carrying the path (never the value) of the per-launch bridge secret. */
export const BRIDGE_SECRET_FILE_ENV = "SYNARA_MOBILE_BRIDGE_SECRET_FILE";
/** Header the local backend presents the bridge secret in. */
export const BRIDGE_SECRET_HEADER = "x-synara-bridge-secret";
/** Same frame ceiling as the `/ws` relay; never the 64 KiB alert link's. */
export const BRIDGE_MAX_PAYLOAD = 16 * 1024 * 1024;

const bridgePrefix = "/mobile/bridge/";
const peerIdPattern = /^[\w.:-]{1,256}$/;
const linkPattern = /^([^/]+)(\/ws(?:\/bootstrap)?)$/;
/**
 * The feature socket's compatibility query (`WS_COMPATIBILITY_QUERY`), the only client
 * input a bridge link carries on: the remote's `/ws` refuses a session without it.
 */
const compatibilityKeys = [
  "x-synara-client-build",
  "x-synara-protocol-epoch",
  "x-synara-protocol-revision",
  "x-synara-server-instance",
];

/**
 * Which socket a bridge link reaches on the remote Synara: `/ws` (the feature socket) or
 * `/ws/bootstrap` (negotiation only). `null` when `url` is not a well-formed bridge link.
 */
export function bridgeLinkPath(url) {
  const pathname = String(url ?? "").split("?")[0];
  if (!pathname.startsWith(bridgePrefix)) return null;
  return linkPattern.exec(pathname.slice(bridgePrefix.length))?.[2] ?? null;
}

const peerRoutePaths = new Map([
  ["/mobile/peer/ws", "/ws"],
  ["/mobile/peer/ws/bootstrap", "/ws/bootstrap"],
]);
/** The remote Synara socket a `/mobile/peer/ws[/bootstrap]` upgrade reaches, else `null`. */
export function peerRouteTargetPath(url) {
  return peerRoutePaths.get(String(url ?? "").split("?")[0]) ?? null;
}

/** Copies only the compatibility query from the client's `url` onto `target` (a URL). */
export function forwardCompatibilityQuery(url, target) {
  const query = new URL(String(url ?? ""), "http://bridge.invalid").searchParams;
  for (const key of compatibilityKeys) {
    const value = query.get(key);
    if (value !== null) target.searchParams.set(key, value);
  }
  return target;
}

/**
 * `undefined` when `url` is not a bridge route, `null` when it is one but malformed,
 * otherwise the decoded peer id.
 */
export function bridgePeerId(url) {
  const pathname = String(url ?? "").split("?")[0];
  if (!pathname.startsWith(bridgePrefix)) return undefined;
  const match = linkPattern.exec(pathname.slice(bridgePrefix.length));
  if (!match) return null;
  let id;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return peerIdPattern.test(id) ? id : null;
}

export function isLoopbackAddress(address) {
  if (typeof address !== "string") return false;
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  if (isIP(plain) === 4) return plain.split(".")[0] === "127";
  return plain === "::1";
}

// chmod does not restrict a Windows ACL: prove the secret's directory and file are owner-private
// (asynchronously, so relays keep flowing) before trusting it. One success per path is cached;
// the file is per launch and the desktop narrows its DACL before writing it.
const privateSecretPaths = new Map();
function assertPrivateSecretPath(path, assertPrivatePaths) {
  let pending = privateSecretPaths.get(path);
  if (!pending) {
    pending = assertPrivatePaths([dirname(path), path]);
    privateSecretPaths.set(path, pending);
    pending.catch(() => privateSecretPaths.delete(path));
  }
  return pending;
}

/** The current secret, or `null` while the file is absent, unreadable, not private or too short. */
export async function readBridgeSecret(
  path,
  { platform = process.platform, assertPrivatePaths = assertPrivateWindowsPaths } = {},
) {
  if (!path) return null;
  try {
    if (platform === "win32") await assertPrivateSecretPath(path, assertPrivatePaths);
    const value = (await readFile(path, "utf8")).trim();
    return value.length >= 32 ? value : null;
  } catch {
    return null;
  }
}

const digest = (value) => createHash("sha256").update(value).digest();
export function bridgeSecretMatches(expected, presented) {
  if (typeof expected !== "string" || typeof presented !== "string") return false;
  return timingSafeEqual(digest(expected), digest(presented));
}

/** A code `ws` may send: forwarded as is, otherwise (1005/1006/1015, out of range) 1012. */
export function bridgeCloseCode(code) {
  return code === 1000 ||
    code === 1001 ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1012;
}

/**
 * Relays frames both ways without parsing them. Backpressure past the payload ceiling
 * closes the sender with 1013; either side closing closes the other with an explicit code.
 */
export function relayBridge(client, target, { maxBuffered = BRIDGE_MAX_PAYLOAD } = {}) {
  const relay = (from, to) =>
    from.on("message", (data, binary) => {
      if (to.readyState !== WebSocket.OPEN || to.bufferedAmount > maxBuffered) {
        from.close(1013, "Reconnect");
        to.terminate();
        return;
      }
      to.send(data, { binary });
    });
  relay(client, target);
  relay(target, client);
  const finish = (to, code, fallback) => {
    if (to.readyState === WebSocket.CONNECTING || to.readyState === WebSocket.OPEN)
      to.close(bridgeCloseCode(code), fallback);
  };
  // `ws` always follows an error with `close` (1006), which then sets the other side's code.
  client.on("error", () => {});
  target.on("error", () => {});
  client.on("close", (code) => finish(target, code, "Bridge client closed"));
  target.on("close", (code) => finish(client, code, "Peer disconnected"));
}

/** Path the local backend subscribes to for the peer link states (`peer.state`). */
export const BRIDGE_EVENTS_PATH = "/mobile/bridge/events";
/** Env var with the offline deadline, in milliseconds, of the peer link heartbeat. */
export const BRIDGE_DEADLINE_ENV = "SYNARA_MOBILE_BRIDGE_DEADLINE_MS";
export const BRIDGE_DEADLINE_MS = 15_000;
export const BRIDGE_BACKOFF_BASE_MS = 1_000;
export const BRIDGE_BACKOFF_CAP_MS = 60_000;

/** The heartbeat deadline from `env`: integer milliseconds within 3 s..2 min, else the default. */
export function bridgeDeadlineMs(env = process.env) {
  const value = Number(env[BRIDGE_DEADLINE_ENV]);
  return Number.isInteger(value) && value >= 3_000 && value <= 120_000 ? value : BRIDGE_DEADLINE_MS;
}

/**
 * Exponential backoff with equal jitter: attempt `n` waits between half and all of
 * `min(cap, base * 2^n)`, so the floor keeps growing while peers do not retry in step.
 */
export function bridgeBackoffDelay(
  attempt,
  { baseMs = BRIDGE_BACKOFF_BASE_MS, capMs = BRIDGE_BACKOFF_CAP_MS, random = Math.random } = {},
) {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.min(Math.max(0, attempt), 30));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

/**
 * Keeps one peer link up: reconnects with `bridgeBackoffDelay` and declares the link
 * offline when nothing is heard within `deadlineMs` (pinged every third of it).
 * `connect(session)` opens one attempt and returns `{ ping(), terminate() }`; it reports
 * back through `session.opened()`, `session.heard()` (any frame or pong) and
 * `session.closed({ unauthorized, expired })`, and stale sessions are ignored.
 * `onState` receives each change of `connecting`, `online`, `offline`, `reconnecting`,
 * `unauthorized` or `expired`. An expired link stops retrying: only its owner renews it.
 * Alerts raised while the link is down are not replayed.
 */
export function superviseBridgeLink({
  connect,
  onState = () => {},
  deadlineMs = BRIDGE_DEADLINE_MS,
  backoff = {},
}) {
  let stopped = false;
  let attempt = 0;
  let current;
  let retryTimer;
  let state;
  const emit = (next, extra = {}) => {
    if (state === next) return;
    state = next;
    onState({ state: next, at: Date.now(), ...extra });
  };
  const schedule = () => {
    const delay = bridgeBackoffDelay(attempt++, backoff);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      // An unauthorized link keeps that state while it retries.
      if (state !== "unauthorized") emit("reconnecting", { attempt });
      open();
    }, delay);
    return delay;
  };
  const open = () => {
    if (stopped) return;
    let done = false;
    let isOpen = false;
    let pingTimer;
    let deadline;
    let controls;
    const live = () => !stopped && !done && current === session;
    const teardown = () => {
      done = true;
      clearInterval(pingTimer);
      clearTimeout(deadline);
    };
    const arm = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        if (!live()) return;
        controls?.terminate();
        session.closed();
      }, deadlineMs);
    };
    const session = {
      opened() {
        if (!live() || isOpen) return;
        isOpen = true;
        attempt = 0;
        emit("online");
        arm();
        pingTimer = setInterval(
          () => live() && controls?.ping(),
          Math.max(1, Math.floor(deadlineMs / 3)),
        );
      },
      heard() {
        if (live() && isOpen) arm();
      },
      closed({ unauthorized = false, expired = false } = {}) {
        if (!live()) return;
        teardown();
        if (expired) {
          emit("expired");
          return;
        }
        if (unauthorized) emit("unauthorized");
        else emit("offline");
        schedule();
      },
      teardown,
    };
    current = session;
    controls = connect(session);
  };
  emit("connecting");
  open();
  return {
    get state() {
      return state;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retryTimer);
      current?.teardown();
    },
  };
}
