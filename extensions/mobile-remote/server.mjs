import http from "node:http";
import https from "node:https";
import { readFileSync, unlinkSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import {
  openStore,
  hash,
  secret,
  defaults,
  validatePreferences,
  validateSubscription,
} from "./lib/store.mjs";
import { createPush } from "./lib/push.mjs";
import { watchSynara } from "./lib/synara-events.mjs";
import { createUpstreamResolver } from "./lib/desktop-upstream.mjs";
import { adminAddress } from "./lib/admin.mjs";
import { acquireProcessLock } from "./lib/process-lock.mjs";
import {
  hostCookieName,
  bridgeCookieName,
  hostUrl,
  matesHostUrl,
  addTombstone,
  bindPeerEnvironment,
  clearTombstone,
  findTombstone,
  dropMaintenanceGrants,
  grantMaintenance,
  maintenanceGrantFor,
  mayAutoPair,
  pairWithPeer,
  parseStateKey,
  pairWithTailnetPeer,
  peerEvent,
  safeTarget,
} from "./lib/peers.mjs";
import { ensureServe, tailnetStatus } from "./lib/tailscale.mjs";
import {
  BRIDGE_MAX_PAYLOAD,
  BRIDGE_SECRET_FILE_ENV,
  BRIDGE_SECRET_HEADER,
  bridgeLinkPath,
  BRIDGE_EVENTS_PATH,
  bridgeDeadlineMs,
  bridgePeerId,
  forwardCompatibilityQuery,
  bridgeSecretMatches,
  peerRouteTargetPath,
  isLoopbackAddress,
  readBridgeSecret,
  relayBridge,
  superviseBridgeLink,
} from "./lib/bridge.mjs";
import {
  attestedPeerActor,
  WS_PEER_ACTOR_HEADER,
  WS_PEER_ROUTE_HEADER,
  WS_SESSION_SCOPE_HEADER,
  WS_SESSION_SCOPE_PEER,
} from "./lib/peer-scope.mjs";
import {
  readHubOptions,
  hubPeerUrl,
  hubPeerRoute,
  hubPeerMcpUrl,
  hubBridgeRequest,
  bridgeRoutes,
  peerHubBridge,
  bridgeFallsBack,
  HUB_BRIDGE_PATH,
  HUB_BRIDGE_TARGET_HEADER,
  createHubRouteLimiter,
  hubPairingFetch,
  hubClientAddress,
  confirmHubDesktopPeer,
} from "./lib/hub.mjs";
import { readVpsConnection } from "./lib/vps-connection.mjs";
import { startVpsTunnel } from "./lib/vps-tunnel.mjs";

const root = dirname(fileURLToPath(import.meta.url));
// The desktop app sends the state key as the first stdin line: never env or argv.
function readStateKey() {
  if (process.env.SYNARA_MOBILE_STATE_KEY_STDIN !== "1") return undefined;
  return new Promise((done) => {
    let line = "";
    const finish = () => {
      process.stdin.off("data", onData).off("end", finish).pause();
      done(parseStateKey(line.split("\n")[0]));
    };
    const onData = (chunk) => {
      line += chunk;
      if (line.includes("\n") || line.length > 256) finish();
    };
    process.stdin.setEncoding("utf8").on("data", onData).on("end", finish);
  });
}
const hub = readHubOptions();
const directory = resolve(process.env.SYNARA_MOBILE_HOME ?? join(homedir(), ".synara-mobile"));
const vpsConnection = hub.enabled ? null : readVpsConnection(directory);
// Without an explicit origin, serve this computer's own MagicDNS name on :8443.
// If Tailscale is not ready at login, let the desktop supervisor retry. A
// localhost fallback would permanently reject the real tailnet host on recovery.
const automaticOrigin = !vpsConnection && !process.env.SYNARA_MOBILE_ORIGIN;
const startupTailnet = automaticOrigin ? await tailnetStatus() : null;
const publicUrl = new URL(
  vpsConnection?.publicOrigin ??
    process.env.SYNARA_MOBILE_ORIGIN ??
    `https://${startupTailnet.dnsName}:8443`,
);
const configuredUpstream = process.env.SYNARA_MOBILE_UPSTREAM?.trim() || undefined;
const upstreamResolver = hub.enabled
  ? null
  : createUpstreamResolver({
      upstream: configuredUpstream,
      token: process.env.SYNARA_MOBILE_UPSTREAM_TOKEN,
    });
const port = Number(process.env.SYNARA_MOBILE_PORT ?? 58091);
if (
  publicUrl.protocol !== "https:" ||
  publicUrl.pathname !== "/" ||
  publicUrl.search ||
  publicUrl.hash ||
  publicUrl.username ||
  publicUrl.password
) {
  throw new Error("SYNARA_MOBILE_ORIGIN must be an HTTPS origin");
}
const store = openStore(directory, { key: await readStateKey() });
const lock = join(directory, "server.lock");
const processLock = acquireProcessLock(lock, { entryPath: fileURLToPath(import.meta.url) });
process.on("exit", processLock.release);
const { state, save } = store;
// Owner challenges and browser tickets are separate from phone pairing and never persisted.
const desktopChallenges = new Map();
const desktopTickets = new Map();
const DESKTOP_PAIRING_TTL = 30_000;
function desktopSecret(entries, value) {
  const now = Date.now();
  for (const [key, item] of entries) if (item.expiresAt <= now) entries.delete(key);
  if (entries.size >= 64) throw new Error("Too many desktop pairing requests");
  const code = secret();
  entries.set(hash(code), { ...value, expiresAt: now + DESKTOP_PAIRING_TTL });
  return code;
}
function consumeDesktopSecret(entries, code, hubOrigin) {
  if (typeof code !== "string" || code.length > 128) return false;
  const key = hash(code);
  const entry = entries.get(key);
  if (!entry || entry.expiresAt <= Date.now() || (hubOrigin && entry.hubOrigin !== hubOrigin))
    return false;
  entries.delete(key);
  return true;
}
state.peers ??= [];
const localName = (process.env.SYNARA_MOBILE_NAME || startupTailnet?.name || hostname()).slice(
  0,
  40,
);
const localOs = { darwin: "macOS", win32: "windows", linux: "linux" }[process.platform];
if (process.platform === "win32") state.adminToken ??= secret();
// A device's role comes from the code its issuer minted or from the route, never
// from the request body. A device without `kind` is a legacy owner.
function newPairing(kind = "phone") {
  const code = secret();
  state.pairing = { hash: hash(code), expiresAt: Date.now() + 15 * 60_000, kind };
  save();
  return `${publicUrl.origin}/mobile#pair=${code}`;
}
state.devices = state.devices.filter((device) => device.expiresAt > Date.now());
save();
const push = createPush(store, publicUrl.origin);
let monitor = { state: hub.enabled ? "hub" : "connecting" };
const eventClients = new Set();
const mateEventClients = new Set();
const hasMateSubscription = () =>
  state.devices.some((device) => device.matesPush?.subscription && device.expiresAt > Date.now());
const stopMonitor = hub.enabled
  ? () => {}
  : watchSynara({
      resolveUpstream: () => upstreamResolver.resolve(),
      scope: configuredUpstream ? new URL(configuredUpstream).origin : "synara-desktop",
      onDisconnect: () => upstreamResolver.invalidate(),
      wantsMates: () => mateEventClients.size > 0 || hasMateSubscription(),
      checkpoint: state.checkpoint,
      saveCheckpoint(checkpoint) {
        state.checkpoint = checkpoint;
        save();
      },
      onEvent: (event) => {
        // With peers configured, a local alert must also switch the phone back here.
        const switchHost = event.kind === "mates" ? matesHostUrl : hostUrl;
        push.enqueue(
          state.peers.length ? { ...event, url: switchHost("local", event.url) } : event,
        );
        const message = JSON.stringify(event);
        for (const client of event.kind === "mates" ? mateEventClients : eventClients)
          if (client.readyState === WebSocket.OPEN) client.send(message);
      },
      onSeen: (threadId) => push.close(threadId),
      onStatus: (status) => {
        monitor = status;
      },
    });

const cookieName = "synara-mobile";
function readCookie(req, name) {
  return req.headers.cookie
    ?.split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(name + "="))
    ?.slice(name.length + 1);
}
function selectedPeer(req) {
  const id = readCookie(req, hostCookieName);
  return id && state.peers.find((peer) => peer.id === id);
}
/**
 * The live session behind the request's device cookie, with its `kind`. A
 * bridge credential (`kind: peer`) presented here is refused by every caller:
 * it opens `/mobile/peer/ws` only, never `/ws*`, alerts or proxied HTTP (D1a).
 */
