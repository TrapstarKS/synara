import http from "node:http";
import { isIP } from "node:net";

export function readHubOptions(env = process.env) {
  const enabled = env.SYNARA_MOBILE_HUB === "1";
  const hops = env.SYNARA_MOBILE_TRUSTED_PROXY_HOPS ?? "0";
  if (!/^[0-8]$/.test(hops))
    throw new Error("SYNARA_MOBILE_TRUSTED_PROXY_HOPS must be an integer from 0 to 8");
  if (enabled && !env.SYNARA_MOBILE_ORIGIN?.trim())
    throw new Error("Hub mode requires an explicit SYNARA_MOBILE_ORIGIN");
  const targets = new Map();
  if (env.SYNARA_MOBILE_HUB_PEERS) {
    if (!enabled) throw new Error("SYNARA_MOBILE_HUB_PEERS requires hub mode");
    let entries;
    try {
      entries = JSON.parse(env.SYNARA_MOBILE_HUB_PEERS);
    } catch {
      throw new Error("SYNARA_MOBILE_HUB_PEERS must be an origin-to-loopback JSON object");
    }
    if (!entries || Array.isArray(entries) || typeof entries !== "object")
      throw new Error("SYNARA_MOBILE_HUB_PEERS must be an origin-to-loopback JSON object");
    if (Object.keys(entries).length > 32) throw new Error("Hub supports at most 32 computers");
    for (const [origin, target] of Object.entries(entries)) {
      let identity, destination;
      try {
        identity = new URL(origin);
        destination = new URL(target);
      } catch {
        throw new Error("Invalid hub peer mapping");
      }
      if (
        identity.protocol !== "https:" ||
        identity.origin !== origin ||
        identity.username ||
        identity.password ||
        typeof target !== "string" ||
        destination.protocol !== "http:" ||
        destination.hostname !== "127.0.0.1" ||
        !destination.port ||
        Number(destination.port) < 1024 ||
        destination.pathname !== "/" ||
        destination.search ||
        destination.hash ||
        destination.username ||
        destination.password ||
        (target !== destination.origin && target !== `${destination.origin}/`)
      )
        throw new Error("Hub peers require HTTPS identities and fixed loopback HTTP ports");
      targets.set(origin, destination.origin);
    }
  }
  return { enabled, targets, trustedProxyHops: Number(hops) };
}

// What the hub may forward to a computer: the phone's Synara app (HTTP and WS) and the
// companion calls the hub makes itself. Credential, MCP, OAuth and provider routes stay closed.
const peerRoutes = [
  { name: "ws", methods: ["GET"], path: /^\/ws(?:\/|$)/, perMinute: 120 },
  {
    name: "session",
    path: /^\/api\/auth\/(?:bootstrap(?:\/bearer)?|session|ws-token)$/,
    perMinute: 60,
  },
  {
    name: "upload",
    path: /^\/api\/(?:attachments\/(?:upload|cancel)|voice\/transcribe|library\/upload)$/,
    perMinute: 300,
  },
  {
    name: "media",
    methods: ["GET", "HEAD"],
    path: /^\/(?:attachments\/|api\/(?:local-image|site-favicon|project-favicon|editor-icon|thread-export)$)/,
    perMinute: 1200,
  },
  {
    name: "companion",
    methods: ["GET", "POST"],
    path: /^\/mobile\/(?:events|api\/pair|api\/desktop-pair\/verify)$/,
  },
  // App pages (any top-level thread id) and public static files.
  {
    name: "page",
    methods: ["GET", "HEAD"],
    path: /^\/(?!(?:api|mcp|oauth|provider|mobile|ws|attachments|health)(?:[/.]|$))/,
    perMinute: 1200,
  },
];

export function hubPeerRoute(path, method = "GET") {
  const { pathname } = new URL(path, "http://peer.invalid");
  if (/%(?:2f|5c|00)/i.test(pathname)) return null;
  return (
    peerRoutes.find(
      (route) => (!route.methods || route.methods.includes(method)) && route.path.test(pathname),
    ) ?? null
  );
}

