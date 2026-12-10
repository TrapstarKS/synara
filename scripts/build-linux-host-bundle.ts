// Builds the Linux host bundle (BOTN-D03) for one CPU:
//
//   node scripts/build-linux-host-bundle.ts --arch x64 \
//     --server-tarball release-server/synara-server-<version>.tar.gz --out release-host
//
// Inputs are the server tarball from `node apps/server/scripts/cli.ts pack`, the
// repository lockfile and patches (frozen install for linux/<arch>), the
// tracked companion sources, and the official Node 24 build pinned by digest in
// scripts/lib/linux-host-bundle.ts. Output: <name>.tar.gz and <name>.tar.gz.sha256.
//
// node-pty ships no Linux prebuilds, so its binding is compiled here and the
// build must run on linux/<arch>. Elsewhere, --proof produces a "-proof"
// bundle without the binding for local checks; publish-gitlab-host-bundle.sh
// refuses it. Nothing here publishes or signs anything.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { hashFile } from "./lib/file-digest.ts";
import {
  HOST_BUNDLE_LAUNCHERS,
  HOST_BUNDLE_MANIFEST_FILE,
  HOST_BUNDLE_NODE,
  NODE_PTY_BINDING,
  assertHostBundleArchiveEntries,
  collectHostBundleFiles,
  createHostBundleManifest,
  formatSha256Line,
  hostBundleArchiveName,
  hostBundleLauncher,
  hostBundleName,
  isForeignPrebuildDirectory,
  isHostBundleCompanionFile,
  isMuslOnlyEntry,
  nodeDistributionFileName,
  nodeDistributionUrl,
  parseHostBundleArch,
  verifyHostBundle,
  type HostBundleArch,
} from "./lib/linux-host-bundle.ts";
import { parsePatchAddedLines, patchedPackageName } from "./lib/patched-dependencies.ts";
import {
  RELEASE_LOCKFILE_PATH,
  RELEASE_PATCHES_PATH,
  RELEASE_WORKSPACE_MANIFEST_PATHS,
} from "./lib/release-workspace-manifests.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function run(command: string, args: ReadonlyArray<string>, options: { cwd?: string } = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal}).`);
  }
}

function capture(command: string, args: ReadonlyArray<string>, cwd = repoRoot): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 256 << 20 });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

async function fetchNodeDistribution(arch: HostBundleArch, cacheDir: string, local?: string) {
  const fileName = nodeDistributionFileName(arch);
  const path = local ? resolve(local) : join(cacheDir, fileName);
  if (!local && !existsSync(path)) {
    console.log(`[host-bundle] Downloading ${nodeDistributionUrl(arch)}`);
    const response = await fetch(nodeDistributionUrl(arch));
    if (!response.ok) throw new Error(`Node download failed: HTTP ${response.status}.`);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(`${path}.partial`, Buffer.from(await response.arrayBuffer()));
    renameSync(`${path}.partial`, path);
  }
  const digest = await hashFile(path);
  if (digest !== HOST_BUNDLE_NODE.sha256[arch]) {
    rmSync(path, { force: true });
    throw new Error(`${fileName} does not match the pinned SHA-256 (got ${digest}).`);
  }
  return path;
}

// Frozen install of @synara/cli's production dependencies for linux/<arch>,
// from a copy of the workspace manifests, lockfile and patches. The source
// lockfile must stay byte-identical and every tracked patch must be applied.
function installServerDependencies(installDir: string, arch: HostBundleArch) {
  for (const relativePath of [...RELEASE_WORKSPACE_MANIFEST_PATHS, RELEASE_LOCKFILE_PATH]) {
    mkdirSync(dirname(join(installDir, relativePath)), { recursive: true });
    cpSync(join(repoRoot, relativePath), join(installDir, relativePath));
  }
  cpSync(join(repoRoot, RELEASE_PATCHES_PATH), join(installDir, RELEASE_PATCHES_PATH), {
    recursive: true,
  });
  const lockfile = sha256(readFileSync(join(repoRoot, RELEASE_LOCKFILE_PATH)));
  run(
    "bun",
    [
      "install",
      "--production",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--linker",
      "hoisted",
      "--os=linux",
      `--cpu=${arch}`,
      "--filter",
      "@synara/cli",
    ],
    { cwd: installDir },
  );
  if (sha256(readFileSync(join(installDir, RELEASE_LOCKFILE_PATH))) !== lockfile) {
    throw new Error("Frozen host-bundle install changed the lockfile copy.");
  }
  const rootPackageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    patchedDependencies?: Record<string, string>;
  };
  for (const [dependency, patchPath] of Object.entries(rootPackageJson.patchedDependencies ?? {})) {
    const packageDir = join(installDir, "node_modules", patchedPackageName(dependency));
    if (!existsSync(packageDir)) continue; // not a server runtime dependency
    for (const expectation of parsePatchAddedLines(
      readFileSync(join(repoRoot, patchPath), "utf8"),
    )) {
      const contents = readFileSync(join(packageDir, expectation.file), "utf8");
      for (const line of expectation.addedLines) {
        if (!contents.includes(line)) {
          throw new Error(`${patchedPackageName(dependency)} is missing ${patchPath}.`);
        }
      }
    }
  }
  return lockfile;
}

