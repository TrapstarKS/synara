import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ThreadId } from "@synara/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { GitCoreShape } from "./git/Services/GitCore.ts";
import { makeGitCore } from "./git/Layers/GitCore.ts";
import { ServerConfig } from "./config.ts";
import type { ProjectionManagedWorktreeThread } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeStorageManagement } from "./storageManagement.ts";

const roots: string[] = [];
const old = new Date(Date.now() - 100 * 24 * 60 * 60 * 1_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function ageTree(target: string): Promise<void> {
  const stat = await fs.lstat(target);
  if (stat.isSymbolicLink()) {
    await fs.lutimes(target, old, old);
    return;
  }
  if (stat.isDirectory())
    for (const name of await fs.readdir(target)) await ageTree(path.join(target, name));
  await fs.utimes(target, old, old);
}

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "synara-storage-")));
  roots.push(root);
  const baseDir = path.join(root, ".synara");
  const stateDir = path.join(baseDir, "userdata");
  const worktreesDir = path.join(baseDir, "worktrees");
  const logsDir = path.join(stateDir, "logs");
  const iconsDir = path.join(stateDir, "app-icons");
  const attachmentsDir = path.join(stateDir, "attachments");
  const dbPath = path.join(stateDir, "state.sqlite");
  const workspaceRoot = path.join(root, "project");
  const gitDir = path.join(workspaceRoot, ".git", "worktrees", "task");
  for (const directory of [stateDir, worktreesDir, logsDir, iconsDir, attachmentsDir, gitDir])
    await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(dbPath, "database");
  await fs.writeFile(path.join(attachmentsDir, "image.png"), "attachment");
  const worktree = path.join(worktreesDir, "project", "task");
  await fs.mkdir(worktree, { recursive: true });
  await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  await fs.writeFile(path.join(worktree, "file.ts"), "source\n");
  const state = {
    dirty: false,
    detached: false,
    inUse: false,
    head: "deadbeef",
    ignored: "",
    owners: [
      {
        id: ThreadId.makeUnsafe("thread-old"),
        archivedAt: old.toISOString(),
        deletedAt: null,
        worktreePath: worktree,
        associatedWorktreePath: null,
      },
    ] as ProjectionManagedWorktreeThread[],
  };
  const remove = vi.fn((input: { path: string }) =>
    Effect.promise(() => fs.rm(input.path, { recursive: true })),
  );
  const snapshot = vi.fn((input: { cwd: string; outputPath: string }) =>
    Effect.promise(async () => {
      await fs.mkdir(input.outputPath, { recursive: true });
      await fs.writeFile(
        path.join(input.outputPath, "snapshot.json"),
        JSON.stringify({ sourceWorktree: input.cwd, createdAt: new Date().toISOString() }),
      );
    }),
  );
  const execute = vi.fn((input: { args: readonly string[] }) =>
    Effect.succeed({
      code: 0,
      stderr: "",
      stdout:
        input.args[0] === "ls-files"
          ? state.ignored
          : input.args[0] === "worktree"
            ? `worktree ${workspaceRoot}\n`
            : input.args.includes("--absolute-git-dir")
              ? gitDir
              : state.head,
    }),
  );
  const git = {
    execute,
    withMutation: (_root: string, action: Effect.Effect<unknown, unknown, unknown>) => action,
    statusDetails: () =>
      Effect.succeed({
        isRepo: true,
        branch: state.detached ? null : "synara/task",
        hasWorkingTreeChanges: state.dirty,
      }),
    snapshotWorktree: snapshot,
    removeWorktree: remove,
  } as unknown as GitCoreShape;
  const service = makeStorageManagement({
    config: { baseDir, stateDir, worktreesDir, attachmentsDir, logsDir, dbPath, homeDir: root },
    git,
    snapshotQuery: { listManagedWorktreeThreads: () => Effect.succeed(state.owners) },
    isWorktreeInUse: () => Effect.succeed(state.inUse),
  });
  await ageTree(worktree);
  return {
    root,
    baseDir,
    stateDir,
    worktreesDir,
    logsDir,
    iconsDir,
    attachmentsDir,
    dbPath,
    workspaceRoot,
    gitDir,
    worktree,
    state,
    service,
    remove,
    snapshot,
  };
}

