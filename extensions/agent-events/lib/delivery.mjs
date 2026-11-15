import { createHash, createHmac, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertPrivateWindowsPath } from "../../mobile-remote/lib/windows.mjs";

const MAX_EVENT_CHARS = 12_000;
const MAX_PENDING = 1_000;
const MAX_STORED_BODY_CHARS = MAX_EVENT_CHARS + 4_096;
const MAX_ACKNOWLEDGED = 2_000;
const ACKNOWLEDGED_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_REQUESTS_PER_FLUSH = 40;
const REQUEST_TIMEOUT_MS = 10_000;
const STATE_VERSION = 1;

export function validateDestination(destination) {
  if (
    !destination ||
    typeof destination !== "object" ||
    typeof destination.url !== "string" ||
    typeof destination.secret !== "string" ||
    destination.secret.trim() === "" ||
    destination.url.includes("?") ||
    destination.url.includes("#")
  ) {
    throw new Error("Destination must be an HTTPS hook URL with a signature secret.");
  }

  let url;
  try {
    url = new URL(destination.url);
  } catch {
    throw new Error("Destination must be an HTTPS hook URL with a signature secret.");
  }

  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    !/^\/api\/hooks\/[^/]+$/.test(url.pathname) ||
    /%2f|%5c/i.test(url.pathname)
  ) {
    throw new Error("Destination must be an HTTPS hook URL with a signature secret.");
  }

  return { url: url.href, secret: destination.secret };
}

function deliveryKey(sourceId, eventId) {
  return `sha256-${createHash("sha256")
    .update(JSON.stringify([sourceId, eventId]))
    .digest("hex")}`;
}

function emptyState() {
  return { version: STATE_VERSION, pending: [], acknowledged: [] };
}

function isValidState(value) {
  if (
    !value ||
    value.version !== STATE_VERSION ||
    !Array.isArray(value.pending) ||
    value.pending.length > MAX_PENDING ||
    !Array.isArray(value.acknowledged) ||
    value.acknowledged.length > MAX_ACKNOWLEDGED
  ) {
    return false;
  }

  const keys = new Set();
  for (const item of value.pending) {
    if (
      !item ||
      typeof item.id !== "string" ||
      !/^sha256-[a-f0-9]{64}$/.test(item.id) ||
      keys.has(item.id) ||
      typeof item.body !== "string" ||
      item.body.length > MAX_STORED_BODY_CHARS
    ) {
      return false;
    }
    try {
      const payload = JSON.parse(item.body);
      if (
        !payload ||
        typeof payload.source !== "string" ||
        !payload.event ||
        typeof payload.event.id !== "string"
      ) {
        return false;
      }
      validateDestination(item.destination);
    } catch {
      return false;
    }
    keys.add(item.id);
  }

  for (const item of value.acknowledged) {
    if (
      !item ||
      typeof item.id !== "string" ||
      !/^sha256-[a-f0-9]{64}$/.test(item.id) ||
      keys.has(item.id) ||
      !Number.isFinite(item.at)
    ) {
      return false;
    }
    keys.add(item.id);
  }

  return true;
}

function pruneAcknowledged(items, timestamp) {
  return items
    .filter((item) => timestamp - item.at <= ACKNOWLEDGED_TTL_MS)
    .slice(-MAX_ACKNOWLEDGED);
}