// Drops package-manager links, musl-only packages and foreign native prebuilds. Workspace links
// (symlinks out of node_modules) are removed; any other symlink fails later.
function pruneNodeModules(dir: string, arch: HostBundleArch) {
  const visit = (path: string) => {
    for (const entry of readdirSync(path)) {
      const child = join(path, entry);
      const stat = lstatSync(child);
      if (
        entry === ".bin" ||
        entry === ".cache" ||
        stat.isSymbolicLink() ||
        isMuslOnlyEntry(entry)
      ) {
        rmSync(child, { recursive: true, force: true });
      } else if (stat.isDirectory()) {
        if (entry === "prebuilds") {
          for (const target of readdirSync(child)) {
            if (isForeignPrebuildDirectory(target, arch)) {
              rmSync(join(child, target), { recursive: true, force: true });
            }
          }
        }
        visit(child);
      }
    }
  };
  visit(dir);
}

// node-pty has no Linux prebuilds; compile it here and keep only the binding
// (the build directory also holds host paths in config.gypi and object files).
function buildNodePty(serverDir: string, arch: HostBundleArch, proof: boolean) {
  const ptyDir = join(serverDir, "node_modules", "node-pty");
  rmSync(join(ptyDir, "build"), { recursive: true, force: true });
  // third_party holds the Windows ConPTY (OpenConsole.exe, conpty.dll).
  rmSync(join(ptyDir, "third_party"), { recursive: true, force: true });
  if (process.platform !== "linux" || process.arch !== arch) {
    if (proof) {
      console.log("[host-bundle] Proof bundle: node-pty binding is not built off linux/" + arch);
      return "unbuilt" as const;
    }
    throw new Error(
      `node-pty must be compiled on linux/${arch} (this host is ${process.platform}/${process.arch}). Run on a Linux ${arch} machine, or pass --proof for a non-publishable local check.`,
    );
  }
  run("npm", ["rebuild", "node-pty", "--foreground-scripts", "--prefix", ptyDir]);
  const release = join(ptyDir, "build", "Release");
  const bindings = readdirSync(release).filter((name) => name.endsWith(".node"));
  const keep = mkdtempSync(join(tmpdir(), "synara-host-pty-"));
  for (const name of bindings) renameSync(join(release, name), join(keep, name));
  rmSync(join(ptyDir, "build"), { recursive: true, force: true });
  mkdirSync(release, { recursive: true });
  for (const name of bindings) renameSync(join(keep, name), join(release, name));
  rmSync(keep, { recursive: true, force: true });
  if (!existsSync(join(serverDir, "..", NODE_PTY_BINDING))) {
    throw new Error("node-pty rebuild did not produce build/Release/pty.node.");
  }
  return "built" as const;
}

function stageCompanion(companionDir: string, arch: HostBundleArch) {
  const tracked = capture("git", ["ls-files", "-z", "extensions/mobile-remote"])
    .split("\0")
    .filter(Boolean)
    .map((path) => path.slice("extensions/mobile-remote/".length))
    .filter(isHostBundleCompanionFile);
  for (const relative of tracked) {
    const destination = join(companionDir, relative);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(repoRoot, "extensions/mobile-remote", relative), destination);
  }
  // ws and web-push are plain JavaScript; npm ci pins them to the lockfile.
  run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: companionDir,
  });
  pruneNodeModules(join(companionDir, "node_modules"), arch);
}

