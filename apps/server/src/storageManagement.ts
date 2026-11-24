import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";

import type {
  ServerStorageCleanupInput,
  ServerStorageCleanupResult,
  ServerStorageItem,
  ServerStorageUsageInput,
  ServerStorageUsageResult,
  StorageCategoryId,
  StorageProtectionReason,
} from "@synara/contracts";
import { Effect } from "effect";

import type { ServerConfigShape } from "./config.ts";
import type { GitCoreShape } from "./git/Services/GitCore.ts";
import type { ProjectionSnapshotQueryShape } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  discardEmptyManagedWorktreeParent,
  isManagedWorktreePath,
  listManagedWorktrees,
  managedWorktreeSnapshotsDir,
  type ManagedWorktreeThreadRef,
} from "./managedWorktrees.ts";
import { makeKeyedLock } from "./provider/keyedLock.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;
const SCAN_TTL_MS = 10 * 60 * 1_000;
const MAX_SCANS = 8;
const MAX_ITEMS = 2_000;
const MAX_SCAN_BYTES = 1_048_576;
const SCAN_BUDGET_MS = 60_000;
const MAX_ENTRIES = 100_000;
const MAX_DEPTH = 32;
const CATEGORIES: ReadonlyArray<StorageCategoryId> = [
  "worktrees",
  "conversations",
  "logs",
  "caches",
  "snapshots",
  "other",
];

type StorageConfig = Pick<
  ServerConfigShape,
  "baseDir" | "stateDir" | "worktreesDir" | "attachmentsDir" | "logsDir" | "dbPath" | "homeDir"
>;
interface Dependencies {
  readonly config: StorageConfig;
  readonly git: GitCoreShape;
  readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "listManagedWorktreeThreads">;
  readonly isWorktreeInUse: (
    worktreePath: string,
    threadIds: ReadonlyArray<string>,
  ) => Effect.Effect<boolean, Error>;
}
interface TreeInfo {
  readonly bytes: number;
  readonly newestMs: number;
  readonly fingerprint: string;
  readonly incomplete: boolean;
}
interface Candidate {
  readonly item: ServerStorageItem;
  readonly anchorRoot: string;
  readonly root: string;
  readonly fingerprint: string;
  readonly workspaceRoot?: string;
  readonly ownerKey?: string;
  readonly head?: string;
  readonly fileIdentity?: string;
}
interface Scan {
  readonly createdAt: number;
  readonly inactiveDays: ServerStorageUsageInput["inactiveDays"];
  readonly candidates: ReadonlyMap<string, Candidate>;
}

const error = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));
const io = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: error });
const isMissing = (cause: unknown) => (cause as NodeJS.ErrnoException).code === "ENOENT";
const inside = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};
const statKey = (stat: Awaited<ReturnType<typeof fs.lstat>>) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}`;
const fileIdentity = (stat: Awaited<ReturnType<typeof fs.lstat>>) =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.mode}`;

async function ownedDirectory(root: string, directory: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(directory);
    return (
      stat.isDirectory() && !stat.isSymbolicLink() && inside(root, await fs.realpath(directory))
    );
  } catch (cause) {
    if (isMissing(cause)) return false;
    throw cause;
  }
}

async function canonical(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch (cause) {
    if (!isMissing(cause)) throw cause;
    return path.resolve(target);
  }
}

async function safePath(root: string, target: string): Promise<boolean> {
  if (!inside(root, target)) return false;
  let current = root;
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
  for (const segment of path.relative(root, target).split(path.sep)) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) return false;
  }
  return inside(root, await fs.realpath(target));
}