async function atomicWrite(filePath, directory, contents) {
  const temporaryPath = join(directory, `.outbox-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, filePath);
    try {
      const directoryHandle = await open(directory, "r");
      await directoryHandle.sync();
      await directoryHandle.close();
    } catch {
      // Directory syncing is unavailable on some supported filesystems.
    }
  } catch {
    if (handle) await handle.close().catch(() => {});
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw new Error("Could not persist event delivery state.");
  }
}

async function assertPrivatePath(path, kind, optional = false) {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if (optional && error?.code === "ENOENT") return false;
    // Filesystem errors can include private paths; report only the failed boundary.
    // oxlint-disable-next-line preserve-caught-error
    throw new Error("Delivery state is not private.");
  }

  if (stats.isSymbolicLink() || (kind === "directory" ? !stats.isDirectory() : !stats.isFile())) {
    throw new Error("Delivery state is not private.");
  }

  if (process.platform === "win32") {
    try {
      assertPrivateWindowsPath(path);
    } catch {
      throw new Error("Delivery state is not private.");
    }
  } else if (
    (typeof process.getuid === "function" && stats.uid !== process.getuid()) ||
    (stats.mode & 0o077) !== 0
  ) {
    throw new Error("Delivery state is not private.");
  }
  return true;
}

async function requestWithTimeout(fetchImpl, item, signal) {
  if (signal?.aborted) throw new Error("aborted");
  const controller = new AbortController();
  let timeout;
  let didTimeout = false;
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const request = Promise.resolve().then(() =>
    fetchImpl(item.destination.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": item.id,
        "X-Agentes-Signature": `sha256=${createHmac("sha256", item.destination.secret)
          .update(item.body)
          .digest("hex")}`,
      },
      body: item.body,
      redirect: "manual",
      signal: controller.signal,
    }),
  );
  const timed = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      didTimeout = true;
      controller.abort();
      reject(new Error("request-timeout"));
    }, REQUEST_TIMEOUT_MS);
    timeout.unref?.();
  });

  try {
    return await Promise.race([request, timed]);
  } catch {
    if (signal?.aborted) throw new Error("aborted");
    throw new Error(didTimeout ? "timeout" : "network");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

export async function createDelivery({
  stateDirectory,
  fetchImpl = fetch,
  now = Date.now,
  signal,
} = {}) {
  if (typeof stateDirectory !== "string" || stateDirectory.trim() === "") {
    throw new Error("A delivery state directory is required.");
  }
  if (
    typeof fetchImpl !== "function" ||
    typeof now !== "function" ||
    (signal !== undefined &&
      (!signal ||
        typeof signal.aborted !== "boolean" ||
        typeof signal.addEventListener !== "function"))
  ) {
    throw new Error("Delivery requires a fetch function and clock.");
  }

  const directory = stateDirectory;
  const filePath = join(directory, "outbox.json");
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await assertPrivatePath(directory, "directory");
  } catch {
    throw new Error("Could not initialize event delivery state.");
  }

  let state;
  const existingState = await assertPrivatePath(filePath, "file", true).catch(() => {
    throw new Error("Delivery state is invalid or unavailable.");
  });
  try {
    if (existingState) {
      const contents = await readFile(filePath, "utf8");
      state = JSON.parse(contents);
      if (!isValidState(state)) throw new Error("invalid");
      state.acknowledged = pruneAcknowledged(state.acknowledged, now());
    } else {
      state = emptyState();
      await atomicWrite(filePath, directory, JSON.stringify(state));
    }
  } catch {
    // Do not attach parse errors; they may contain saved secrets or event data.
    throw new Error("Delivery state is invalid or unavailable.");
  }

  let operation = Promise.resolve();
  const serialize = (work) => {
    const result = operation.then(work);
    operation = result.catch(() => {});
    return result;
  };

  async function enqueue(sourceId, events, destination) {
    if (typeof sourceId !== "string" || sourceId.trim() === "" || sourceId.length > 512) {
      throw new Error("Source ID must be a nonempty string of at most 512 characters.");
    }
    if (!Array.isArray(events) || events.length > MAX_PENDING) {
      throw new Error("Events must be an array of at most 1000 items.");
    }
    const validatedDestination = validateDestination(destination);
    const known = new Set([
      ...state.pending.map((item) => item.id),
      ...state.acknowledged.map((item) => item.id),
    ]);
    const additions = [];
    let duplicates = 0;

    for (const event of events) {
      let serializedEvent;
      try {
        serializedEvent = JSON.stringify(event);
      } catch {
        throw new Error("Event must be JSON serializable.");
      }
      if (typeof serializedEvent !== "string" || serializedEvent.length > MAX_EVENT_CHARS) {
        throw new Error("Event payload exceeds 12000 characters.");
      }

      let parsedEvent;
      try {
        parsedEvent = JSON.parse(serializedEvent);
      } catch {
        throw new Error("Event must be JSON serializable.");
      }
      if (
        !parsedEvent ||
        Array.isArray(parsedEvent) ||
        typeof parsedEvent !== "object" ||
        typeof parsedEvent.id !== "string" ||
        parsedEvent.id.trim() === "" ||
        parsedEvent.id.length > 512
      ) {
        throw new Error("Each event must be an object with a nonempty ID.");
      }

      const id = deliveryKey(sourceId, parsedEvent.id);
      if (known.has(id)) {
        duplicates += 1;
        continue;
      }
      known.add(id);

      additions.push({
        id,
        body: JSON.stringify({ source: sourceId, event: parsedEvent }),
        destination: validatedDestination,
      });
    }

    if (state.pending.length + additions.length > MAX_PENDING) {
      throw new Error("Delivery outbox is full; no events were enqueued.");
    }
    if (additions.length > 0) {
      const nextState = { ...state, pending: [...state.pending, ...additions] };
      await atomicWrite(filePath, directory, JSON.stringify(nextState));
      state = nextState;
    }

    return { enqueued: additions.length, duplicates, pending: state.pending.length };
  }

  async function flush() {
    let delivered = 0;
    let attempts = 0;
    let blocked = null;
    const blockedDestinations = new Set();

    while (attempts < MAX_REQUESTS_PER_FLUSH) {
      if (signal?.aborted) {
        return { delivered, pending: state.pending.length, blocked: { reason: "aborted" } };
      }
      const item = state.pending.find(
        (pending) => !blockedDestinations.has(pending.destination.url),
      );
      if (!item) break;
      attempts += 1;
      let response;
      try {
        response = await requestWithTimeout(fetchImpl, item, signal);
      } catch (error) {
        const reason = ["aborted", "timeout"].includes(error.message) ? error.message : "network";
        return { delivered, pending: state.pending.length, blocked: { reason } };
      }

      await response.body?.cancel().catch(() => {});
      if (response.status !== 202) {
        const statusBlock =
          response.status >= 300 && response.status < 400
            ? { reason: "redirect", status: response.status }
            : response.status >= 400 && response.status < 500
              ? { reason: "http-4xx", status: response.status }
              : response.status >= 500
                ? { reason: "http-5xx", status: response.status }
                : { reason: "unexpected-status", status: response.status };
        if (statusBlock.reason === "http-4xx" || statusBlock.reason === "redirect") {
          blocked ??= statusBlock;
          blockedDestinations.add(item.destination.url);
          continue;
        }
        return { delivered, pending: state.pending.length, blocked: statusBlock };
      }

      const acknowledgedAt = now();
      const acknowledged = pruneAcknowledged(
        [...state.acknowledged, { id: item.id, at: acknowledgedAt }],
        acknowledgedAt,
      );
      const nextState = {
        ...state,
        pending: state.pending.filter((pending) => pending.id !== item.id),
        acknowledged,
      };
      try {
        await atomicWrite(filePath, directory, JSON.stringify(nextState));
      } catch {
        return {
          delivered,
          pending: state.pending.length,
          blocked: { reason: "state" },
        };
      }
      state = nextState;
      delivered += 1;
    }

    return {
      delivered,
      pending: state.pending.length,
      blocked,
      limited:
        attempts >= MAX_REQUESTS_PER_FLUSH &&
        state.pending.some((item) => !blockedDestinations.has(item.destination.url)),
    };
  }

  return {
    retainSources: (sourceIds) =>
      serialize(async () => {
        const allowed = new Set(sourceIds);
        const nextState = {
          ...state,
          pending: state.pending.filter((item) => allowed.has(JSON.parse(item.body).source)),
        };
        if (nextState.pending.length !== state.pending.length) {
          await atomicWrite(filePath, directory, JSON.stringify(nextState));
          state = nextState;
        }
      }),
    enqueue: (sourceId, events, destination) =>
      serialize(() => enqueue(sourceId, events, destination)),
    flush: () => serialize(flush),
  };
}
