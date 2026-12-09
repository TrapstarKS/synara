import { readFile, writeFile, mkdir, rename, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { createDelivery, validateDestination } from "./lib/delivery.mjs";
import { validateSource, readSource, matches } from "./lib/sources.mjs";
import { acquireProcessLock } from "../mobile-remote/lib/process-lock.mjs";
import { assertPrivateWindowsPath } from "../mobile-remote/lib/windows.mjs";
import { pollHosted, validateWorker } from "./lib/hosted.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const directory = resolve(process.env.SYNARA_EVENTS_HOME ?? join(homedir(), ".synara-events"));
const [command = "check"] = process.argv.slice(2);
if (!["check", "once", "run"].includes(command))
  throw new Error("Usage: node cli.mjs check|once|run");

function parsePrivateJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Private event configuration or state contains invalid JSON");
  }
}

async function privatePath(path, type) {
  const stat = await lstat(path);
  if (
    stat.isSymbolicLink() ||
    (type === "file" ? !stat.isFile() : !stat.isDirectory()) ||
    (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))
  ) {
    throw new Error(
      "Event configuration and state must be private, owned paths (directory 700, files 600)",
    );
  }
  if (process.platform === "win32") assertPrivateWindowsPath(path);
}

await mkdir(directory, { mode: 0o700, recursive: true });
await privatePath(directory, "directory");
const configPath = join(directory, "config.json");
await privatePath(configPath, "file");
const config = parsePrivateJson(await readFile(configPath, "utf8"));
if (
  config.version !== 1 ||
  (!config.worker && (!Array.isArray(config.sources) || config.sources.length > 20))
)
  throw new Error("Invalid event configuration");
if (config.worker) validateWorker(config.worker);
let sources = (config.sources ?? []).filter((source) => source.enabled === true);
const ids = new Set();
for (const source of sources) {
  validateSource(source);
  validateDestination(source.destination);
  if (ids.has(source.id)) throw new Error("Duplicate source id");
  ids.add(source.id);
}
const gmailHelper = await readFile(join(root, "gmail-source.py"), "utf8");
if (command === "check") {
  // Read-only baseline (no cursor) so each Gmail source reports its failure class.
  const gmail = {};
  for (const source of sources.filter((source) => source.type === "gmail")) {
    gmail[source.id] = await readSource(source, undefined, { gmailHelper }).then(
      () => "ok",
      (error) => error.kind ?? "failed",
    );
  }
  console.log(
    JSON.stringify({ valid: true, enabledSources: sources.length, hosted: !!config.worker, gmail }),
  );
  process.exit(Object.values(gmail).every((status) => status === "ok") ? 0 : 1);
}
if (!sources.length && !config.worker) throw new Error("No event source is enabled");

const lock = acquireProcessLock(join(directory, "worker.lock"), {
  entryPath: fileURLToPath(import.meta.url),
});
process.once("exit", lock.release);
const shutdown = new AbortController();
process.on("SIGINT", () => shutdown.abort());
process.on("SIGTERM", () => shutdown.abort());
const cursorPath = join(directory, "cursors.json");
try {
  let cursors = {};
  try {
    await privatePath(cursorPath, "file");
    cursors = parsePrivateJson(await readFile(cursorPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const delivery = await createDelivery({
    stateDirectory: join(directory, "delivery"),
    signal: shutdown.signal,
  });
  const sourceIdentity = (source) => {
    const { destination: _destination, enabled: _enabled, ...definition } = source;
    return `${source.id}:${createHash("sha256").update(JSON.stringify(definition)).digest("hex")}`;
  };
  // An expired grant needs the owner to reconnect; do not hammer Google every minute.
  const expired = new Set();
  let reports = [];
  do {
    const activeIds = [];
    if (config.worker) {
      try {
        sources = (await pollHosted(config.worker, reports, { signal: shutdown.signal })).filter(
          (source) => source.enabled === true,
        );
        for (const source of sources) {
          validateSource(source);
          validateDestination(source.destination);
        }
        const enabled = new Set(sources.map((source) => source.id));
        for (const id of Object.keys(cursors)) if (!enabled.has(id)) delete cursors[id];
      } catch {
        console.error(
          JSON.stringify({ error: "Hosted trigger synchronization failed; delivery paused" }),
        );
        if (command === "once") {
          process.exitCode = 1;
          break;
        }
        for (let seconds = 0; seconds < 60 && !shutdown.signal.aborted; seconds++)
          await new Promise((done) => setTimeout(done, 1000));
        continue;
      }
    }
    reports = [];
    for (const source of sources) {
      if (shutdown.signal.aborted) break;
      const identity = sourceIdentity(source);
      const fingerprint = identity.slice(identity.indexOf(":") + 1);
      activeIds.push(identity);
      if (expired.has(identity)) {
        reports.push({ id: source.id, error: true, queued: 0, pending: 0 });
        if (command === "once") process.exitCode = 1;
        continue;
      }
      try {
        const previous =
          cursors[source.id]?.fingerprint === fingerprint ? cursors[source.id].cursor : undefined;
        const page = await readSource(source, previous, { gmailHelper });
        if (!page || !Array.isArray(page.events) || page.cursor === undefined)
          throw new Error("Invalid event source page");
        const events = page.events.filter((event) => matches(source, event));
        const enqueued = await delivery.enqueue(
          `${source.id}:${fingerprint}`,
          events,
          source.destination,
        );
        cursors[source.id] = { fingerprint, cursor: page.cursor };
        const temporary = `${cursorPath}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(cursors), { mode: 0o600, flag: "wx" });
        await rename(temporary, cursorPath);
        console.log(JSON.stringify({ source: source.id, queued: events.length }));
        reports.push({
          id: source.id,
          error: false,
          queued: enqueued.enqueued,
          pending: enqueued.pending,
        });
      } catch (error) {
        reports.push({ id: source.id, error: true, queued: 0, pending: 0 });
        if (command === "once") process.exitCode = 1;
        if (error.kind === "auth_expired") expired.add(identity);
        console.error(
          JSON.stringify({
            source: source.id,
            ...(error.kind && { kind: error.kind }),
            error:
              error.kind === "auth_expired"
                ? "Google authorization expired; reconnect the account, then restart. Source paused."
                : "Source failed; cursor preserved. Check credentials, source configuration and queue capacity.",
          }),
        );
      }
    }
    if (config.worker) {
      try {
        const current = new Set(
          (await pollHosted(config.worker, reports, { signal: shutdown.signal }))
            .filter((source) => source.enabled === true)
            .map(sourceIdentity),
        );
        await delivery.retainSources(activeIds.filter((id) => current.has(id)));
      } catch {
        console.error(
          JSON.stringify({ error: "Hosted trigger confirmation failed; delivery paused" }),
        );
        if (command === "once") {
          process.exitCode = 1;
          break;
        }
        continue;
      }
    }
    const status = await delivery.flush();
    for (const report of reports) {
      report.error ||= !!status.blocked;
      report.pending = status.pending;
    }
    console.log(JSON.stringify({ delivery: status }));
    if (command === "once" && status.blocked) process.exitCode = 1;
    if (command === "once") break;
    // Wake regularly for shutdown without polling any external service again.
    for (let seconds = 0; seconds < 60 && !shutdown.signal.aborted; seconds++)
      await new Promise((done) => setTimeout(done, 1000));
  } while (!shutdown.signal.aborted);
} finally {
  lock.release();
}