async function measure(
  target: string,
  budget: { remaining: number; deadline?: number },
  excluded: ReadonlySet<string> = new Set(),
  allowInternalLinks = false,
): Promise<TreeInfo> {
  let bytes = 0;
  let newestMs = 0;
  let incomplete = false;
  const hash = createHash("sha256");
  async function visit(filename: string, depth: number): Promise<void> {
    if (excluded.has(filename)) return;
    if (
      --budget.remaining < 0 ||
      depth > MAX_DEPTH ||
      (budget.deadline !== undefined && Date.now() >= budget.deadline)
    ) {
      incomplete = true;
      return;
    }
    try {
      const stat = await fs.lstat(filename);
      hash.update(path.relative(target, filename)).update("\0").update(statKey(stat)).update("\0");
      newestMs = Math.max(newestMs, stat.mtimeMs);
      if (stat.isSymbolicLink()) {
        if (allowInternalLinks && filename !== target) bytes += stat.size;
        else incomplete = true;
        return;
      }
      if (stat.isFile()) {
        bytes += stat.size;
        return;
      }
      if (!stat.isDirectory()) {
        incomplete = true;
        return;
      }
      const directory = await fs.opendir(filename);
      const names: string[] = [];
      try {
        for await (const entry of directory) {
          if (names.length >= budget.remaining) {
            incomplete = true;
            break;
          }
          names.push(entry.name);
        }
      } finally {
        await directory.close().catch(() => {});
      }
      for (const name of names.toSorted()) {
        if (
          budget.remaining <= 0 ||
          (budget.deadline !== undefined && Date.now() >= budget.deadline)
        ) {
          incomplete = true;
          break;
        }
        await visit(path.join(filename, name), depth + 1);
      }
    } catch {
      incomplete = true;
      hash.update("unavailable");
    }
  }
  await visit(target, 0);
  return { bytes, newestMs, fingerprint: hash.digest("hex"), incomplete };
}

async function children(directory: string, onTruncated: () => void = () => {}): Promise<string[]> {
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
    const result: string[] = [];
    for await (const entry of await fs.opendir(directory)) {
      if (result.length >= MAX_ITEMS) {
        onTruncated();
        break;
      }
      result.push(path.join(directory, entry.name));
    }
    return result.toSorted();
  } catch (cause) {
    if (!isMissing(cause)) onTruncated();
    return [];
  }
}

async function indexWorktreeOwners(threads: ReadonlyArray<ManagedWorktreeThreadRef>) {
  const paths = new Map<string, string>();
  const owners = new Map<string, ManagedWorktreeThreadRef[]>();
  for (const thread of threads) {
    const linked = new Set<string>();
    for (const recorded of [thread.worktreePath, thread.associatedWorktreePath]) {
      if (!recorded) continue;
      const target = paths.get(recorded) ?? (await canonical(recorded));
      paths.set(recorded, target);
      linked.add(target);
    }
    for (const target of linked) {
      const group = owners.get(target);
      if (group) group.push(thread);
      else owners.set(target, [thread]);
    }
  }
  return owners;
}