function mappedPeerUrl(targets, origin, path) {
  const target = targets.get(origin);
  if (!target) throw new Error("This computer is not configured on the hub");
  const requested = new URL(path, origin);
  if (requested.origin !== origin) throw new Error("Invalid peer request path");
  const url = new URL(target);
  url.pathname = requested.pathname;
  url.search = requested.search;
  return url;
}

export function hubPeerUrl(targets, origin, path, method = "GET") {
  const url = mappedPeerUrl(targets, origin, path);
  if (!hubPeerRoute(url.pathname, method))
    throw Object.assign(new Error("Not found"), { status: 404 });
  return url;
}

/** The hosted MCP relay is its own bearer route, never the generic peer path. */
export function hubPeerMcpUrl(targets, origin) {
  return mappedPeerUrl(targets, origin, "/mcp/external");
}

/** Per-client, per-route request budget for traffic the hub forwards to computers. */
export function createHubRouteLimiter(now = Date.now) {
  const windows = new Map();
  return (client, route) => {
    if (!route.perMinute) return false;
    const key = `${route.name}\0${client}`;
    let current = windows.get(key);
    if (!current || current.until < now()) {
      if (!current && windows.size >= 10_000) {
        for (const [entry, value] of windows) if (value.until < now()) windows.delete(entry);
        if (windows.size >= 10_000) return true;
      }
      current = { count: 0, until: now() + 60_000 };
      windows.set(key, current);
    }
    return ++current.count > route.perMinute;
  };
}

/** A pairing request can dial only an operator-owned tunnel, retaining the peer's identity. */
export function hubPairingFetch(targets) {
  return (input, options) => {
    const identity = new URL(input);
    if (identity.pathname !== "/mobile/api/pair" || options?.method !== "POST")
      throw new Error("Invalid hub pairing request");
    return requestMappedPeer(targets, identity, options);
  };
}

export async function confirmHubDesktopPeer(targets, peer, nonce, hubOrigin) {
  const response = await requestMappedPeer(
    targets,
    new URL("/mobile/api/desktop-pair/verify", peer.origin),
    {
      method: "POST",
      body: JSON.stringify({ nonce, hubOrigin }),
      signal: AbortSignal.timeout(8_000),
    },
    peer.token,
  );
  return response.ok;
}

function requestMappedPeer(targets, identity, options, token) {
  const target = hubPeerUrl(targets, identity.origin, identity.pathname, "POST");
  return new Promise((resolve, reject) => {
    const request = http.request(
      target,
      {
        method: "POST",
        signal: options.signal,
        headers: {
          Host: identity.host,
          Origin: identity.origin,
          "Content-Type": "application/json",
          ...(token ? { Cookie: `synara-mobile=${token}` } : {}),
        },
      },
      (response) => {
        let bytes = 0;
        response.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > 16_384) response.destroy(new Error("Pairing response exceeds limit"));
        });
        response.on("end", () => {
          const headers = new Headers();
          for (const cookie of response.headers["set-cookie"] ?? [])
            headers.append("Set-Cookie", cookie);
          resolve({
            ok: response.statusCode >= 200 && response.statusCode < 300,
            status: response.statusCode,
            headers,
          });
        });
        response.on("error", () => reject(new Error("Configured computer is unavailable")));
      },
    );
    request.on("error", () => reject(new Error("Configured computer is unavailable")));
    request.end(options.body);
  });
}

export function hubClientAddress(request, trustedProxyHops) {
  const address = request.socket.remoteAddress ?? "unknown";
  if (!trustedProxyHops) return address;
  const forwarded = request.headers["x-forwarded-for"];
  if (typeof forwarded !== "string" || forwarded.length > 1024) return address;
  const chain = forwarded.split(",").map((entry) => entry.trim());
  if (chain.length < trustedProxyHops || chain.some((entry) => !isIP(entry))) return address;
  return chain[chain.length - trustedProxyHops];
}