function deviceFor(req) {
  const token = readCookie(req, cookieName);
  return (
    token &&
    state.devices.find(
      (device) => device.tokenHash === hash(token) && device.expiresAt > Date.now(),
    )
  );
}
/** The live bridge-only session (`kind: peer`) behind the request's bridge cookie. */
function bridgeDeviceFor(req) {
  const token = readCookie(req, bridgeCookieName);
  return (
    token &&
    state.devices.find(
      (entry) =>
        entry.kind === "peer" && entry.tokenHash === hash(token) && entry.expiresAt > Date.now(),
    )
  );
}
function cookie(token, age = 90 * 86400) {
  return `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
}
// Every computer's UI shares this origin. Keep it out of other sites' frames,
// leaving same-origin framing for the app's hosted workspace panels.
const htmlPolicy = "frame-ancestors 'self'; base-uri 'self'; object-src 'none'";
/** Adds CSP and nosniff to HTML responses; an upstream CSP is kept, so both apply. */
function secureHeaders(headers) {
  const type = headers["content-type"] ?? headers["Content-Type"];
  if (!String(type).includes("text/html")) return headers;
  const upstream = headers["content-security-policy"];
  return {
    ...headers,
    "content-security-policy": upstream ? [upstream, htmlPolicy].flat() : htmlPolicy,
    "x-content-type-options": "nosniff",
  };
}

// A computer pairing gets a second, bridge-only session (`kind: peer`) next to
// the phone session it proxies with, so the bridge never holds the phone's power.
function bridgeCookie(fields = {}) {
  const token = secret();
  state.devices.push({
    id: randomUUID(),
    tokenHash: hash(token),
    kind: "peer",
    name: "Bridge",
    expiresAt: Date.now() + 90 * 86400_000,
    preferences: { ...defaults },
    ...fields,
  });
  return `${bridgeCookieName}=${token}; Path=/mobile/peer; HttpOnly; Secure; SameSite=Strict; Max-Age=${90 * 86400}`;
}
function json(res, status, value, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(value));
}
// The desktop app opens this companion directly on loopback. Requests relayed
// by Tailscale Serve carry its identity headers and keep the public origin.
const loopbackHost = `127.0.0.1:${port}`;
let tailnetOrigin;
let readingTailnetOrigin = false;
async function refreshTailnetOrigin() {
  if (!vpsConnection || readingTailnetOrigin || stopping) return;
  readingTailnetOrigin = true;
  try {
    const tailnet = await tailnetStatus();
    const name = tailnet.dnsName.toLowerCase();
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+ts\.net$/.test(name))
      throw new Error("Invalid local Tailscale hostname");
    let origin = new URL(`https://${name}:8443`);
    const configured = URL.parse(process.env.SYNARA_MOBILE_ORIGIN ?? "");
    if (
      configured?.protocol === "https:" &&
      configured.hostname === name &&
      configured.pathname === "/" &&
      !configured.username &&
      !configured.password &&
      !configured.search &&
      !configured.hash
    )
      origin = configured;
    if (!stopping) tailnetOrigin = origin;
  } catch {
    if (!stopping) tailnetOrigin = undefined;
  } finally {
    readingTailnetOrigin = false;
  }
}
function publicOriginFor(req) {
  if (req.headers.host === publicUrl.host) return publicUrl;
  if (req.headers.host === tailnetOrigin?.host) return tailnetOrigin;
}
function fromDesktop(req) {
  return (
    !hub.enabled &&
    req.headers.host === loopbackHost &&
    !Object.keys(req.headers).some(
      (key) => key.startsWith("tailscale-") || key.startsWith("x-forwarded-"),
    )
  );
}
function safeOrigin(req) {
  const origin = publicOriginFor(req);
  return (
    Boolean(origin && req.headers.origin === origin.origin) ||
    (req.headers.host === loopbackHost && req.headers.origin === publicUrl.origin) ||
    (fromDesktop(req) && req.headers.origin === `http://${loopbackHost}`)
  );
}
async function body(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 16_384) throw new Error("Request too large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const sockets = new Map();
const peerSockets = new Map();
const peerRequests = new Map();
const pendingNonces = new Set();
function limited(req) {
  const key = hub.enabled
    ? hubClientAddress(req, hub.trustedProxyHops)
    : (req.headers["tailscale-user-login"] ?? req.socket.remoteAddress);
  if (hub.enabled && !attempts.has(key) && attempts.size >= 10_000) return true;
  const current = attempts.get(key) ?? { count: 0, until: Date.now() + 60_000 };
  if (current.until < Date.now()) {
    current.count = 0;
    current.until = Date.now() + 60_000;
  }
  attempts.set(key, current);
  return ++current.count > 10;
}
const attempts = new Map();
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
const assetMap = {
  "/mates/install": ["index.html", "text/html; charset=utf-8"],
  "/mates/launch": ["index.html", "text/html; charset=utf-8"],
  "/mates/manifest.webmanifest": ["mates.webmanifest", "application/manifest+json"],
  "/mates/icon-192.png": ["mates-192.png", "image/png"],
  "/mates/icon-512.png": ["mates-512.png", "image/png"],
  "/mates/sw.js": ["sw.js", "text/javascript"],
  "/mobile": ["index.html", "text/html; charset=utf-8"],
  "/mobile/": ["index.html", "text/html; charset=utf-8"],
  "/mobile/computers": ["computers.html", "text/html; charset=utf-8"],
  "/mobile/computers.js": ["computers.js", "text/javascript"],
  "/mobile/app.js": ["app.js", "text/javascript"],
  "/mobile/style.css": ["style.css", "text/css"],
  "/mobile/install.js": ["install.js", "text/javascript"],
  "/mobile/theme.js": ["theme.js", "text/javascript"],
  "/mobile/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/mobile/icon.svg": ["icon.svg", "image/svg+xml"],
  "/mobile/app-icon.svg": ["app-icon.svg", "image/svg+xml"],
  "/mobile/icon-192.png": ["icon-192.png", "image/png"],
  "/mobile/icon-512.png": ["icon-512.png", "image/png"],
  "/mobile/icon.png": ["icon.png", "image/png"],
  "/mobile/apple-touch-icon.png": ["apple-touch-icon.png", "image/png"],
  "/mobile/sw.js": ["sw.js", "text/javascript"],
};
function matesHead(html) {
  return html
    .replace(/<title>[^<]*<\/title>/, "<title>Mates</title>")
    .replace("/mobile/manifest.webmanifest", "/mates/manifest.webmanifest")
    .replaceAll(/href="\/(?:mobile\/)?apple-touch-icon.png"/g, 'href="/mates/icon-192.png"')
    .replace("</head>", '<meta name="apple-mobile-web-app-title" content="Mates"></head>');
}
function proxyHeaders(req, target) {
  const upstream = new URL(target.origin);
  const headers = {
    ...req.headers,
    host: upstream.host,
    origin: upstream.origin,
    "accept-encoding": "identity",
  };
  // Proxy only the target's cookies. Pairing credentials never reach Synara.
  if (headers.cookie)
    headers.cookie = headers.cookie
      .split(";")
      .filter(
        (s) =>
          ![cookieName, hostCookieName, bridgeCookieName].some((name) =>
            s.trim().startsWith(name + "="),
          ),
      )
      .join(";");
  delete headers.forwarded;
  // Only a bridge hop attests a peer actor, rebuilding it from scratch (BOTN-D09).
  delete headers[WS_PEER_ACTOR_HEADER];
  for (const key of Object.keys(headers))
    if (key.startsWith("x-forwarded-") || key.startsWith("tailscale-")) delete headers[key];
  return headers;
}
// A document navigation, as opposed to API/XHR traffic that expects JSON.
function pageRequest(req) {
  return req.method === "GET" && String(req.headers.accept).includes("text/html");
}
// The standalone PWA has no URL bar, so raw JSON on a page navigation is a dead end.
function redirect(res, location) {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}
function offline(req, res) {
  if (pageRequest(req)) {
    res.writeHead(
      503,
      secureHeaders({
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Retry-After": "2",
      }),
    );
    return res.end(
      '<!doctype html><html lang="pt-BR"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="2"><title>Synara</title><style>html{color-scheme:light dark;font:16px system-ui}body{display:grid;min-height:90vh;place-items:center;margin:0;background:#101010;color:#ededed}main{max-width:28rem;padding:2rem;text-align:center}p{color:#a1a1a1}a{color:inherit}</style><main><h1>Reconectando ao Synara</h1><p>A conexão com o computador está temporariamente indisponível. Esta tela reconecta automaticamente.</p><a href="/mobile">Escolher outro computador</a></main></html>'.replace(
        "/mobile",
        fromDesktop(req) ? "/mobile/computers" : "/mobile",
      ),
    );
  }
  return json(
    res,
    503,
    { error: "Synara connection is temporarily unavailable" },
    { "Retry-After": "2" },
  );
}
function peerHeaders(req, peer) {
  const headers = proxyHeaders(req, peer);
  headers.cookie = [headers.cookie, `${cookieName}=${peer.token}`].filter(Boolean).join("; ");
  return headers;
}
function peerUrl(peer, path, method) {
  const requested = new URL(path, publicUrl);
  const route = requested.pathname + requested.search;
  return hub.enabled
    ? hubPeerUrl(hub.targets, peer.origin, route, method)
    : new URL(route, peer.origin);
}
const hubRouteLimited = createHubRouteLimiter();
// Hub only: the forwarded path must be listed, and each client has a budget per route.
function hubPeerRefusal(req, upgrade = false) {
  if (!hub.enabled) return 0;
  const route = hubPeerRoute(req.url, req.method);
  if (!route || (upgrade && route.name !== "ws")) return 404;
  return hubRouteLimited(hubClientAddress(req, hub.trustedProxyHops), route) ? 429 : 0;
}
const threadStates = new Set(["running", "interrupted", "completed", "error"]);
const peerText = (value, max) =>
  typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
/** A peer's own thread metadata, fetched with this hub's device session (never a bridge credential). */
async function peerThreads(peer) {
  const target = peerUrl(peer, "/mobile/api/threads?scope=local");
  return new Promise((resolve, reject) => {
    const request = (target.protocol === "https:" ? https : http).request(
      target,
      {
        headers: {
          host: new URL(peer.origin).host,
          origin: peer.origin,
          accept: "application/json",
          cookie: `${cookieName}=${peer.token}`,
        },
        timeout: 5000,
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`HTTP ${response.statusCode}`));
          return;
        }
        let bytes = 0;
        const chunks = [];
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > 2 * 1024 * 1024) request.destroy(new Error("Peer response too large"));
          else chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            const { threads } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!Array.isArray(threads)) throw new Error("Invalid peer threads");
            // Peer output is untrusted: keep typed, bounded metadata only.
            resolve(
              threads
                .slice(0, 2000)
                .filter(
                  (thread) =>
                    peerText(thread?.id, 512) === thread?.id &&
                    Number.isFinite(Date.parse(thread.updatedAt)),
                )
                .map((thread) => ({
                  id: thread.id,
                  title: peerText(thread.title, 160) ?? "",
                  projectId: peerText(thread.projectId, 512),
                  project: peerText(thread.project, 160),
                  state: threadStates.has(thread.state) ? thread.state : null,
                  approval: thread.approval === true,
                  input: thread.input === true,
                  updatedAt: String(thread.updatedAt).slice(0, 64),
                })),
            );
          } catch (error) {
            reject(error);
          }
        });
        response.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy(new Error("Peer timed out")));
    request.on("error", reject);
    request.end();
  });
}
const hostedMcpPath = "/mcp/external";
const hostedMcpBodyLimit = 1024 * 1024;
const hostedMcpResponseLimit = 2 * 1024 * 1024;
const hostedMcpRequests = new Set();
let hostedMcpInFlight = 0;
function hostedMcpError(res, status, message) {
  return json(
    res,
    status,
    { jsonrpc: "2.0", id: null, error: { code: -32000, message } },
    {
      ...(status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
      ...(status === 405 ? { Allow: "POST" } : {}),
    },
  );
}
function readHostedMcpBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let settled = false;
    const chunks = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off("data", data);
      req.off("end", end);
      req.off("aborted", failed);
      if (error) {
        req.resume();
        reject(error);
      } else resolve(value);
    };
    const data = (chunk) => {
      bytes += chunk.length;
      if (bytes > hostedMcpBodyLimit) finish(413);
      else chunks.push(chunk);
    };
    const end = () => {
      const value = Buffer.concat(chunks);
      try {
        JSON.parse(value.toString("utf8"));
        finish(null, value);
      } catch {
        finish(400);
      }
    };
    const failed = () => finish(400);
    const timer = setTimeout(() => finish(408), 10_000);
    timer.unref();
    req.on("data", data);
    req.on("end", end);
    req.on("error", failed);
    req.on("aborted", failed);
  });
}
function forwardHostedMcp(res, targetUrl, headers, payload, peerId) {
  return new Promise((resolve) => {
    let finished = false;
    const complete = () => {
      if (finished) return false;
      finished = true;
      clearTimeout(timer);
      res.off("close", disconnected);
      resolve();
      return true;
    };
    const unavailable = () => {
      if (complete() && !res.destroyed) hostedMcpError(res, 503, "Synara computer is unavailable.");
    };
    const target = http.request(targetUrl, { method: "POST", headers }, (response) => {
      if (response.statusCode === 202) {
        if (complete()) res.writeHead(202, { "Cache-Control": "no-store" }).end();
        target.destroy();
        return;
      }
      if (
        ![200, 400, 401, 403, 404, 405, 409, 413, 429].includes(response.statusCode) ||
        !String(response.headers["content-type"]).startsWith("application/json")
      ) {
        unavailable();
        target.destroy();
        return;
      }
      let bytes = 0;
      const chunks = [];
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > hostedMcpResponseLimit) {
          unavailable();
          target.destroy();
        } else chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (complete()) json(res, response.statusCode, value);
        } catch {
          unavailable();
        }
      });
      response.on("error", unavailable);
    });
    const disconnected = () => {
      complete();
      target.destroy();
    };
    const timer = setTimeout(() => target.destroy(), 605_000);
    timer.unref();
    target.on("error", unavailable);
    hostedMcpRequests.add(target);
    target.once("close", () => hostedMcpRequests.delete(target));
    res.on("close", disconnected);
    if (peerId) {
      const requests = peerRequests.get(peerId) ?? new Set();
      requests.add(target);
      peerRequests.set(peerId, requests);
      target.once("close", () => {
        requests.delete(target);
        if (!requests.size) peerRequests.delete(peerId);
      });
    }
    target.end(payload);
  });
}
async function hostedMcp(req, res, url) {
  if (!/^Bearer syn_mcp_v1_[A-Za-z0-9_-]{32,128}$/.test(req.headers.authorization ?? ""))
    return hostedMcpError(res, 401, "A Synara integration credential is required.");
  if (req.method !== "POST") return hostedMcpError(res, 405, "Only POST is supported.");
  if (req.headers.origin && !safeOrigin(req)) return hostedMcpError(res, 403, "Invalid origin.");
  if (url.search) return hostedMcpError(res, 400, "Query parameters are not supported.");
  let peer;
  if (hub.enabled) {
    const id = /^\/mcp\/hosts\/([\w-]{1,64})$/.exec(url.pathname)?.[1];
    peer = id && state.peers.find((entry) => entry.id === id && hub.targets.has(entry.origin));
    if (!peer) return hostedMcpError(res, 404, "Synara computer was not found.");
  } else if (url.pathname !== hostedMcpPath || !deviceFor(req)) {
    return hostedMcpError(res, 401, "A paired Synara hub is required.");
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? ""))
    return hostedMcpError(res, 415, "A JSON request is required.");
  if (Number(req.headers["content-length"] ?? 0) > hostedMcpBodyLimit)
    return hostedMcpError(res, 413, "Request exceeds the 1 MiB limit.");
  if (hostedMcpInFlight >= 8)
    return hostedMcpError(res, 429, "Too many Synara integration requests.");
  hostedMcpInFlight += 1;
  try {
    let payload;
    try {
      payload = await readHostedMcpBody(req);
    } catch (status) {
      return hostedMcpError(
        res,
        status,
        status === 413 ? "Request exceeds the 1 MiB limit." : "Invalid or incomplete JSON request.",
      );
    }
    const targetConfig = peer ? null : await upstreamResolver.resolve();
    const targetUrl = peer
      ? hubPeerMcpUrl(hub.targets, peer.origin)
      : new URL(hostedMcpPath, targetConfig.origin);
    // Only the fixed external gateway receives this bearer; no desktop owner credential is used.
    await forwardHostedMcp(
      res,
      targetUrl,
      {
        Host: peer ? new URL(peer.origin).host : targetUrl.host,
        Origin: peer ? peer.origin : targetUrl.origin,
        Authorization: req.headers.authorization,
        Accept: "application/json",
        "Content-Type": "application/json",
        "Content-Length": payload.length,
        ...(peer ? { Cookie: `${cookieName}=${peer.token}` } : {}),
      },
      payload,
      peer?.id,
    );
  } catch {
    if (!res.headersSent) hostedMcpError(res, 503, "Synara computer is unavailable.");
  } finally {
    hostedMcpInFlight -= 1;
  }
}
// The peer companion already injects the mobile shell into its HTML.
function proxyPeer(req, res, peer) {
  const refusal = hubPeerRefusal(req);
  if (refusal === 404) return json(res, 404, { error: "Not found" });
  if (refusal) return json(res, 429, { error: "Too many requests" }, { "Retry-After": "60" });
  const targetUrl = peerUrl(peer, req.url, req.method);
  const target = (targetUrl.protocol === "https:" ? https : http).request(
    targetUrl,
    { method: req.method, headers: peerHeaders(req, peer) },
    (response) => {
      // A reachable Tailscale daemon can return an empty gateway error while
      // its companion restarts. Keep browser navigation on the reconnect page.
      if ([502, 503, 504].includes(response.statusCode)) {
        response.resume();
        offline(req, res);
        return;
      }
      res.writeHead(
        response.statusCode,
        secureHeaders({ ...response.headers, "cache-control": "no-store" }),
      );
      response.pipe(res);
    },
  );
  const requests = peerRequests.get(peer.id) ?? new Set();
  requests.add(target);
  peerRequests.set(peer.id, requests);
  target.once("close", () => {
    requests.delete(target);
    if (!requests.size) peerRequests.delete(peer.id);
  });
  target.on("error", () => {
    if (!res.headersSent) offline(req, res);
    else res.destroy();
  });
  target.setTimeout(120_000, () => target.destroy());
  req.on("aborted", () => target.destroy());
  req.pipe(target);
}
async function proxy(req, res) {
  const peer = selectedPeer(req);
  if (peer) return proxyPeer(req, res, peer);
  if (hub.enabled) {
    if (pageRequest(req) || (req.method === "GET" && new URL(req.url, publicUrl).pathname === "/"))
      return redirect(res, "/mobile/computers");
    return json(res, 409, { error: "Escolha um computador para continuar." });
  }
  let targetConfig;
  try {
    targetConfig = await upstreamResolver.resolve();
  } catch {
    return offline(req, res);
  }
  const upstream = new URL(targetConfig.origin);
  const requestUrl = new URL(req.url, "http://mobile.invalid");
  const targetUrl = new URL(upstream);
  targetUrl.pathname = requestUrl.pathname;
  targetUrl.search = requestUrl.search;
  // The browser only knows the companion's device cookie. Keep the desktop
  // startup token on this loopback hop so authenticated HTTP routes (uploads,
  // attachments and local previews) receive the same credential as the WS.
  if (targetConfig.token) targetUrl.searchParams.set("token", targetConfig.token);
  const target = http.request(
    targetUrl,
    { method: req.method, headers: proxyHeaders(req, targetConfig) },
    (response) => {
      const headers = secureHeaders({ ...response.headers, "cache-control": "no-store" });
      const isHtml =
        String(headers["content-type"]).includes("text/html") && response.statusCode === 200;
      if (!isHtml) {
        res.writeHead(response.statusCode, headers);
        response.pipe(res);
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) {
          response.destroy();
          if (!res.headersSent) json(res, 502, { error: "Upstream HTML exceeds limit" });
        } else chunks.push(chunk);
      });
      response.on("end", () => {
        if (res.writableEnded) return;
        const html = Buffer.concat(chunks)
          .toString()
          .replace(
            "</head>",
            '<link rel="manifest" href="/mobile/manifest.webmanifest"><link rel="apple-touch-icon" href="/mobile/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="synara-mobile-remote" content="true"><script defer src="/mobile/theme.js"></script><script defer src="/mobile/install.js"></script></head>',
          );
        delete headers["content-length"];
        delete headers["content-encoding"];
        delete headers.etag;
        res.writeHead(response.statusCode, headers);
        res.end(requestUrl.pathname === "/mates" ? matesHead(html) : html);
      });
      response.on("error", () => {
        if (!res.headersSent) json(res, 502, { error: "Synara connection interrupted" });
        else res.destroy();
      });
    },
  );
  target.on("error", () => {
    upstreamResolver.invalidate();
    if (!res.headersSent) offline(req, res);
    else res.destroy();
  });
  target.setTimeout(120_000, () => target.destroy());
  req.on("aborted", () => target.destroy());
  req.pipe(target);
}
const server = http.createServer(async (req, res) => {
  try {
    const origin = publicOriginFor(req);
    if (!origin && req.headers.host !== loopbackHost)
      return json(res, 403, { error: "Invalid host" });
    const url = new URL(req.url, origin ?? publicUrl);
    if (url.origin !== (origin ?? publicUrl).origin)
      return json(res, 400, { error: "Invalid URL" });
    if (deviceFor(req)?.kind === "peer")
      return json(res, 403, { error: "A bridge credential cannot open this route." });
    if (
      (hub.enabled && url.pathname.startsWith("/mcp/hosts")) ||
      (!hub.enabled && url.pathname === hostedMcpPath)
    )
      return await hostedMcp(req, res, url);
    if (!["GET", "HEAD"].includes(req.method) && !safeOrigin(req))
      return json(res, 403, { error: "Invalid origin" });
    if (assetMap[url.pathname] && ["GET", "HEAD"].includes(req.method)) {
      const [file, type] = assetMap[url.pathname];
      res.writeHead(
        200,
        secureHeaders({
          "Content-Type": type,
          "Cache-Control": "no-store",
          "x-content-type-options": "nosniff",
          ...(file === "sw.js"
            ? { "Service-Worker-Allowed": url.pathname === "/mates/sw.js" ? "/mates" : "/" }
            : {}),
        }),
      );
      if (req.method === "HEAD") return res.end();
      const asset = readFileSync(join(root, "public", file));
      return res.end(
        file === "index.html" && url.pathname.startsWith("/mates/")
          ? matesHead(asset.toString())
          : asset,
      );
    }
    // These fixed assets are public. Origin enforcement applies to data and actions.
    if (req.headers.origin && !safeOrigin(req)) return json(res, 403, { error: "Invalid origin" });
    if (url.pathname === "/mobile/api/desktop-pair/verify" && req.method === "POST") {
      const device = deviceFor(req);
      if (hub.enabled || !vpsConnection || !device || limited(req))
        return json(res, 403, { error: "Desktop owner confirmation required" });
      const input = await body(req);
      const hubOrigin = new URL(vpsConnection.tunnelUrl).origin;
      if (
        input.hubOrigin !== hubOrigin ||
        (device.hubOrigin && device.hubOrigin !== hubOrigin) ||
        !consumeDesktopSecret(desktopChallenges, input.nonce, hubOrigin)
      )
        return json(res, 403, { error: "Invalid desktop owner confirmation" });
      device.hubOrigin = hubOrigin;
      save();
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/mobile/api/desktop-pair" && req.method === "POST") {
      if (!hub.enabled || limited(req))
        return json(res, 403, { error: "Desktop pairing unavailable" });
      const input = await body(req);
      const peer = state.peers.find((entry) => entry.origin === input.origin);
      if (
        !peer ||
        !hub.targets.has(peer.origin) ||
        typeof input.nonce !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(input.nonce)
      )
        return json(res, 403, { error: "Unknown desktop owner" });
      if (!(await confirmHubDesktopPeer(hub.targets, peer, input.nonce, publicUrl.origin)))
        return json(res, 403, { error: "Desktop owner was not confirmed" });
      const code = desktopSecret(desktopTickets, {});
      return json(res, 200, { url: `${publicUrl.origin}/mobile#pair=${code}` });
    }
    if (url.pathname === "/mobile/api/pair" && req.method === "POST") {
      if (limited(req)) return json(res, 429, { error: "Espere um minuto e tente novamente." });
      const input = await body(req);
      const desktopTicket = consumeDesktopSecret(desktopTickets, input.code);
      if (
        !desktopTicket &&
        (typeof input.code !== "string" ||
          input.code.length > 128 ||
          !state.pairing ||
          state.pairing.expiresAt < Date.now() ||
          hash(input.code) !== state.pairing.hash)
      ) {
        return json(res, 401, { error: "Link expirado ou já usado. Gere outro link no Mac." });
      }
      // A computer asks for a bridge session too; it takes a second slot.
      const bridge = input.bridge === true;
      if (state.devices.length + (bridge ? 2 : 1) > 32)
        return json(res, 409, { error: "Limite de aparelhos atingido." });
      const token = secret();
      const device = {
        id: randomUUID(),
        tokenHash: hash(token),
        kind: (!desktopTicket && state.pairing.kind) || "phone",
        name: String(input.name || "Meu iPhone").slice(0, 80),
        expiresAt: Date.now() + 90 * 86400_000,
        preferences: { ...defaults },
      };
      state.devices.push(device);
      const cookies = [cookie(token), ...(bridge ? [bridgeCookie({ phoneId: device.id })] : [])];
      if (!desktopTicket) delete state.pairing;
      save();
      return json(res, 200, { ok: true }, { "Set-Cookie": cookies });
    }
    if (url.pathname === "/mobile/api/peer-verify" && req.method === "POST") {
      const { nonce } = await body(req);
      return json(res, pendingNonces.delete(nonce) ? 200 : 404, {});
    }
    if (url.pathname === "/mobile/api/peer-pair" && req.method === "POST") {
      if (hub.enabled) return json(res, 403, { error: "Pair this computer with an owner code." });
      if (limited(req)) return json(res, 429, { error: "Try again in a minute." });
      const input = await body(req);
      const requestingHub = new URL(input.origin);
      const tailnet = await tailnetStatus();
      // Same Tailscale owner, a computer on this tailnet, and the hub itself
      // confirms the nonce over its own HTTPS name.
      if (
        !tailnet.login ||
        req.headers["tailscale-user-login"] !== tailnet.login ||
        requestingHub.protocol !== "https:" ||
        requestingHub.pathname !== "/" ||
        !tailnet.computers.some((computer) => computer.dnsName === requestingHub.hostname) ||
        typeof input.nonce !== "string" ||
        input.nonce.length > 128
      )
        return json(res, 403, { error: "Not a computer of this Tailscale owner." });
      // Declined or removed here: only the owner pairs it again, by hand (S7).
      if (findTombstone(state.tombstones, requestingHub.origin))
        return json(res, 403, { error: "This computer was removed. Pair it with an owner code." });
      const verified = await fetch(new URL("/mobile/api/peer-verify", requestingHub.origin), {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: requestingHub.origin },
        body: JSON.stringify({ nonce: input.nonce }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!verified.ok) return json(res, 403, { error: "Hub did not confirm the request." });
      // A tailnet computer only asks; the owner accepts it here (D2). No token yet.
      const now = Date.now();
      const requests = (state.pendingPeers ?? []).filter((entry) => entry.expiresAt > now);
      if (requests.some((entry) => entry.hubOrigin === requestingHub.origin && entry.acceptedAt)) {
        // The owner accepted: this verified retry redeems it once, so no
        // credential ever waits in state.json for delivery.
        const devices = state.devices.filter((entry) => entry.hubOrigin !== requestingHub.origin);
        if (devices.length + 2 > 32) return json(res, 409, { error: "Device limit reached." });
        state.devices = devices;
        state.pendingPeers = requests.filter((entry) => entry.hubOrigin !== requestingHub.origin);
        const token = secret();
        const phoneId = randomUUID();
        // The phone session the hub proxies with; the bridge session is `kind: peer`.
        const bridge = bridgeCookie({ hubOrigin: requestingHub.origin, phoneId });
        state.devices.push({
          id: phoneId,
          tokenHash: hash(token),
          kind: "phone",
          name: String(input.name || "Hub").slice(0, 80),
          hubOrigin: requestingHub.origin,
          expiresAt: now + 90 * 86400_000,
          preferences: { ...defaults },
        });
        save();
        return json(res, 200, { ok: true }, { "Set-Cookie": [cookie(token), bridge] });
      }
      state.pendingPeers = requests.filter((entry) => entry.hubOrigin !== requestingHub.origin);
      if (state.pendingPeers.length >= 8)
        return json(res, 429, { error: "Too many pending pairing requests." });
      state.pendingPeers.push({
        id: randomUUID(),
        hubOrigin: requestingHub.origin,
        name: String(input.name || "Hub").slice(0, 80),
        requestedAt: now,
        // Matches the requester's discovery backoff, so an online hub keeps it fresh.
        expiresAt: now + 10 * 60_000,
      });
      save();
      return json(res, 202, { pending: true });
    }
    // A computer removing this one revokes both of its sessions here (S7).
    // Only the bridge credential may ask; a phone session cannot.
    if (url.pathname === "/mobile/api/peer/self-revoke" && req.method === "POST") {
      const bridge = bridgeDeviceFor(req);
      if (!bridge) return json(res, 401, { error: "Unknown bridge credential" });
      revokeDevices(new Set([bridge.id, bridge.phoneId]), "Computer removed");
      return json(res, 200, { ok: true });
    }
    const device = deviceFor(req);
    if (url.pathname === "/mobile/api/threads" && req.method === "GET") {
      if (!device) return json(res, 401, { error: "Pair this device first." });
      const local = hub.enabled ? [] : (stopMonitor.threads?.() ?? []);
      // A peer answers with its own threads only, so hubs never fan out recursively.
      if (url.searchParams.get("scope") === "local") return json(res, 200, { threads: local });
      const tag = (computer, threads) =>
        threads.map((thread) => ({
          ...thread,
          computerId: computer.id,
          computer: computer.name,
          url: hostUrl(computer.id, `/${encodeURIComponent(thread.id)}`),
        }));
      const remote = await Promise.all(
        state.peers
          .filter((peer) => peerLinks.get(peer.id)?.online)
          .map(async (peer) => tag(peer, await peerThreads(peer).catch(() => []))),
      );
      const threads = [...tag({ id: "local", name: localName }, local), ...remote.flat()];
      threads.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      return json(res, 200, { threads });
    }
    const matesApp = url.searchParams.get("app") === "mates";
    const pushSettings = matesApp ? device?.matesPush : device;
    if (url.pathname === "/mobile/api/status" && req.method === "GET") {
      const connection = {
        ...(matesApp ? { app: "mates" } : {}),
        hub: hub.enabled,
        computerOrigin: publicUrl.origin,
        hasRemoteComputers: hub.enabled || Boolean(vpsConnection) || state.peers.length > 0,
        ...(vpsConnection ? { hubOrigin: new URL(vpsConnection.tunnelUrl).origin } : {}),
      };
      return json(
        res,
        200,
        device
          ? {
              paired: true,
              name: device.name,
              preferences: device.preferences,
              subscribed: Boolean(pushSettings?.subscription),
              publicKey: push.publicKey,
              monitor,
              lastPushAt: pushSettings?.lastPushAt,
              pushError: pushSettings?.pushError,
              ...connection,
              host: selectedPeer(req)?.id ?? (hub.enabled ? null : "local"),
              hosts: [
                ...(!hub.enabled
                  ? [
                      {
                        id: "local",
                        name: localName,
                        os: localOs,
                        online: monitor.state === "connected",
                      },
                    ]
                  : []),
                ...state.peers.map((peer) => ({
                  id: peer.id,
                  name: peer.name,
                  origin: peer.origin,
                  os: peer.os,
                  online: Boolean(peerLinks.get(peer.id)?.online),
                  error: peerLinks.get(peer.id)?.error,
                })),
              ],
            }
          : { paired: false, ...connection },
      );
    }
    if (!device) {
      if (
        req.method === "GET" &&
        !url.pathname.startsWith("/api/") &&
        !url.pathname.startsWith("/mobile/api/")
      ) {
        const mates = url.pathname === "/mates" || url.pathname.startsWith("/mates/host/");
        res.writeHead(302, {
          Location: mates ? "/mates/install" : "/mobile",
          "Cache-Control": "no-store",
        });
        return res.end();
      }
      return json(res, 401, { error: "Conecte este aparelho primeiro." });
    }
    const hostMatch = /^\/(?:mobile|mates)\/host\/([\w-]{1,64})$/.exec(url.pathname);
    if (hostMatch && req.method === "GET") {
      // The host cookie steers every later request, so only this origin (or a
      // typed URL / notification open) may switch it. Old clients omit the header.
      const site = req.headers["sec-fetch-site"];
      if (site && site !== "same-origin" && site !== "none")
        return json(res, 403, { error: "Invalid origin" });
      const id = hostMatch[1];
      const mates = url.pathname.startsWith("/mates/");
      if (
        (id === "local" && hub.enabled) ||
        (id !== "local" && !state.peers.some((peer) => peer.id === id))
      )
        return pageRequest(req)
          ? redirect(res, mates ? "/mates/install" : "/mobile")
          : json(res, 404, { error: "Computador não encontrado." });
      const target = safeTarget(url.searchParams.get("to"));
      res.writeHead(302, {
        Location: mates && !/^\/mates(?:\?|$)/.test(target) ? "/mates" : target,
        "Cache-Control": "no-store",
        "Set-Cookie": `${hostCookieName}=${id}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${id === "local" ? 0 : 400 * 86400}`,
      });
      return res.end();
    }
    if (url.pathname === "/mobile/api/preferences" && req.method === "POST") {
      if (matesApp) return json(res, 400, { error: "Invalid notification preferences" });
      device.preferences = validatePreferences(await body(req));
      save();
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/mobile/api/subscribe" && req.method === "POST") {
      const subscription = validateSubscription(await body(req));
      const target = matesApp ? (device.matesPush ?? {}) : device;
      if (
        state.devices.some((other) =>
          [other, other.matesPush].some(
            (app) => app !== target && app?.subscription?.endpoint === subscription.endpoint,
          ),
        )
      ) {
        return json(res, 409, {
          error: "Esta inscrição pertence a outro pareamento. Desconecte-o primeiro.",
        });
      }
      target.subscription = subscription;
      delete target.pushError;
      if (matesApp) device.matesPush = target;
      save();
      if (matesApp) refreshMateSubscriptions();
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/mobile/api/unsubscribe" && req.method === "POST") {
      delete pushSettings?.subscription;
      state.outbox = state.outbox.filter(
        (item) => item.deviceId !== device.id || (item.kind === "mates") !== matesApp,
      );
      save();
      if (matesApp) refreshMateSubscriptions();
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/mobile/api/test" && req.method === "POST") {
      if (!pushSettings?.subscription)
        return json(res, 409, { error: "Ative as notificações primeiro." });
      if (Date.now() - (pushSettings.lastTestAt ?? 0) < 10_000)
        return json(res, 429, { error: "Espere alguns segundos." });
      pushSettings.lastTestAt = Date.now();
      push.enqueue(
        {
          id: randomUUID(),
          kind: matesApp ? "mates" : "test",
          title: matesApp ? "Mates conectado" : "Synara conectado",
          body: "As notificações deste iPhone estão prontas.",
          url: matesApp ? "/mates/install" : "/mobile",
        },
        device.id,
      );
      return json(res, 202, { ok: true });
    }
    if (url.pathname === "/mobile/api/logout" && req.method === "POST") {
      state.devices = state.devices.filter((entry) => entry.id !== device.id);
      state.outbox = state.outbox.filter((entry) => entry.deviceId !== device.id);
      save();
      refreshMateSubscriptions();
      for (const ws of sockets.get(device.id) ?? []) ws.close(1008, "Device disconnected");
      return json(res, 200, { ok: true }, { "Set-Cookie": cookie("", 0) });
    }
    if (url.pathname.startsWith("/mobile/"))
      return pageRequest(req) ? redirect(res, "/mobile") : json(res, 404, { error: "Not found" });
    await proxy(req, res);
  } catch (error) {
    if (!res.headersSent) json(res, 400, { error: error.message });
    else res.destroy();
  }
});
server.on("upgrade", async (req, socket, head) => {
  // HTTP releases its error listener before asynchronous discovery and the upstream handshake.
  socket.on("error", () => socket.destroy());
  if (req.url.split("?")[0] === BRIDGE_EVENTS_PATH) {
    await openBridgeEvents(req, socket, head);
    return;
  }
  const bridgePeer = bridgePeerId(req.url);
  if (bridgePeer !== undefined) {
    await openLocalBridge(req, socket, head, bridgePeer);
    return;
  }
  if (hub.enabled && req.url.split("?")[0] === HUB_BRIDGE_PATH) {
    openHubBridge(req, socket, head);
    return;
  }
  // The bridge's only entry (`/mobile/peer/ws`): bridge credential and route header
  // required, phone cookie refused; the session reaches Synara scoped as `peer`.
  // `/mobile/peer/ws/bootstrap` reaches the negotiation socket the same way (DEV-51).
  const bridgePath = peerRouteTargetPath(req.url);
  const bridgeRoute = bridgePath !== null;
  const authenticate = bridgeRoute ? bridgeDeviceFor : deviceFor;
  const device = authenticate(req);
  const events = req.url === "/mobile/events";
  const peerRoute = req.headers[WS_PEER_ROUTE_HEADER];
  if (bridgeRoute) {
    const refusal =
      (!publicOriginFor(req) && !fromDesktop(req)) ||
      !safeOrigin(req) ||
      readCookie(req, cookieName)
        ? "403 Forbidden"
        : !device
          ? "401 Unauthorized"
          : !/^[\w.:-]{1,128}$/.test(peerRoute ?? "")
            ? "400 Bad Request"
            : "";
    if (refusal) {
      socket.end(`HTTP/1.1 ${refusal}\r\nConnection: close\r\n\r\n`);
      return;
    }
  } else if (
    (!publicOriginFor(req) && !fromDesktop(req)) ||
    !safeOrigin(req) ||
    !device ||
    device.kind === "peer" ||
    !(events || req.url.startsWith("/ws"))
  ) {
    // An expired session answers 401 with its reason, so a computer waits for
    // its owner to renew instead of treating it as a revocation (D15).
    const token = !device && readCookie(req, cookieName);
    const expired = token && state.devices.some((entry) => entry.tokenHash === hash(token));
    socket.end(
      expired
        ? 'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{"reason":"expired"}'
        : "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n",
    );
    return;
  }
  if (events) {
    // A hub companion paired as a device relays these alerts to its phones.
    wss.handleUpgrade(req, socket, head, (client) => {
      const set = sockets.get(device.id) ?? new Set();
      set.add(client);
      sockets.set(device.id, set);
      eventClients.add(client);
      client.on("message", (data) => {
        if (data.length > 32 || client.readyState !== WebSocket.OPEN) return;
        if (String(data) === "mates.subscribe") mateEventClients.add(client);
        else if (String(data) === "mates.unsubscribe") mateEventClients.delete(client);
        else return;
        stopMonitor.refreshMates?.();
      });
      client.on("error", () => client.terminate());
      client.on("close", () => {
        eventClients.delete(client);
        if (mateEventClients.delete(client)) stopMonitor.refreshMates?.();
        set.delete(client);
        if (!set.size) sockets.delete(device.id);
      });
    });
    return;
  }
  // A bridge session never hops on to another computer.
  const peer = !bridgeRoute && selectedPeer(req);
  const peerToken = peer?.token;
  let targetUrl, headers;
  if (peer) {
    const refusal = hubPeerRefusal(req, true);
    if (refusal) {
      socket.end(
        `HTTP/1.1 ${refusal === 404 ? "404 Not Found" : "429 Too Many Requests"}\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    try {
      targetUrl = peerUrl(peer, req.url);
    } catch {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    targetUrl.protocol = targetUrl.protocol === "https:" ? "wss:" : "ws:";
    headers = peerHeaders(req, peer);
  } else {
    if (hub.enabled) {
      socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
      return;
    }
    let targetConfig;
    try {
      targetConfig = await upstreamResolver.resolve();
    } catch {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    targetUrl = new URL(bridgeRoute ? bridgePath : req.url, targetConfig.origin);
    targetUrl.protocol = "ws:";
    // Only the negotiated compatibility query crosses; the token below is this computer's.
    if (bridgePath === "/ws") forwardCompatibilityQuery(req.url, targetUrl);
    if (targetConfig.token) targetUrl.searchParams.set("token", targetConfig.token);
    // Built from scratch, not proxyHeaders: no client header (cookie, scope) gets through.
    headers = bridgeRoute
      ? {
          host: targetUrl.host,
          origin: new URL(targetConfig.origin).origin,
          [WS_SESSION_SCOPE_HEADER]: WS_SESSION_SCOPE_PEER,
          [WS_PEER_ROUTE_HEADER]: peerRoute,
          // Only `human` or `agent` reach Synara; anything else is `agent` (BOTN-D09).
          [WS_PEER_ACTOR_HEADER]: attestedPeerActor(req.headers[WS_PEER_ACTOR_HEADER]),
        }
      : proxyHeaders(req, targetConfig);
  }
  if (socket.destroyed) return;
  const target = new WebSocket(targetUrl, {
    headers,
    maxPayload: 16 * 1024 * 1024,
    handshakeTimeout: 10_000,
  });
  // Once a bridge session relays, relayBridge closes the client with an explicit code.
  let bridgeRelaying = false;
  target.on("error", () => {
    upstreamResolver?.invalidate();
    if (!bridgeRelaying) socket.destroy();
  });
  target.once("unexpected-response", (_request, response) => {
    response.resume();
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  socket.once("close", () => target.terminate());
  target.once("open", () => {
    if (socket.destroyed) {
      target.terminate();
      return;
    }
    // Revocation/expiry may have happened during the upstream handshake.
    if (
      authenticate(req)?.id !== device.id ||
      (peer && !state.peers.some((entry) => entry.id === peer.id && entry.token === peerToken))
    ) {
      target.terminate();
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const set = sockets.get(device.id) ?? new Set();
      set.add(client);
      sockets.set(device.id, set);
      if (peer) {
        const clients = peerSockets.get(peer.id) ?? new Set();
        clients.add(client);
        peerSockets.set(peer.id, clients);
      }
      const forget = () => {
        set.delete(client);
        if (!set.size) sockets.delete(device.id);
        if (peer) {
          const clients = peerSockets.get(peer.id);
          clients?.delete(client);
          if (!clients?.size) peerSockets.delete(peer.id);
        }
      };
      if (bridgeRoute) {
        // The calling computer reads Synara's own close code (an expired or revoked
        // session, a protocol refusal) instead of a generic 1012 it would retry.
        bridgeRelaying = true;
        relayBridge(client, target);
        client.on("close", forget);
        target.on("close", () => upstreamResolver?.invalidate());
        return;
      }
      const relay = (from, to) =>
        from.on("message", (data, binary) => {
          if (to.readyState !== WebSocket.OPEN || to.bufferedAmount > 16 * 1024 * 1024) {
            from.close(1013, "Reconnect");
            to.terminate();
            return;
          }
          to.send(data, { binary });
        });
      relay(client, target);
      relay(target, client);
      client.on("error", () => target.terminate());
      target.on("error", () => client.terminate());
      client.on("close", () => {
        forget();
        target.terminate();
      });
      target.on("close", () => {
        upstreamResolver?.invalidate();
        client.close(1012, "Synara disconnected");
      });
    });
  });
});
const bridgeSecretFile = process.env[BRIDGE_SECRET_FILE_ENV];
const refuseUpgrade = (socket, status) => {
  if (!socket.writableEnded) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
};
/**
 * Local bridge (`/mobile/bridge/<peerId>/ws`), outside the public gate: only the desktop
 * backend on loopback, holding the per-launch secret, may open it. Each client gets its own
 * link to the peer's `/mobile/peer/ws`, authenticated with the bridge credential this
 * companion keeps; frames pass through unparsed.
 */
/** Loopback, desktop-only and holding the per-launch secret; refuses the upgrade otherwise. */
async function authorizeLocalBridge(req, socket) {
  // fromDesktop also refuses hub mode and anything a tailnet or reverse proxy forwarded.
  if (
    !isLoopbackAddress(req.socket.remoteAddress) ||
    !fromDesktop(req) ||
    req.headers.origin !== undefined
  ) {
    refuseUpgrade(socket, "403 Forbidden");
    return false;
  }
  const presented = req.headers[BRIDGE_SECRET_HEADER];
  const secret = await readBridgeSecret(bridgeSecretFile);
  if (!secret || !bridgeSecretMatches(secret, presented)) {
    refuseUpgrade(socket, "401 Unauthorized");
    return false;
  }
  return !socket.destroyed;
}
/**
 * Peer link states for the local backend (`BRIDGE_EVENTS_PATH`): a `peer.snapshot` on
 * connect, then one `peer.state` per change. Same gate as the bridge itself.
 */
async function openBridgeEvents(req, socket, head) {
  if (!(await authorizeLocalBridge(req, socket))) return;
  wss.handleUpgrade(req, socket, head, (client) => {
    bridgeEventClients.add(client);
    client.on("close", () => bridgeEventClients.delete(client));
    client.on("error", () => client.terminate());
    // The backend only listens; anything it sends is ignored.
    sendBridgeEvent(client, {
      type: "peer.snapshot",
      at: Date.now(),
      peers: [...peerLinks].map(([peerId, link]) => ({
        peerId,
        state: link.state ?? "connecting",
        at: link.stateAt ?? null,
      })),
    });
  });
}
async function openLocalBridge(req, socket, head, peerId) {
  if (!(await authorizeLocalBridge(req, socket))) return;
  const peer = peerId && state.peers.find((entry) => entry.id === peerId);
  if (!peer?.bridgeToken) {
    refuseUpgrade(socket, "404 Not Found");
    return;
  }
  const bridgeToken = peer.bridgeToken;
  const actor = attestedPeerActor(req.headers[WS_PEER_ACTOR_HEADER]);
  // Tailnet first; the hub only for an opted-in computer whose tailnet link failed (D4).
  // The hub relays only the feature socket, so a bootstrap link stays on the tailnet (DEV-51).
  const linkPath = bridgeLinkPath(req.url);
  const routes = linkPath === "/ws" ? bridgeRoutes(peer) : bridgeRoutes(peer).slice(0, 1);
  let target;
  let upgraded = false;
  socket.once("close", () => {
    if (target && target.readyState !== WebSocket.OPEN) target.terminate();
  });
  const dial = (index) => {
    const { route, computer } = routes[index];
    let targetUrl, origin;
    try {
      origin = new URL(routes[index].origin);
      targetUrl = new URL(`/mobile/peer${linkPath}`, origin);
      // The feature link carries only the compatibility query on (DEV-51).
      if (linkPath === "/ws") forwardCompatibilityQuery(req.url, targetUrl);
    } catch {
      refuseUpgrade(socket, "502 Bad Gateway");
      return;
    }
    targetUrl.protocol = targetUrl.protocol === "https:" ? "wss:" : "ws:";
    if (socket.destroyed) return;
    // Built from scratch: nothing from the local client reaches the peer but its re-checked actor.
    const attempt = new WebSocket(targetUrl, {
      headers: {
        host: origin.host,
        origin: origin.origin,
        cookie: `${bridgeCookieName}=${bridgeToken}`,
        [WS_PEER_ROUTE_HEADER]: route,
        // The backend proved itself with the bridge secret, so its actor is carried on.
        [WS_PEER_ACTOR_HEADER]: actor,
        ...(computer ? { [HUB_BRIDGE_TARGET_HEADER]: computer } : {}),
      },
      maxPayload: BRIDGE_MAX_PAYLOAD,
      handshakeTimeout: 10_000,
    });
    target = attempt;
    let settled = false;
    const failed = (fallback) => {
      if (settled) return;
      settled = true;
      if (fallback && index + 1 < routes.length && !socket.destroyed) dial(index + 1);
      else refuseUpgrade(socket, "502 Bad Gateway");
    };
    // Once relaying, relayBridge closes the client with an explicit code instead.
    attempt.on("error", () => {
      if (!upgraded) failed(bridgeFallsBack());
    });
    attempt.once("unexpected-response", (request, response) => {
      response.resume();
      request.destroy();
      failed(bridgeFallsBack(response.statusCode));
    });
    attempt.once("open", () => {
      settled = true;
      if (socket.destroyed) {
        attempt.terminate();
        return;
      }
      // The computer may have been removed or re-paired during the handshake.
      if (!state.peers.some((entry) => entry.id === peer.id && entry.bridgeToken === bridgeToken)) {
        attempt.terminate();
        refuseUpgrade(socket, "403 Forbidden");
        return;
      }
      upgraded = true;
      wss.handleUpgrade(req, socket, head, (client) => {
        // stopPeer closes it with 1008 when the computer is removed.
        const clients = peerSockets.get(peer.id) ?? new Set();
        clients.add(client);
        peerSockets.set(peer.id, clients);
        client.on("close", () => {
          const current = peerSockets.get(peer.id);
          current?.delete(client);
          if (!current?.size) peerSockets.delete(peer.id);
        });
        relayBridge(client, attempt);
      });
    });
  };
  dial(0);
}
/**
 * Hub only: forwards a computer-to-computer bridge link to the opted-in computer's own
 * `/mobile/peer/ws` over its tunnel. The hub sees the traffic but holds no credential for
 * it; the computer behind it authenticates the bridge credential and scopes the session.
 */
function openHubBridge(req, socket, head) {
  if (!publicOriginFor(req) || !safeOrigin(req)) {
    refuseUpgrade(socket, "403 Forbidden");
    return;
  }
  let request;
  try {
    request = hubBridgeRequest(hub.targets, req, readCookie(req, bridgeCookieName));
  } catch (error) {
    refuseUpgrade(socket, error.status === 401 ? "401 Unauthorized" : "404 Not Found");
    return;
  }
  if (hubRouteLimited(hubClientAddress(req, hub.trustedProxyHops), request.route)) {
    refuseUpgrade(socket, "429 Too Many Requests");
    return;
  }
  const target = new WebSocket(request.url, {
    headers: request.headers,
    maxPayload: BRIDGE_MAX_PAYLOAD,
    handshakeTimeout: 10_000,
  });
  let upgraded = false;
  target.on("error", () => {
    if (!upgraded) refuseUpgrade(socket, "502 Bad Gateway");
  });
  target.once("unexpected-response", (upstream, response) => {
    response.resume();
    upstream.destroy();
    // The computer's own refusal passes through, so the caller does not retry it elsewhere.
    const status = response.statusCode;
    refuseUpgrade(
      socket,
      status === 401
        ? "401 Unauthorized"
        : status === 403
          ? "403 Forbidden"
          : status === 400
            ? "400 Bad Request"
            : "502 Bad Gateway",
    );
  });
  socket.once("close", () => {
    if (target.readyState !== WebSocket.OPEN) target.terminate();
  });
  target.once("open", () => {
    if (socket.destroyed) {
      target.terminate();
      return;
    }
    upgraded = true;
    wss.handleUpgrade(req, socket, head, (client) => relayBridge(client, target));
  });
}
const peerLinks = new Map();
let matesSubscribed = hasMateSubscription();
function refreshMateSubscriptions() {
  const enabled = hasMateSubscription();
  if (enabled === matesSubscribed) return;
  matesSubscribed = enabled;
  stopMonitor.refreshMates?.();
  for (const { ws } of peerLinks.values())
    if (ws?.readyState === WebSocket.OPEN)
      ws.send(enabled ? "mates.subscribe" : "mates.unsubscribe");
}
const bridgeDeadline = bridgeDeadlineMs();
/** Local backends subscribed to `BRIDGE_EVENTS_PATH`. */
const bridgeEventClients = new Set();
function sendBridgeEvent(client, event) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event));
}
function watchPeer(peer) {
  const link = { online: false, stopped: false };
  peerLinks.set(peer.id, link);
  const onState = ({ state: linkState, at, attempt }) => {
    link.state = linkState;
    link.stateAt = at;
    // Ids and states only: no content, project name or path leaves the companion.
    const event = { type: "peer.state", peerId: peer.id, state: linkState, at };
    if (attempt !== undefined) event.attempt = attempt;
    for (const client of bridgeEventClients) sendBridgeEvent(client, event);
  };
  const connect = (session) => {
    let url;
    try {
      url = peerUrl(peer, "/mobile/events");
    } catch {
      link.error = "Computador não configurado neste hub.";
      // Not configured is final for this link: no retry and no state change.
      session.teardown();
      return undefined;
    }
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url, {
      headers: {
        host: new URL(peer.origin).host,
        origin: peer.origin,
        cookie: `${cookieName}=${peer.token}`,
      },
      handshakeTimeout: 10_000,
      maxPayload: 64 * 1024,
    });
    link.ws = ws;
    // A refused handshake reports its status once the body is read; the socket's own
    // error or close must not settle the attempt as plain offline before that.
    let refused = false;
    const lost = () => {
      if (refused || link.ws !== ws) return;
      link.online = false;
      session.closed();
    };
    ws.on("open", () => {
      if (link.stopped || link.ws !== ws) {
        ws.terminate();
        return;
      }
      link.online = true;
      if (matesSubscribed) ws.send("mates.subscribe");
      link.lastSeenAt = Date.now();
      link.unauthorized = false;
      delete link.error;
      session.opened();
    });
    const heard = () => {
      link.lastSeenAt = Date.now();
      session.heard();
    };
    ws.on("pong", heard);
    ws.on("message", (data) => {
      heard();
      const event = peerEvent(peer, String(data));
      if (event) push.enqueue(event);
    });
    ws.on("unexpected-response", (request, response) => {
      refused = true;
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (raw = (raw + chunk).slice(0, 512)));
      response.once("close", () => {
        let reason;
        try {
          reason = JSON.parse(raw).reason;
        } catch {}
        link.unauthorized = [401, 403].includes(response.statusCode);
        // The issuer says so, or our copy of the term has run out on an issuer
        // that no longer keeps the session.
        link.expired = link.unauthorized && (reason === "expired" || peer.expiresAt <= Date.now());
        link.error = link.expired
          ? "Sessão vencida. Renove o pareamento deste computador."
          : link.unauthorized
            ? "Pareie este computador de novo."
            : [502, 503, 504].includes(response.statusCode)
              ? "Conexão remota interrompida. Reconectando automaticamente…"
              : `HTTP ${response.statusCode}`;
        request.destroy();
        if (link.ws !== ws) return;
        link.online = false;
        // An expired session only comes back through its owner (D15).
        session.closed({ unauthorized: link.unauthorized, expired: link.expired });
      });
    });
    ws.on("error", lost);
    ws.on("close", lost);
    return {
      ping: () => ws.readyState === WebSocket.OPEN && ws.ping(),
      terminate: () => {
        link.error = "Conexão interrompida. Reconectando…";
        ws.terminate();
      },
    };
  };
  // Backoff with jitter and an offline deadline (DEV-30); alerts raised while the link
  // is down are not replayed.
  link.supervisor = superviseBridgeLink({ connect, onState, deadlineMs: bridgeDeadline });
}
function upsertPeer(paired) {
  // Re-pairing the same computer keeps its id, so phones stay on it.
  const existing = state.peers.find((peer) => peer.origin === paired.origin);
  if (existing) stopPeer(existing.id);
  const peer = existing
    ? Object.assign(existing, {
        name: paired.name,
        token: paired.token,
        bridgeToken: paired.bridgeToken,
        os: paired.os ?? existing.os,
      })
    : paired;
  if (!existing) state.peers.push(peer);
  // Our copy of the issuer's 90-day term (D15); renewing is the owner's call.
  peer.expiresAt = Date.now() + 90 * 86400_000;
  delete peer.renew;
  // Pairing by hand lifts the tombstone; sessions it still owed a revoke go now.
  const tombstone = findTombstone(state.tombstones, peer.origin);
  if (tombstone?.bridgeToken) void selfRevoke(tombstone);
  state.tombstones = clearTombstone(state.tombstones, peer.origin);
  save();
  watchPeer(peer);
  return peer;
}
const discoveryBackoff = new Map();
let discovering = false;
let stopping = false;
async function discoverPeers() {
  if (discovering || stopping) return;
  discovering = true;
  try {
    let tailnet;
    try {
      tailnet = await tailnetStatus();
    } catch {
      return;
    }
    if (stopping) return;
    // Recheck after wake/reconnect or an initial Serve failure. ensureServe
    // leaves occupied ports and every other service's routes untouched.
    if (automaticOrigin) {
      try {
        const result = await ensureServe(port, publicUrl.port || "443");
        if (result === "occupied")
          console.error(`Tailscale HTTPS ${publicUrl.port} is used by another service.`);
      } catch (error) {
        console.error(`Tailscale Serve failed; will retry: ${error.message}`);
      }
    }
    for (const computer of tailnet.computers) {
      if (stopping) return;
      const origin = `https://${computer.dnsName}:${publicUrl.port || 443}`;
      const known = state.peers.find((peer) => peer.origin === origin);
      if (known && known.os !== computer.os) {
        known.os = computer.os;
        save();
      }
      // Never a known computer (even one that answered 401/403 or expired) or
      // a tombstone, unless its owner asked to renew it here.
      if (!mayAutoPair(origin, state) && !known?.renew) continue;
      await askTailnetPeer(origin, publicUrl.origin, computer);
    }
  } finally {
    discovering = false;
  }
}
/**
 * Asks one tailnet computer for a session; `hubOrigin` is the HTTPS name it calls back
 * to confirm the nonce. Its owner accepts the request there before a retry redeems it.
 */
async function askTailnetPeer(origin, hubOrigin, computer) {
  if ((discoveryBackoff.get(origin) ?? 0) > Date.now()) return;
  discoveryBackoff.set(origin, Date.now() + 10 * 60_000);
  const nonce = secret();
  pendingNonces.add(nonce);
  try {
    const paired = await pairWithTailnetPeer(origin, hubOrigin, nonce, computer.name);
    // Waiting for that owner's approval: ask again only after the backoff.
    if (stopping || paired.pending) return;
    upsertPeer({ ...paired, os: computer.os });
    discoveryBackoff.delete(origin);
  } catch {
    // No companion there yet, or an older one; retry after the backoff.
  } finally {
    pendingNonces.delete(nonce);
  }
}
/** A computer's own MagicDNS HTTPS origin, the only kind a tailnet renewal can reach. */
function isTailnetPeerOrigin(origin) {
  const url = URL.parse(origin);
  return (
    url?.protocol === "https:" &&
    /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+ts\.net$/.test(url.hostname) &&
    url.pathname === "/" &&
    !url.username &&
    !url.password
  );
}
let renewingOverTailnet = false;
/**
 * With a VPS this computer's public origin is the hub, so discovery is off and a tailnet
 * computer cannot confirm it. A peer the owner asked to renew (an expired one, or one
 * paired before the bridge credential existed) is still asked over the tailnet, from this
 * computer's own MagicDNS name. Unknown computers are never paired this way.
 */
async function renewTailnetPeers() {
  if (!vpsConnection || renewingOverTailnet || stopping) return;
  const due = state.peers.filter((peer) => peer.renew && isTailnetPeerOrigin(peer.origin));
  if (!due.length) return;
  renewingOverTailnet = true;
  try {
    if (!tailnetOrigin) await refreshTailnetOrigin();
    const hubOrigin = tailnetOrigin?.origin;
    if (!hubOrigin || stopping) return;
    let tailnet;
    try {
      tailnet = await tailnetStatus();
    } catch {
      return;
    }
    for (const peer of due) {
      if (stopping) return;
      const host = new URL(peer.origin).hostname;
      const computer = tailnet.computers.find((entry) => entry.dnsName.toLowerCase() === host);
      if (computer) await askTailnetPeer(peer.origin, hubOrigin, computer);
    }
  } finally {
    renewingOverTailnet = false;
  }
}
function revokeDevices(ids, reason) {
  state.devices = state.devices.filter((device) => !ids.has(device.id));
  state.outbox = state.outbox.filter((item) => !ids.has(item.deviceId));
  save();
  refreshMateSubscriptions();
  for (const id of ids) for (const ws of sockets.get(id) ?? []) ws.close(1008, reason);
}
// Asks the peer to drop both sessions it issued to this computer.
function selfRevoke(peer) {
  return new Promise((resolve) => {
    let url;
    try {
      url = peerUrl(peer, "/mobile/api/peer/self-revoke");
    } catch {
      return resolve(0);
    }
    const request = (url.protocol === "https:" ? https : http).request(
      url,
      {
        method: "POST",
        timeout: 8_000,
        headers: {
          Host: new URL(peer.origin).host,
          Origin: peer.origin,
          Cookie: `${bridgeCookieName}=${peer.bridgeToken}`,
          "Content-Length": 0,
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(0));
    request.end();
  });
}
function stopPeer(id) {
  for (const socket of peerSockets.get(id) ?? []) socket.close(1008, "Computer disconnected");
  peerSockets.delete(id);
  for (const request of peerRequests.get(id) ?? []) request.destroy();
  peerRequests.delete(id);
  const link = peerLinks.get(id);
  if (!link) return;
  link.stopped = true;
  link.supervisor?.stop();
  link.ws?.terminate();
  peerLinks.delete(id);
}
for (const peer of state.peers) watchPeer(peer);
let retryingRevocations = false;
// A computer removed while offline revokes our sessions once it is back. 401
// means the sessions are already gone (revoked or expired there).
async function retryRevocations() {
  if (retryingRevocations || stopping) return;
  retryingRevocations = true;
  try {
    for (const tombstone of state.tombstones ?? []) {
      if (!tombstone.bridgeToken) continue;
      if (![200, 401].includes(await selfRevoke(tombstone)) || stopping) continue;
      delete tombstone.bridgeToken;
      save();
    }
  } finally {
    retryingRevocations = false;
  }
}
const revocationTimer = setInterval(() => void retryRevocations(), 60_000);
// Discovery only makes sense on a real tailnet name, never in local fixtures.
const discoveryTimer =
  !hub.enabled && !vpsConnection && publicUrl.hostname.endsWith(".ts.net")
    ? setInterval(() => void discoverPeers(), 60_000)
    : undefined;
const tailnetOriginTimer = vpsConnection
  ? setInterval(() => void refreshTailnetOrigin().then(renewTailnetPeers), 60_000)
  : undefined;
const expiryTimer = setInterval(() => {
  for (const [id, clients] of sockets)
    if (!state.devices.some((device) => device.id === id && device.expiresAt > Date.now())) {
      for (const client of clients) client.close(1008, "Pair again");
    }
  refreshMateSubscriptions();
  for (const [key, value] of attempts) if (value.until < Date.now()) attempts.delete(key);
}, 30_000);
let stopVpsTunnel = () => {};
server.listen(port, "127.0.0.1", () => {
  console.log(`Synara Mobile listening on 127.0.0.1:${port}`);
  console.log(`Open ${publicUrl.origin}/mobile; run node cli.mjs pair for a private pairing link.`);
  if (discoveryTimer) void discoverPeers();
  if (vpsConnection) void refreshTailnetOrigin();
  if (vpsConnection)
    stopVpsTunnel = startVpsTunnel({
      configuration: vpsConnection,
      directory,
      binaryPath:
        process.env.SYNARA_MOBILE_CHISEL_PATH ||
        join(root, "bin", process.platform === "win32" ? "chisel.exe" : "chisel"),
      port,
    });
});
// Windows named pipes additionally require a credential held in the private store.
const adminPath = adminAddress(directory);
if (process.platform !== "win32") {
  try {
    unlinkSync(adminPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const admin = http.createServer(async (req, res) => {
  try {
    if (
      process.platform === "win32" &&
      hash(req.headers.authorization ?? "") !== hash(`Bearer ${state.adminToken}`)
    )
      return json(res, 403, { error: "Local administration credential required" });
    if (req.method === "POST" && req.url === "/pair") {
      const url = newPairing();
      // The owner's other computers reach this one over the tailnet even when the hub's
      // public name does not resolve, so the Devices page pairs computers with `peerUrl`.
      if (vpsConnection && !tailnetOrigin) await refreshTailnetOrigin();
      const peerUrl = tailnetOrigin ? `${tailnetOrigin.origin}/mobile${new URL(url).hash}` : url;
      return json(res, 200, { url, peerUrl, expiresInMinutes: 15 });
    }
    if (req.method === "POST" && req.url === "/desktop-pair") {
      if (!vpsConnection) return json(res, 400, { error: "This computer has no configured hub" });
      const hubOrigin = new URL(vpsConnection.tunnelUrl).origin;
      const nonce = desktopSecret(desktopChallenges, { hubOrigin });
      try {
        const response = await fetch(new URL("/mobile/api/desktop-pair", hubOrigin), {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: hubOrigin },
          body: JSON.stringify({ origin: publicUrl.origin, nonce }),
          signal: AbortSignal.timeout(10_000),
          redirect: "error",
        });
        if (!response.ok)
          throw new Error(
            "The hub could not confirm this desktop. Update the remote services on both computers.",
          );
        const result = await body(response.body);
        const link = new URL(result.url);
        if (
          link.origin !== hubOrigin ||
          link.username ||
          link.password ||
          link.search ||
          link.pathname !== "/mobile" ||
          !/^[A-Za-z0-9_-]{43}$/.test(new URLSearchParams(link.hash.slice(1)).get("pair") ?? "")
        )
          throw new Error("Invalid desktop pairing response");
        return json(res, 200, { url: link.href });
      } finally {
        desktopChallenges.delete(hash(nonce));
      }
    }
    if (req.method === "GET" && req.url === "/devices")
      return json(res, 200, {
        devices: state.devices.map(
          ({ id, kind, name, phoneId, expiresAt, subscription, matesPush }) => ({
            id,
            kind: kind ?? "phone",
            // A bridge session is named after the computer's phone session.
            name: (phoneId && state.devices.find((entry) => entry.id === phoneId)?.name) || name,
            expiresAt,
            push: Boolean(subscription || matesPush?.subscription),
            ...(kind === "peer"
              ? { maintenanceGrant: maintenanceGrantFor(state.devices, id) }
              : {}),
          }),
        ),
      });
    if (req.method === "POST" && req.url === "/revoke") {
      const { id } = await body(req);
      revokeDevices(new Set([id]), "Device revoked");
      return json(res, 200, { ok: true });
    }
    const rename = { "/peers/rename": ["peers", 40], "/devices/rename": ["devices", 80] }[req.url];
    if (req.method === "POST" && rename) {
      // Names are labels only: identity stays on id (and environmentId).
      const [list, max] = rename;
      const { id, name } = await body(req);
      const label = typeof name === "string" ? name.trim() : "";
      if (!label || label.length > max)
        return json(res, 400, { error: `Name must be 1-${max} characters` });
      const entry = state[list].find((item) => item.id === id);
      if (!entry) return json(res, 404, { error: "Unknown id" });
      entry.name = label;
      save();
      return json(res, 200, { id, name: label });
    }
    // "May update this machine" (D-110): granted only here, on the target, by
    // the owner (CLI, or the local backend for the owner's phone). The public
    // server has no route to it, so a peer never grants itself.
    if (req.method === "GET" && req.url.startsWith("/maintenance-grant?")) {
      const id = new URL(req.url, "http://admin").searchParams.get("id");
      const grant = maintenanceGrantFor(state.devices, id);
      return json(res, 200, { granted: Boolean(grant), grant });
    }
    if (
      req.method === "POST" &&
      (req.url === "/maintenance-grant/grant" || req.url === "/maintenance-grant/revoke")
    ) {
      const { id, grantedBy } = await body(req);
      const device = state.devices.find(
        (entry) => entry.id === id && entry.kind === "peer" && entry.expiresAt > Date.now(),
      );
      if (!device) return json(res, 404, { error: "Unknown computer session" });
      if (req.url.endsWith("/revoke")) delete device.maintenanceGrant;
      else grantMaintenance(device, grantedBy);
      save();
      return json(res, 200, { ok: true, grant: device.maintenanceGrant ?? null });
    }
    if (req.method === "GET" && req.url === "/peers")
      return json(res, 200, {
        peers: state.peers.map((peer) => ({
          id: peer.id,
          name: peer.name,
          origin: peer.origin,
          os: peer.os ?? null,
          environmentId: peer.environmentId ?? null,
          agentsAllowed: peer.agentsAllowed === true,
          route: hub.enabled ? "hub" : "tailnet",
          online: Boolean(peerLinks.get(peer.id)?.online),
          expired: Boolean(peerLinks.get(peer.id)?.expired),
          lastSeenAt: peerLinks.get(peer.id)?.lastSeenAt ?? null,
          hubBridge: Boolean(peerHubBridge(peer)),
          // False when paired before the bridge existed: a new pairing or renewal issues it.
          bridge: Boolean(peer.bridgeToken),
          expiresAt: typeof peer.expiresAt === "number" ? peer.expiresAt : null,
        })),
        // The hub fallback needs this computer's configured hub (DEV-35).
        hubBridgeAvailable: Boolean(vpsConnection),
      });
    // Owner-only opt-in to reach a computer through this computer's hub when the
    // tailnet fails (DEV-35, D4). The public server has no route here, so a peer
    // never opts itself in; turning it off removes the record entirely.
    if (req.method === "POST" && req.url === "/peers/hub-bridge") {
      const { id, enabled } = await body(req);
      if (typeof enabled !== "boolean")
        return json(res, 400, { error: "enabled must be a boolean" });
      const peer = state.peers.find((entry) => entry.id === id);
      if (!peer) return json(res, 404, { error: "Unknown computer" });
      if (!enabled) delete peer.hubBridge;
      else {
        if (!vpsConnection) return json(res, 409, { error: "This computer has no configured hub" });
        const hubBridge = {
          enabled: true,
          hubOrigin: new URL(vpsConnection.tunnelUrl).origin,
          computerOrigin: peer.origin,
        };
        if (!peerHubBridge({ hubBridge }))
          return json(res, 400, { error: "The hub and the computer need HTTPS origins" });
        peer.hubBridge = hubBridge;
      }
      save();
      return json(res, 200, { id, hubBridge: enabled });
    }
    // The local backend reports the environmentId the computer's Synara answered
    // over the bridge: recorded on first contact, refused when it later differs.
    if (req.method === "POST" && req.url === "/peers/identity") {
      const { id, environmentId } = await body(req);
      const peer = state.peers.find((entry) => entry.id === id);
      if (!peer) return json(res, 404, { error: "Unknown computer" });
      const result = bindPeerEnvironment(peer, environmentId);
      if (!result) return json(res, 400, { error: "Invalid environment id" });
      if (result === "mismatch") return json(res, 409, { error: "identity-mismatch" });
      if (result === "recorded") save();
      return json(res, 200, { result });
    }
    // "Agents may work here" (#121, DEV-75): off by default, set only here by the
    // owner's local backend, and gone with the peer record when it is removed. The
    // backend reads it on every agent tool call, so turning it off cuts the next one.
    if (req.method === "POST" && req.url === "/peers/agents") {
      const { id, allowed } = await body(req);
      if (typeof allowed !== "boolean")
        return json(res, 400, { error: "allowed must be a boolean" });
      const peer = state.peers.find((entry) => entry.id === id);
      if (!peer) return json(res, 404, { error: "Unknown computer" });
      if (allowed) peer.agentsAllowed = true;
      else delete peer.agentsAllowed;
      save();
      return json(res, 200, { id, agentsAllowed: allowed });
    }
    // The owner renews an expired computer: discovery asks it again, and that
    // computer's owner must accept the pending request (DEV-04).
    if (req.method === "POST" && req.url === "/peers/renew") {
      const { id } = await body(req);
      const peer = state.peers.find((entry) => entry.id === id);
      if (!peer) return json(res, 404, { error: "Unknown computer" });
      const overTailnet =
        !discoveryTimer && Boolean(vpsConnection) && isTailnetPeerOrigin(peer.origin);
      if (!discoveryTimer && !overTailnet)
        return json(res, 409, { error: "Pair this computer again with an owner code." });
      peer.renew = true;
      discoveryBackoff.delete(peer.origin);
      save();
      void (overTailnet ? renewTailnetPeers() : discoverPeers());
      return json(res, 202, { pending: true });
    }
    if (req.method === "POST" && req.url === "/peers") {
      const input = await body(req);
      const paired = await pairWithPeer(
        input.link,
        input.name,
        hub.enabled ? { fetch: hubPairingFetch(hub.targets) } : {},
      );
      if (paired.origin === publicUrl.origin) throw new Error("This is the hub itself.");
      const peer = upsertPeer(paired);
      return json(res, 200, { id: peer.id, name: peer.name, origin: peer.origin });
    }
    if (req.method === "GET" && req.url === "/peer-requests")
      return json(res, 200, {
        requests: (state.pendingPeers ?? [])
          .filter((entry) => entry.expiresAt > Date.now())
          .map(({ id, name, hubOrigin, requestedAt, expiresAt, acceptedAt }) => ({
            id,
            name,
            origin: hubOrigin,
            requestedAt,
            expiresAt,
            accepted: Boolean(acceptedAt),
          })),
      });
    if (
      req.method === "POST" &&
      (req.url === "/peer-requests/accept" || req.url === "/peer-requests/decline")
    ) {
      const { id } = await body(req);
      const request = (state.pendingPeers ?? []).find(
        (entry) => entry.id === id && entry.expiresAt > Date.now(),
      );
      if (!request) return json(res, 404, { error: "Unknown or expired pairing request" });
      if (req.url === "/peer-requests/decline") {
        state.pendingPeers = state.pendingPeers.filter((entry) => entry !== request);
        state.tombstones = addTombstone(state.tombstones, request.hubOrigin, {
          reason: "declined",
        });
        dropMaintenanceGrants(state.devices, request.hubOrigin);
      } else {
        state.tombstones = clearTombstone(state.tombstones, request.hubOrigin);
        // The computer collects its credentials on its next verified request,
        // which its discovery backoff sends within ten minutes.
        request.acceptedAt = Date.now();
        request.expiresAt = request.acceptedAt + 60 * 60_000;
      }
      save();
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && req.url === "/peers/remove") {
      const { id } = await body(req);
      const peer = state.peers.find((entry) => entry.id === id);
      stopPeer(id);
      const revoked = Boolean(peer?.bridgeToken) && (await selfRevoke(peer)) === 200;
      state.peers = state.peers.filter((entry) => entry.id !== id);
      if (peer) {
        // An unreachable computer keeps the bridge credential here until
        // retryRevocations reaches it.
        state.tombstones = addTombstone(state.tombstones, peer.origin, {
          reason: "removed",
          ...(peer.bridgeToken && !revoked ? { bridgeToken: peer.bridgeToken } : {}),
        });
        dropMaintenanceGrants(state.devices, peer.origin);
      }
      save();
      return json(res, 200, { ok: true, revoked });
    }
    return json(res, 404, { error: "Unknown command" });
  } catch (error) {
    return json(res, 400, { error: error.message });
  }
});
admin.listen(adminPath, () => {
  if (process.platform !== "win32") chmodSync(adminPath, 0o600);
});
function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(expiryTimer);
  clearInterval(discoveryTimer);
  clearInterval(revocationTimer);
  clearInterval(tailnetOriginTimer);
  stopMonitor();
  stopVpsTunnel();
  for (const request of hostedMcpRequests) request.destroy();
  for (const id of peerLinks.keys()) stopPeer(id);
  push.stop();
  admin.close();
  for (const clients of sockets.values()) for (const client of clients) client.terminate();
  for (const client of bridgeEventClients) client.terminate();
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
// When the desktop app owns this process, its exit closes our stdin.
if (process.env.SYNARA_MOBILE_PARENT_STDIN === "1") {
  // Reading the state key may already have seen the parent close stdin.
  if (process.stdin.readableEnded) shutdown();
  process.stdin.on("end", shutdown);
  process.stdin.resume();
}
process.on("SIGINT", shutdown);