describe("storage management", () => {
  it("protects ignored secrets and removes an old real Git worktree without deleting its branch", async () => {
    const h = await fixture();
    await fs.rm(h.worktree, { recursive: true });
    await fs.rm(path.join(h.workspaceRoot, ".git"), { recursive: true });
    await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* makeGitCore();
        const run = (cwd: string, args: string[]) =>
          git.execute({ operation: "storage.test", cwd, args });
        yield* run(h.workspaceRoot, ["init"]);
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(h.workspaceRoot, "file.ts"), "source\n");
          await fs.writeFile(path.join(h.workspaceRoot, ".gitignore"), ".env\nnode_modules/\n");
        });
        yield* run(h.workspaceRoot, ["add", "."]);
        yield* run(h.workspaceRoot, [
          "-c",
          "user.name=Storage Test",
          "-c",
          "user.email=storage@example.invalid",
          "commit",
          "-m",
          "fixture",
        ]);
        yield* run(h.workspaceRoot, ["worktree", "add", "-b", "storage-kept", h.worktree]);
        const service = makeStorageManagement({
          config: {
            baseDir: h.baseDir,
            stateDir: h.stateDir,
            worktreesDir: h.worktreesDir,
            attachmentsDir: h.attachmentsDir,
            logsDir: h.logsDir,
            dbPath: h.dbPath,
            homeDir: h.root,
          },
          git,
          snapshotQuery: { listManagedWorktreeThreads: () => Effect.succeed(h.state.owners) },
          isWorktreeInUse: () => Effect.succeed(false),
        });
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(h.worktree, ".env"), "test-only-secret");
          await ageTree(h.worktree);
        });
        let usage = yield* service.getUsage({ inactiveDays: 30 });
        expect(usage.items.find((item) => item.path === h.worktree)).toMatchObject({
          canDelete: false,
          reason: "dirty",
        });
        yield* Effect.promise(async () => {
          await fs.unlink(path.join(h.worktree, ".env"));
          await fs.mkdir(path.join(h.worktree, "node_modules"));
          await fs.writeFile(path.join(h.worktree, "node_modules", "generated.js"), "generated");
          await fs.mkdir(path.join(h.worktree, "node_modules", ".bin"));
          await fs.writeFile(path.join(h.root, "external-bin"), "external tool");
          await fs.symlink(
            path.join(h.root, "external-bin"),
            path.join(h.worktree, "node_modules", ".bin", "tool"),
          );
          await ageTree(h.worktree);
        });
        usage = yield* service.getUsage({ inactiveDays: 30 });
        const item = usage.items.find((entry) => entry.path === h.worktree)!;
        expect(item.canDelete).toBe(true);
        const cleaned = yield* service.cleanup({ scanId: usage.scanId, itemIds: [item.id] });
        expect(cleaned.deletedIds).toEqual([item.id]);
        yield* run(h.workspaceRoot, ["show-ref", "--verify", "refs/heads/storage-kept"]);
        yield* Effect.promise(async () => {
          await expect(fs.stat(h.worktree)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await fs.readFile(path.join(h.root, "external-bin"), "utf8")).toBe(
            "external tool",
          );
        });
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(h.workspaceRoot, h.stateDir, {
            homeDir: h.root,
            stateDir: h.stateDir,
          }),
        ),
        Effect.provide(NodeServices.layer),
        Effect.scoped,
      ),
    );
  });
  it("scans without deleting and counts protected conversation data", async () => {
    const h = await fixture();
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.snapshot).not.toHaveBeenCalled();
    expect(usage.items.find((item) => item.path === h.worktree)).toMatchObject({
      category: "worktrees",
      canDelete: true,
    });
    expect(usage.categories.find((item) => item.id === "conversations")?.totalBytes).toBe(18);
    expect(
      usage.items
        .filter((item) => item.category === "conversations")
        .every((item) => !item.canDelete),
    ).toBe(true);
    expect(usage.totalBytes).toBe(usage.items.reduce((sum, item) => sum + item.bytes, 0));
  });

  it("removes only selected archived clean worktrees, snapshots first and keeps their branch", async () => {
    const h = await fixture();
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    const item = usage.items.find((item) => item.path === h.worktree)!;
    const result = await Effect.runPromise(
      h.service.cleanup({ scanId: usage.scanId, itemIds: [item.id] }),
    );
    expect(result).toEqual({ deletedIds: [item.id], skippedIds: [], freedBytes: item.bytes });
    expect(h.snapshot).toHaveBeenCalledOnce();
    expect(h.remove).toHaveBeenCalledWith({
      cwd: h.workspaceRoot,
      path: h.worktree,
      force: false,
      reclaimTemporaryBranch: false,
    });
    expect(h.snapshot.mock.invocationCallOrder[0]).toBeLessThan(
      h.remove.mock.invocationCallOrder[0]!,
    );
    await expect(fs.stat(h.dbPath)).resolves.toBeDefined();
    await expect(
      Effect.runPromise(h.service.cleanup({ scanId: usage.scanId, itemIds: [item.id] })),
    ).rejects.toThrow("expired");
  });

  it.each(["active", "dirty", "detached", "unowned", "locked", "recent"] as const)(
    "protects %s worktrees",
    async (reason) => {
      const h = await fixture();
      if (reason === "active") h.state.inUse = true;
      if (reason === "dirty") h.state.dirty = true;
      if (reason === "detached") h.state.detached = true;
      if (reason === "unowned") h.state.owners = [];
      if (reason === "locked") await fs.writeFile(path.join(h.gitDir, "locked"), "lock");
      if (reason === "recent") await fs.writeFile(path.join(h.worktree, "new.txt"), "new work");
      const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
      expect(usage.items.find((item) => item.path === h.worktree)).toMatchObject({
        canDelete: false,
        reason,
      });
      expect(h.remove).not.toHaveBeenCalled();
    },
  );

  it.each(["restored", "dirty", "head", "new-file", "runtime"])(
    "revalidates %s changes after preview",
    async (change) => {
      const h = await fixture();
      const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
      const item = usage.items.find((item) => item.path === h.worktree)!;
      if (change === "restored") h.state.owners[0] = { ...h.state.owners[0]!, archivedAt: null };
      if (change === "dirty") h.state.dirty = true;
      if (change === "head") h.state.head = "another-head";
      if (change === "new-file") await fs.writeFile(path.join(h.worktree, "new.txt"), "keep");
      if (change === "runtime") h.state.inUse = true;
      expect(
        await Effect.runPromise(h.service.cleanup({ scanId: usage.scanId, itemIds: [item.id] })),
      ).toMatchObject({ deletedIds: [], skippedIds: [item.id], freedBytes: 0 });
      expect(h.remove).not.toHaveBeenCalled();
    },
  );

  it("revalidates worktree owners again after making the recovery snapshot", async () => {
    const h = await fixture();
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    const item = usage.items.find((item) => item.path === h.worktree)!;
    h.snapshot.mockImplementationOnce(() =>
      Effect.sync(() => {
        h.state.owners = [];
      }),
    );
    const result = await Effect.runPromise(
      h.service.cleanup({ scanId: usage.scanId, itemIds: [item.id] }),
    );
    expect(result.skippedIds).toEqual([item.id]);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("keeps ignored local files while allowing only regenerable dependency caches", async () => {
    const h = await fixture();
    h.state.ignored = ".env\0";
    let usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    expect(usage.items.find((item) => item.path === h.worktree)).toMatchObject({
      canDelete: false,
      reason: "dirty",
    });
    h.state.ignored = "node_modules/package/index.js\0.next/cache/entry\0";
    usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    expect(usage.items.find((item) => item.path === h.worktree)?.canDelete).toBe(true);
    const item = usage.items.find((item) => item.path === h.worktree)!;
    h.state.ignored = "node_modules/package/index.js\0.env\0";
    expect(
      (await Effect.runPromise(h.service.cleanup({ scanId: usage.scanId, itemIds: [item.id] })))
        .skippedIds,
    ).toEqual([item.id]);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("cleans old rotated logs and generated icons without touching active logs or terminal history", async () => {
    const h = await fixture();
    const rotated = path.join(h.logsDir, "server.log.1");
    const current = path.join(h.logsDir, "server.log");
    const terminal = path.join(h.logsDir, "terminals", "task.log.1");
    const icon = path.join(h.iconsDir, "app.png");
    await fs.mkdir(path.dirname(terminal));
    for (const file of [rotated, current, terminal, icon]) {
      await fs.writeFile(file, "test");
      await fs.utimes(file, old, old);
    }
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 60 }));
    const chosen = usage.items.filter((item) => [rotated, icon].includes(item.path));
    expect(chosen.every((item) => item.canDelete)).toBe(true);
    const result = await Effect.runPromise(
      h.service.cleanup({ scanId: usage.scanId, itemIds: chosen.map((item) => item.id) }),
    );
    expect(result.deletedIds).toHaveLength(2);
    expect(result.freedBytes).toBe(8);
    await expect(fs.stat(rotated)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(icon)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(current)).resolves.toBeDefined();
    await expect(fs.stat(terminal)).resolves.toBeDefined();
  });

  it("rejects tampered or expired previews and skips changed files", async () => {
    const h = await fixture();
    const rotated = path.join(h.logsDir, "server.log.2");
    await fs.writeFile(rotated, "old");
    await fs.utimes(rotated, old, old);
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    const item = usage.items.find((item) => item.path === rotated)!;
    await expect(
      Effect.runPromise(
        h.service.cleanup({ scanId: usage.scanId, itemIds: ["../../state.sqlite"] }),
      ),
    ).rejects.toThrow("not part");
    await fs.writeFile(rotated, "new log data");
    expect(
      await Effect.runPromise(h.service.cleanup({ scanId: usage.scanId, itemIds: [item.id] })),
    ).toMatchObject({ skippedIds: [item.id] });
    const second = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60 * 1_000);
    await expect(
      Effect.runPromise(
        h.service.cleanup({ scanId: second.scanId, itemIds: [second.items[0]!.id] }),
      ),
    ).rejects.toThrow("expired");
  });

  it("does not follow symlinks or count a sibling channel", async () => {
    const h = await fixture();
    const outside = path.join(h.root, "foreign.txt");
    await fs.writeFile(outside, "do not touch");
    await fs.symlink(outside, path.join(h.iconsDir, "outside.png"));
    await fs.mkdir(path.join(h.baseDir, "dev"));
    await fs.writeFile(path.join(h.baseDir, "dev", "private.txt"), "other channel");
    const unowned = path.join(h.worktreesDir, "unregistered");
    await fs.mkdir(unowned);
    await fs.writeFile(path.join(unowned, "file"), "preserve");
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    expect(usage.truncated).toBe(true);
    expect(usage.items.find((item) => item.path.endsWith("outside.png"))).toMatchObject({
      canDelete: false,
      reason: "unavailable",
      bytes: 0,
    });
    expect(usage.items.some((item) => item.path === path.join(h.baseDir, "dev"))).toBe(false);
    expect(usage.items.find((item) => item.path === h.worktreesDir)).toMatchObject({
      bytes: 8,
      canDelete: false,
      reason: "unowned",
    });
    expect(await fs.readFile(outside, "utf8")).toBe("do not touch");
  });

  it("does not scan a userdata symlink into another storage home", async () => {
    const h = await fixture();
    const foreignState = path.join(h.root, "foreign-state");
    await fs.rename(h.stateDir, foreignState);
    const foreignLog = path.join(foreignState, "logs", "server.log.1");
    await fs.writeFile(foreignLog, "foreign log");
    await fs.utimes(foreignLog, old, old);
    await fs.symlink(foreignState, h.stateDir, "dir");
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    expect(usage.truncated).toBe(true);
    expect(usage.items.find((item) => item.path === h.stateDir)).toMatchObject({
      canDelete: false,
      reason: "unavailable",
      bytes: 0,
    });
    expect(
      usage.items.some(
        (item) => item.path.includes("foreign-state") || item.path.endsWith("server.log.1"),
      ),
    ).toBe(false);
    expect(await fs.readFile(foreignLog, "utf8")).toBe("foreign log");
  });

  it("rejects a parent-directory symlink swap after the preview", async () => {
    const h = await fixture();
    const logfile = path.join(h.logsDir, "server.log.1");
    await fs.writeFile(logfile, "preserved");
    await fs.utimes(logfile, old, old);
    const usage = await Effect.runPromise(h.service.getUsage({ inactiveDays: 30 }));
    const item = usage.items.find((entry) => entry.path === logfile)!;
    const movedState = path.join(h.root, "moved-state");
    await fs.rename(h.stateDir, movedState);
    await fs.symlink(movedState, h.stateDir, "dir");
    const result = await Effect.runPromise(
      h.service.cleanup({ scanId: usage.scanId, itemIds: [item.id] }),
    );
    expect(result).toMatchObject({ deletedIds: [], skippedIds: [item.id], freedBytes: 0 });
    expect(await fs.readFile(path.join(movedState, "logs", "server.log.1"), "utf8")).toBe(
      "preserved",
    );
  });
});