async function scanStat(filename: string, onTruncated: () => void) {
  try {
    return await fs.lstat(filename);
  } catch (cause) {
    if (!isMissing(cause)) onTruncated();
    return null;
  }
}
const ownerKey = (owners: ReadonlyArray<ManagedWorktreeThreadRef>) =>
  JSON.stringify(
    owners
      .map(({ id, archivedAt, deletedAt, worktreePath, associatedWorktreePath }) => ({
        id,
        archivedAt,
        deletedAt,
        worktreePath,
        associatedWorktreePath,
      }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  );

function ownerReason(
  owners: ReadonlyArray<ManagedWorktreeThreadRef>,
  cutoff: number,
): StorageProtectionReason | null {
  if (owners.length === 0) return "unowned";
  for (const owner of owners) {
    const date = owner.deletedAt ?? owner.archivedAt;
    if (!date) return "active";
    const time = Date.parse(date);
    if (!Number.isFinite(time) || time > cutoff) return "recent";
  }
  return null;
}

export function makeStorageManagement(deps: Dependencies) {
  const scans = new Map<string, Scan>();
  const lock = makeKeyedLock<string>();
  const gitState = (worktreePath: string) =>
    Effect.gen(function* () {
      const status = yield* deps.git.statusDetails(worktreePath);
      if (!status.isRepo) return { reason: "unavailable" as const, head: "" };
      if (status.hasWorkingTreeChanges) return { reason: "dirty" as const, head: "" };
      if (!status.branch) return { reason: "detached" as const, head: "" };
      const ignored = yield* deps.git.execute({
        operation: "StorageManagement.worktreeIgnoredFiles",
        cwd: worktreePath,
        args: [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
          "-z",
        ],
        timeoutMs: 5_000,
        maxOutputBytes: 1_048_576,
      });
      if (
        ignored.stdoutTruncated ||
        ignored.stdout
          .split("\0")
          .some(
            (file) =>
              file &&
              !file
                .split("/")
                .some((segment) =>
                  ["node_modules", ".next", ".turbo", ".vite", ".cache"].includes(segment),
                ),
          )
      ) {
        return { reason: "dirty" as const, head: "" };
      }
      const result = yield* deps.git.execute({
        operation: "StorageManagement.worktreeIdentity",
        cwd: worktreePath,
        args: ["rev-parse", "--verify", "HEAD"],
        timeoutMs: 5_000,
      });
      const gitDir = yield* deps.git.execute({
        operation: "StorageManagement.worktreeLock",
        cwd: worktreePath,
        args: ["rev-parse", "--absolute-git-dir"],
        timeoutMs: 5_000,
      });
      const locked = yield* io(async () =>
        fs
          .lstat(path.join(gitDir.stdout.trim(), "locked"))
          .then(() => true)
          .catch((cause: unknown) => {
            if (isMissing(cause)) return false;
            throw cause;
          }),
      );
      return {
        reason: locked ? ("locked" as const) : null,
        head: `${status.branch}\0${result.stdout.trim()}`,
      };
    });

  const getUsage = (
    input: ServerStorageUsageInput,
  ): Effect.Effect<ServerStorageUsageResult, Error> =>
    lock.withLock(
      "storage",
      Effect.gen(function* () {
        const now = Date.now();
        const cutoff = now - input.inactiveDays * DAY_MS;
        for (const [id, scan] of scans) if (now - scan.createdAt > SCAN_TTL_MS) scans.delete(id);
        while (scans.size >= MAX_SCANS) scans.delete(scans.keys().next().value!);
        const scanId = randomUUID();
        const candidates = new Map<string, Candidate>();
        const items: ServerStorageItem[] = [];
        const budget = { remaining: MAX_ENTRIES, deadline: now + SCAN_BUDGET_MS };
        let payloadBytes = 0;
        let truncated = false;
        const add = (
          category: StorageCategoryId,
          filename: string,
          tree: TreeInfo,
          reason: StorageProtectionReason | null,
          extra?: Omit<Candidate, "item" | "fingerprint" | "anchorRoot">,
        ) => {
          truncated ||= tree.incomplete;
          if (items.length >= MAX_ITEMS) {
            truncated = true;
            return;
          }
          const item: ServerStorageItem = {
            id: randomUUID(),
            category,
            name: path.basename(filename),
            path: filename,
            bytes: tree.bytes,
            lastModifiedAt: tree.newestMs > 0 ? new Date(tree.newestMs).toISOString() : null,
            canDelete: reason === null && !tree.incomplete,
            reason: tree.incomplete ? "unavailable" : reason,
          };
          payloadBytes += Buffer.byteLength(JSON.stringify(item));
          if (payloadBytes > MAX_SCAN_BYTES) {
            truncated = true;
            return;
          }
          items.push(item);
          if (item.canDelete && extra)
            candidates.set(item.id, {
              ...extra,
              anchorRoot: baseRoot,
              item,
              fingerprint: tree.fingerprint,
            });
        };
        const baseRoot = yield* io(() => canonical(deps.config.baseDir));
        const stateOwned = yield* io(() => ownedDirectory(baseRoot, deps.config.stateDir));
        const stateRoot = yield* io(() => canonical(deps.config.stateDir));
        const worktreesRoot = yield* io(() => canonical(deps.config.worktreesDir));
        const worktreesOwned = yield* io(() => ownedDirectory(baseRoot, deps.config.worktreesDir));
        const markTruncated = () => {
          truncated = true;
        };
        const scanLimitReached = () => {
          if (
            budget.remaining > 0 &&
            Date.now() < budget.deadline &&
            items.length < MAX_ITEMS &&
            payloadBytes <= MAX_SCAN_BYTES
          )
            return false;
          markTruncated();
          return true;
        };
        const worktrees = worktreesOwned
          ? yield* listManagedWorktrees({
              worktreesDir: worktreesRoot,
              git: deps.git,
            }).pipe(
              Effect.timeout(15_000),
              Effect.catch(() => {
                markTruncated();
                return Effect.succeed([]);
              }),
            )
          : [];
        const ownersByPath = worktrees.length
          ? yield* deps.snapshotQuery
              .listManagedWorktreeThreads()
              .pipe(Effect.flatMap((threads) => io(() => indexWorktreeOwners(threads))))
          : new Map<string, ManagedWorktreeThreadRef[]>();
        for (const entry of worktrees.slice(0, MAX_ITEMS)) {
          if (scanLimitReached()) break;
          const tree = yield* io(() => measure(entry.path, budget, undefined, true));
          const owners = ownersByPath.get(entry.path) ?? [];
          let reason: StorageProtectionReason | null = tree.incomplete
            ? "unavailable"
            : ownerReason(owners, cutoff);
          if (!reason && tree.newestMs > cutoff) reason = "recent";
          if (
            !reason &&
            !(yield* io(() => safePath(worktreesRoot, entry.path)).pipe(
              Effect.catch(() => Effect.succeed(false)),
            ))
          )
            reason = "unavailable";
          if (
            !reason &&
            (yield* deps.isWorktreeInUse(
              entry.path,
              owners.map(({ id }) => id),
            ))
          )
            reason = "active";
          const state = reason
            ? { reason, head: "" }
            : yield* gitState(entry.path).pipe(
                Effect.catch(() => Effect.succeed({ reason: "unavailable" as const, head: "" })),
              );
          add("worktrees", entry.path, tree, state.reason, {
            root: worktreesRoot,
            workspaceRoot: entry.workspaceRoot,
            ownerKey: ownerKey(owners),
            head: state.head,
          });
        }
        truncated ||= worktrees.length > MAX_ITEMS;
        const unmanaged = (yield* io(() => scanStat(deps.config.worktreesDir, markTruncated)))
          ? yield* io(() =>
              measure(
                worktreesOwned ? worktreesRoot : deps.config.worktreesDir,
                budget,
                new Set(worktrees.map(({ path }) => path)),
              ),
            )
          : null;
        if (unmanaged && (unmanaged.bytes > 0 || unmanaged.incomplete))
          add("worktrees", worktreesRoot, unmanaged, "unowned");

        if (!stateOwned)
          add(
            "other",
            deps.config.stateDir,
            { bytes: 0, newestMs: 0, fingerprint: "", incomplete: true },
            "unavailable",
          );
        const stateChildren = stateOwned ? yield* io(() => children(stateRoot, markTruncated)) : [];
        const logsRoot = yield* io(() => canonical(deps.config.logsDir));
        const logsOwned =
          stateOwned && (yield* io(() => ownedDirectory(stateRoot, deps.config.logsDir)));
        const iconsRoot = path.join(stateRoot, "app-icons");
        const logFiles = yield* io(async () => {
          const found: string[] = [];
          const visit = async (directory: string, depth: number): Promise<void> => {
            for (const filename of await children(directory, markTruncated)) {
              if (scanLimitReached() || found.length >= MAX_ITEMS) {
                truncated = true;
                break;
              }
              budget.remaining--;
              const stat = await scanStat(filename, markTruncated);
              if (!stat) continue;
              if (stat.isDirectory() && !stat.isSymbolicLink() && depth < 5)
                await visit(filename, depth + 1);
              else found.push(filename);
            }
          };
          if (logsOwned) await visit(logsRoot, 0);
          return found;
        });
        for (const filename of logFiles) {
          if (scanLimitReached()) break;
          const tree = yield* io(() => measure(filename, budget));
          const relative = path.relative(logsRoot, filename);
          const stat = yield* io(() => scanStat(filename, markTruncated));
          if (!stat) continue;
          const eligible =
            stat.isFile() &&
            /\.log\.[1-9]\d*$/.test(filename) &&
            !relative.split(path.sep).includes("terminals") &&
            tree.newestMs <= cutoff;
          add("logs", filename, tree, eligible ? null : "read-only", {
            root: logsRoot,
            fileIdentity: fileIdentity(stat),
          });
        }
        for (const filename of stateOwned
          ? yield* io(() => children(iconsRoot, markTruncated))
          : []) {
          if (scanLimitReached()) break;
          const tree = yield* io(() => measure(filename, budget));
          const stat = yield* io(() => scanStat(filename, markTruncated));
          if (!stat) continue;
          const eligible =
            stat.isFile() && /\.(?:png|ico|jpe?g|webp)$/i.test(filename) && tree.newestMs <= cutoff;
          add("caches", filename, tree, eligible ? null : "recent", {
            root: iconsRoot,
            fileIdentity: fileIdentity(stat),
          });
        }
        for (const filename of stateChildren) {
          if (scanLimitReached()) break;
          if (
            [path.join(stateRoot, path.basename(deps.config.logsDir)), iconsRoot].includes(
              path.resolve(filename),
            )
          )
            continue;
          const tree = yield* io(() => measure(filename, budget, undefined, true));
          const category =
            path.resolve(filename) ===
              path.join(stateRoot, path.basename(deps.config.attachmentsDir)) ||
            path.basename(filename).startsWith(path.basename(deps.config.dbPath))
              ? "conversations"
              : "other";
          add(category, filename, tree, "read-only");
        }
        // Only snapshots whose manifest points at this instance's worktrees belong in its total.
        for (const filename of yield* io(() =>
          children(managedWorktreeSnapshotsDir(deps.config.homeDir), markTruncated),
        )) {
          if (scanLimitReached()) break;
          const belongs = yield* io(async () => {
            try {
              const manifestPath = path.join(filename, "snapshot.json");
              if (!(await safePath(filename, manifestPath))) return false;
              const stat = await fs.lstat(manifestPath);
              if (!stat.isFile() || stat.size > 32_768) return false;
              const manifest: unknown = JSON.parse(await fs.readFile(manifestPath, "utf8"));
              if (
                !manifest ||
                typeof manifest !== "object" ||
                !("sourceWorktree" in manifest) ||
                typeof manifest.sourceWorktree !== "string"
              )
                return false;
              if (
                !isManagedWorktreePath({
                  worktreesDir: deps.config.worktreesDir,
                  worktreePath: manifest.sourceWorktree,
                }) &&
                !isManagedWorktreePath({
                  worktreesDir: worktreesRoot,
                  worktreePath: manifest.sourceWorktree,
                })
              )
                return false;
              return isManagedWorktreePath({
                worktreesDir: worktreesRoot,
                worktreePath: await canonical(manifest.sourceWorktree),
              });
            } catch {
              return false;
            }
          });
          if (belongs)
            add(
              "snapshots",
              filename,
              yield* io(() => measure(filename, budget, undefined, true)),
              "read-only",
            );
        }
        // Include instance-level state, excluding another channel's state and managed worktrees.
        for (const filename of yield* io(() => children(baseRoot, markTruncated))) {
          if (scanLimitReached()) break;
          if (
            [
              stateRoot,
              worktreesRoot,
              path.resolve(managedWorktreeSnapshotsDir(deps.config.homeDir)),
            ].includes(path.resolve(filename))
          )
            continue;
          if (["dev", "userdata"].includes(path.basename(filename))) continue;
          add(
            "other",
            filename,
            yield* io(() => measure(filename, budget, undefined, true)),
            "read-only",
          );
        }
        const finishedAt = Date.now();
        scans.set(scanId, { createdAt: finishedAt, inactiveDays: input.inactiveDays, candidates });
        const categories = CATEGORIES.map((id) => {
          const selected = items.filter((item) => item.category === id);
          return {
            id,
            totalBytes: selected.reduce((n, item) => n + item.bytes, 0),
            reclaimableBytes: selected.reduce(
              (n, item) => n + (item.canDelete ? item.bytes : 0),
              0,
            ),
            itemCount: selected.length,
          };
        });
        return {
          scanId,
          scannedAt: new Date(finishedAt).toISOString(),
          inactiveDays: input.inactiveDays,
          rootPath: baseRoot,
          totalBytes: categories.reduce((n, item) => n + item.totalBytes, 0),
          reclaimableBytes: categories.reduce((n, item) => n + item.reclaimableBytes, 0),
          categories,
          items,
          truncated,
        };
      }),
    );

  const cleanup = (
    input: ServerStorageCleanupInput,
  ): Effect.Effect<ServerStorageCleanupResult, Error> =>
    lock.withLock(
      "storage",
      Effect.gen(function* () {
        const scan = scans.get(input.scanId);
        if (!scan || Date.now() - scan.createdAt > SCAN_TTL_MS)
          return yield* Effect.fail(
            new Error("This storage preview expired. Refresh it before cleaning up."),
          );
        const ids = [...new Set(input.itemIds)];
        if (ids.some((id) => !scan.candidates.has(id)))
          return yield* Effect.fail(
            new Error("The cleanup selection is not part of this storage preview."),
          );
        scans.delete(input.scanId);
        const deletedIds: string[] = [];
        const skippedIds: string[] = [];
        let freedBytes = 0;
        for (const id of ids) {
          const candidate = scan.candidates.get(id)!;
          const remove = Effect.gen(function* () {
            const matches = yield* io(
              async () =>
                (await safePath(candidate.anchorRoot, candidate.root)) &&
                (await safePath(candidate.root, candidate.item.path)) &&
                (
                  await measure(
                    candidate.item.path,
                    { remaining: MAX_ENTRIES },
                    undefined,
                    candidate.workspaceRoot !== undefined,
                  )
                ).fingerprint === candidate.fingerprint,
            );
            if (!matches) return false;
            return true;
          });
          const removed = candidate.workspaceRoot
            ? yield* deps.git
                .withMutation(
                  candidate.workspaceRoot,
                  Effect.gen(function* () {
                    const verify = Effect.gen(function* () {
                      if (!(yield* remove)) return false;
                      const threads = yield* deps.snapshotQuery.listManagedWorktreeThreads();
                      const owners =
                        (yield* io(() => indexWorktreeOwners(threads))).get(candidate.item.path) ??
                        [];
                      if (
                        ownerKey(owners) !== candidate.ownerKey ||
                        ownerReason(owners, Date.now() - scan.inactiveDays * DAY_MS) !== null
                      )
                        return false;
                      if (
                        yield* deps.isWorktreeInUse(
                          candidate.item.path,
                          owners.map(({ id }) => id),
                        )
                      )
                        return false;
                      const state = yield* gitState(candidate.item.path);
                      return state.reason === null && state.head === candidate.head;
                    });
                    if (!(yield* verify)) return false;
                    const snapshots = managedWorktreeSnapshotsDir(deps.config.homeDir);
                    yield* io(() => fs.mkdir(snapshots, { recursive: true, mode: 0o700 }));
                    if (!(yield* io(() => ownedDirectory(path.dirname(snapshots), snapshots))))
                      return false;
                    yield* deps.git.snapshotWorktree({
                      cwd: candidate.item.path,
                      outputPath: path.join(snapshots, `storage-${randomUUID()}`),
                    });
                    if (!(yield* verify)) return false;
                    yield* deps.git.removeWorktree({
                      cwd: candidate.workspaceRoot!,
                      path: candidate.item.path,
                      force: false,
                      reclaimTemporaryBranch: false,
                    });
                    yield* discardEmptyManagedWorktreeParent({
                      worktreesDir: deps.config.worktreesDir,
                      worktreePath: candidate.item.path,
                    });
                    return true;
                  }),
                )
                .pipe(Effect.catch(() => Effect.succeed(false)))
            : yield* remove.pipe(
                Effect.flatMap((matches) =>
                  matches
                    ? io(async () => {
                        const source = candidate.item.path;
                        const stat = await fs.lstat(source);
                        if (!stat.isFile() || stat.isSymbolicLink()) return false;
                        if (fileIdentity(stat) !== candidate.fileIdentity) return false;
                        const quarantine = await fs.mkdtemp(
                          path.join(path.dirname(source), ".synara-cleanup-"),
                        );
                        const target = path.join(quarantine, "file");
                        try {
                          if (
                            !(await safePath(candidate.root, quarantine)) ||
                            !(await safePath(candidate.root, source))
                          )
                            return false;
                          await fs.rename(source, target);
                          const quarantined = await fs.lstat(target);
                          if (fileIdentity(stat) !== fileIdentity(quarantined)) {
                            await fs
                              .link(target, source)
                              .then(() => fs.unlink(target))
                              .catch(() => {});
                            return false;
                          }
                          await fs.unlink(target);
                          return true;
                        } finally {
                          await fs.rmdir(quarantine).catch(() => {});
                        }
                      })
                    : Effect.succeed(false),
                ),
                Effect.catch(() => Effect.succeed(false)),
              );
          if (removed) {
            deletedIds.push(id);
            freedBytes += candidate.item.bytes;
          } else skippedIds.push(id);
        }
        return { deletedIds, skippedIds, freedBytes };
      }),
    );
  return { getUsage, cleanup };
}