function createArchive(outDir: string, name: string, archivePath: string, sourceDateEpoch: number) {
  const common = ["-czf", archivePath, "-C", outDir, name];
  if (process.platform === "darwin") {
    run("tar", [
      "--no-mac-metadata",
      "--no-xattrs",
      "--no-acls",
      "--uid",
      "0",
      "--gid",
      "0",
      "--uname",
      "root",
      "--gname",
      "root",
      ...common,
    ]);
  } else {
    run("tar", [
      "--sort=name",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      `--mtime=@${sourceDateEpoch}`,
      "--no-xattrs",
      "--no-acls",
      ...common,
    ]);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      arch: { type: "string" },
      "server-tarball": { type: "string" },
      out: { type: "string", default: "release-host" },
      "node-tarball": { type: "string" },
      "cache-dir": { type: "string", default: join(tmpdir(), "synara-host-bundle-cache") },
      proof: { type: "boolean", default: false },
    },
  });
  if (!values.arch || !values["server-tarball"]) {
    throw new Error(
      "usage: build-linux-host-bundle.ts --arch x64|arm64 --server-tarball <synara-server-*.tar.gz> [--out dir] [--node-tarball file] [--proof]",
    );
  }
  const arch = parseHostBundleArch(values.arch);
  const outDir = resolve(values.out);
  const sourceCommit = capture("git", ["rev-parse", "HEAD"]).trim();
  const sourceDateEpoch = Number(capture("git", ["log", "-1", "--format=%ct"]).trim());
  const nodeTarball = await fetchNodeDistribution(
    arch,
    values["cache-dir"],
    values["node-tarball"],
  );

  const work = mkdtempSync(join(tmpdir(), "synara-host-bundle-"));
  try {
    // @synara/cli from the packed release tarball (dist + package.json).
    const serverDir = join(work, "bundle", "server");
    mkdirSync(serverDir, { recursive: true });
    run("tar", ["-xzf", resolve(values["server-tarball"]), "-C", serverDir]);
    const serverPackage = JSON.parse(readFileSync(join(serverDir, "package.json"), "utf8")) as {
      name: string;
      version: string;
    };
    if (serverPackage.name !== "@synara/cli") throw new Error("Server tarball is not @synara/cli.");
    const version = serverPackage.version;
    const name = hostBundleName(version, arch, { proof: values.proof });
    const bundleDir = join(work, name);
    renameSync(join(work, "bundle"), bundleDir);
    const server = join(bundleDir, "server");

    const installDir = join(work, "install");
    const lockfileSha256 = installServerDependencies(installDir, arch);
    renameSync(join(installDir, "node_modules"), join(server, "node_modules"));
    pruneNodeModules(join(server, "node_modules"), arch);
    const pty = buildNodePty(server, arch, values.proof);

    stageCompanion(join(bundleDir, "companion"), arch);

    // Node: only the runtime and its license (npm/npx/corepack are symlinks
    // and are not needed on the host).
    const nodeTop = `node-v${HOST_BUNDLE_NODE.version}-linux-${arch}`;
    run("tar", ["-xJf", nodeTarball, "-C", work, `${nodeTop}/bin/node`, `${nodeTop}/LICENSE`]);
    mkdirSync(join(bundleDir, "node", "bin"), { recursive: true });
    renameSync(join(work, nodeTop, "bin", "node"), join(bundleDir, "node", "bin", "node"));
    renameSync(join(work, nodeTop, "LICENSE"), join(bundleDir, "node", "LICENSE"));

    mkdirSync(join(bundleDir, "bin"), { recursive: true });
    for (const [launcher, entry] of Object.entries(HOST_BUNDLE_LAUNCHERS)) {
      writeFileSync(join(bundleDir, launcher), hostBundleLauncher(entry), { mode: 0o755 });
      chmodSync(join(bundleDir, launcher), 0o755);
    }
    cpSync(
      join(repoRoot, "scripts/lib/linux-host-bundle-verify.ts"),
      join(bundleDir, "bin", "verify-bundle.ts"),
    );
    cpSync(join(repoRoot, "LICENSE"), join(bundleDir, "LICENSE"));

    const manifest = createHostBundleManifest({
      version,
      arch,
      sourceCommit,
      lockfileSha256,
      pty,
      files: collectHostBundleFiles(bundleDir, arch),
    });
    writeFileSync(
      join(bundleDir, HOST_BUNDLE_MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    const problems = verifyHostBundle(bundleDir, manifest);
    if (problems.length > 0) throw new Error(`Bundle verification failed: ${problems.join(", ")}`);

    mkdirSync(outDir, { recursive: true });
    const archiveName = hostBundleArchiveName(name);
    const archivePath = join(outDir, archiveName);
    rmSync(archivePath, { force: true });
    createArchive(work, name, archivePath, sourceDateEpoch);
    assertHostBundleArchiveEntries(
      capture("tar", ["-tzf", archivePath]).split("\n").filter(Boolean),
      name,
      manifest,
    );
    const digest = await hashFile(archivePath);
    writeFileSync(`${archivePath}.sha256`, formatSha256Line(digest, archiveName));
    console.log(
      JSON.stringify(
        {
          archive: archivePath,
          sha256: digest,
          version,
          arch,
          pty,
          files: Object.keys(manifest.files).length,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(`[host-bundle] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
