import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  HOST_BUNDLE_LAUNCHERS,
  HOST_BUNDLE_MANIFEST_FILE,
  HOST_BUNDLE_NODE,
  NODE_PTY_BINDING,
  assertHostBundleArchiveEntries,
  classifyNativeBinary,
  collectHostBundleFiles,
  createHostBundleManifest,
  formatSha256Line,
  hostBundleLauncher,
  hostBundleName,
  hostBundlePackageUrl,
  isForeignPrebuildDirectory,
  isHostBundleCompanionFile,
  isMuslOnlyEntry,
  parseHostBundleArch,
  parseSha256Line,
  verifyHostBundle,
  type HostBundleManifest,
} from "./linux-host-bundle.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const commit = "b".repeat(40);
const lockfile = "c".repeat(64);
const roots: string[] = [];

function elf(machine: number): Buffer {
  const bytes = Buffer.alloc(64);
  bytes.write("7f454c46", 0, "hex");
  bytes[4] = 2; // ELFCLASS64
  bytes.writeUInt16LE(machine, 18);
  return bytes;
}

const REQUIRED = [
  "LICENSE",
  "node/LICENSE",
  "server/package.json",
  "server/dist/index.mjs",
  "server/dist/client/index.html",
  "server/node_modules/node-pty/package.json",
  "server/node_modules/ws/package.json",
  "companion/package.json",
  "companion/server.mjs",
  "companion/cli.mjs",
  "companion/service.mjs",
  "companion/node_modules/ws/package.json",
  "companion/node_modules/web-push/package.json",
  "bin/verify-bundle.ts",
];

function write(root: string, path: string, contents: string | Buffer, mode = 0o644) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), contents);
  chmodSync(join(root, path), mode);
}

function fixture(options: { pty?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "host-bundle-test-"));
  roots.push(root);
  for (const path of REQUIRED) write(root, path, path);
  write(root, "node/bin/node", elf(0x3e), 0o755);
  for (const [launcher, entry] of Object.entries(HOST_BUNDLE_LAUNCHERS)) {
    write(root, launcher, hostBundleLauncher(entry), 0o755);
  }
  if (options.pty !== false) write(root, NODE_PTY_BINDING, elf(0x3e));
  return root;
}

function manifestFor(root: string, pty: HostBundleManifest["pty"] = "built") {
  const manifest = createHostBundleManifest({
    version: "1.0.54",
    arch: "x64",
    sourceCommit: commit,
    lockfileSha256: lockfile,
    pty,
    files: collectHostBundleFiles(root, "x64"),
  });
  writeFileSync(join(root, HOST_BUNDLE_MANIFEST_FILE), JSON.stringify(manifest));
  return manifest;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("host bundle naming and digests", () => {
  it("names bundles by version and arch and marks proof builds", () => {
    expect(hostBundleName("1.0.54", "x64")).toBe("synara-host-1.0.54-linux-x64");
    expect(hostBundleName("1.0.55-beta.1", "arm64", { proof: true })).toBe(
      "synara-host-1.0.55-beta.1-linux-arm64-proof",
    );
    expect(() => hostBundleName("../1", "x64")).toThrow(/Invalid host bundle version/);
    expect(() => parseHostBundleArch("universal")).toThrow(/x64 or arm64/);
    expect(hostBundlePackageUrl("1.0.54", "synara-host-1.0.54-linux-x64.tar.gz")).toBe(
      "https://gitlab.com/api/v4/projects/87841179/packages/generic/synara-host/1.0.54/synara-host-1.0.54-linux-x64.tar.gz",
    );
  });

  it("writes sha256sum lines that round-trip and name their file", () => {
    const digest = "a".repeat(64);
    const line = formatSha256Line(digest, "synara-host-1.0.54-linux-x64.tar.gz");
    expect(line).toBe(`${digest}  synara-host-1.0.54-linux-x64.tar.gz\n`);
    expect(parseSha256Line(line, "synara-host-1.0.54-linux-x64.tar.gz")).toBe(digest);
    expect(() => parseSha256Line(line, "other.tar.gz")).toThrow(/does not name/);
    expect(() => formatSha256Line("A".repeat(64), "x.tar.gz")).toThrow();
    expect(() => formatSha256Line(digest, "../x.tar.gz")).toThrow(/Unsafe/);
  });

  it("pins the same Node version as .mise.toml", () => {
    const mise = readFileSync(join(repoRoot, ".mise.toml"), "utf8");
    expect(mise).toContain(`node = "${HOST_BUNDLE_NODE.version}"`);
    expect(HOST_BUNDLE_NODE.sha256.x64).toMatch(/^[a-f0-9]{64}$/);
    expect(HOST_BUNDLE_NODE.sha256.arm64).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("native binary checks", () => {
  it("classifies ELF, Mach-O and PE headers", () => {
    expect(classifyNativeBinary(elf(0xb7))).toEqual({ kind: "elf", elfMachine: 0xb7, elf64: true });
    expect(classifyNativeBinary(Buffer.from("cffaedfe00000000", "hex"))).toEqual({
      kind: "mach-o",
    });
    const pe = Buffer.alloc(128);
    pe.write("MZ", 0, "latin1");
    pe.writeUInt32LE(64, 60);
    pe.write("PE\0\0", 64, "latin1");
    expect(classifyNativeBinary(pe)).toEqual({ kind: "pe" });
    expect(classifyNativeBinary(Buffer.from("MZ is just text in a README"))).toBeNull();
    expect(classifyNativeBinary(Buffer.from("#!/bin/sh\n"))).toBeNull();
  });

  it("refuses binaries for another platform or CPU", () => {
    const root = fixture();
    write(
      root,
      "server/node_modules/x/prebuilds/darwin-arm64/x.node",
      Buffer.from("cffaedfe", "hex"),
    );
    expect(() => collectHostBundleFiles(root, "x64")).toThrow(/mach-o binary/);
    rmSync(join(root, "server/node_modules/x"), { recursive: true });
    write(root, "server/node_modules/y/y.node", elf(0xb7));
    expect(() => collectHostBundleFiles(root, "x64")).toThrow(/another CPU/);
    expect(() => collectHostBundleFiles(root, "arm64")).toThrow(/another CPU/); // node is x64
  });

  it("refuses symlinks", () => {
    const root = fixture();
    symlinkSync("/etc/passwd", join(root, "server/link"));
    expect(() => collectHostBundleFiles(root, "x64")).toThrow(/symlink: server\/link/);
  });

  it("drops foreign prebuilds and musl-only packages", () => {
    expect(isForeignPrebuildDirectory("linux-x64", "x64")).toBe(false);
    expect(isForeignPrebuildDirectory("linux-x64-glibc", "x64")).toBe(false);
    expect(isForeignPrebuildDirectory("linux-arm64", "x64")).toBe(true);
    expect(isForeignPrebuildDirectory("darwin-x64", "x64")).toBe(true);
    expect(isForeignPrebuildDirectory("win32-x64", "x64")).toBe(true);
    expect(isMuslOnlyEntry("claude-agent-sdk-linux-x64-musl")).toBe(true);
    expect(isMuslOnlyEntry("node.napi.musl.node")).toBe(true);
    expect(isMuslOnlyEntry("node.napi.glibc.node")).toBe(false);
    expect(isMuslOnlyEntry("claude-agent-sdk-linux-x64")).toBe(false);
  });
});

describe("host bundle manifest", () => {
  it("records every file with its SHA-256 and executable bit", () => {
    const root = fixture();
    const manifest = manifestFor(root);
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      name: "synara-host",
      platform: "linux",
      arch: "x64",
      pty: "built",
      node: { version: HOST_BUNDLE_NODE.version, distributionSha256: HOST_BUNDLE_NODE.sha256.x64 },
    });
    expect(Object.keys(manifest.files)).toEqual(Object.keys(manifest.files).toSorted());
    expect(Object.keys(manifest.files)).not.toContain(HOST_BUNDLE_MANIFEST_FILE);
    expect(manifest.files["node/bin/node"]?.executable).toBe(true);
    expect(manifest.files["bin/synara-host-server"]?.executable).toBe(true);
    expect(manifest.files["LICENSE"]).toEqual({
      sha256: createHash("sha256").update("LICENSE").digest("hex"),
      executable: false,
    });
  });

  it("refuses an incomplete or polluted inventory", () => {
    const missing = fixture();
    rmSync(join(missing, "companion/cli.mjs"));
    expect(() => manifestFor(missing)).toThrow(/missing companion\/cli.mjs/);

    const notExecutable = fixture();
    chmodSync(join(notExecutable, "bin/synara-host-server"), 0o644);
    expect(() => manifestFor(notExecutable)).toThrow(/executable bin\/synara-host-server/);

    expect(() => manifestFor(fixture({ pty: false }))).toThrow(/pty.node/);
    expect(manifestFor(fixture({ pty: false }), "unbuilt").pty).toBe("unbuilt");
    expect(() => manifestFor(fixture(), "unbuilt")).toThrow(/unexpectedly has a pty binding/);

    const withTest = fixture();
    write(withTest, "companion/lib/hub.test.mjs", "test");
    expect(() => manifestFor(withTest)).toThrow(/test or deploy file/);

    const withBin = fixture();
    write(withBin, "server/node_modules/.bin/tsc", "#!/bin/sh", 0o755);
    expect(() => manifestFor(withBin)).toThrow(/\.bin link/);

    expect(() =>
      createHostBundleManifest({
        version: "1.0.54",
        arch: "x64",
        sourceCommit: "HEAD",
        lockfileSha256: lockfile,
        pty: "built",
        files: {},
      }),
    ).toThrow(/exact source commit/);
  });

  it("verifies an extracted tree against the manifest", () => {
    const root = fixture();
    const manifest = manifestFor(root);
    expect(verifyHostBundle(root)).toEqual([]);

    write(root, "server/dist/index.mjs", "tampered");
    rmSync(join(root, "companion/service.mjs"));
    write(root, "server/dist/extra.mjs", "extra");
    chmodSync(join(root, "bin/synara-host-companion"), 0o644);
    expect(verifyHostBundle(root, manifest)).toEqual([
      "changed: server/dist/index.mjs",
      "missing: companion/service.mjs",
      "mode changed: bin/synara-host-companion",
      "unexpected: server/dist/extra.mjs",
    ]);
  });

  it("runs the bundled verifier standalone with node", () => {
    const root = fixture();
    manifestFor(root);
    const verifier = join(repoRoot, "scripts/lib/linux-host-bundle-verify.ts");
    const ok = spawnSync(process.execPath, [verifier, root], { encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("linux-x64");
    write(root, "server/dist/index.mjs", "tampered");
    const bad = spawnSync(process.execPath, [verifier, root], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("changed: server/dist/index.mjs");
  });
});

describe("archive listing", () => {
  const name = "synara-host-1.0.54-linux-x64";
  const manifest = {
    files: {
      LICENSE: { sha256: "", executable: false },
      "bin/x": { sha256: "", executable: true },
    },
  } as unknown as HostBundleManifest;
  const listing = [
    `${name}/`,
    `${name}/LICENSE`,
    `${name}/bin/`,
    `${name}/bin/x`,
    `${name}/${HOST_BUNDLE_MANIFEST_FILE}`,
  ];

  it("accepts exactly the manifest under one top-level directory", () => {
    expect(() => assertHostBundleArchiveEntries(listing, name, manifest)).not.toThrow();
    // GNU tar may list directories without a trailing slash.
    expect(() =>
      assertHostBundleArchiveEntries(
        listing.map((entry) => entry.replace(/\/$/, "")),
        name,
        manifest,
      ),
    ).not.toThrow();
  });

  it("refuses escapes, other roots, missing and unlisted files", () => {
    expect(() =>
      assertHostBundleArchiveEntries([...listing, `${name}/../evil`], name, manifest),
    ).toThrow(/Unsafe/);
    expect(() => assertHostBundleArchiveEntries([...listing, "other/x"], name, manifest)).toThrow(
      /Unsafe/,
    );
    expect(() =>
      assertHostBundleArchiveEntries(
        listing.filter((entry) => !entry.endsWith("/bin/x")),
        name,
        manifest,
      ),
    ).toThrow(/missing bin\/x/);
    expect(() =>
      assertHostBundleArchiveEntries([...listing, `${name}/bin/y`], name, manifest),
    ).toThrow(/unlisted file: bin\/y/);
  });
});

describe("companion inventory", () => {
  const companionRoot = join(repoRoot, "extensions/mobile-remote");

  it("excludes tests, fixtures and hub deployment tooling", () => {
    expect(isHostBundleCompanionFile("server.mjs")).toBe(true);
    expect(isHostBundleCompanionFile("lib/bridge.mjs")).toBe(true);
    expect(isHostBundleCompanionFile("public/app.js")).toBe(true);
    expect(isHostBundleCompanionFile("lib/bridge.test.mjs")).toBe(false);
    expect(isHostBundleCompanionFile("lib/vps-ssh-fixture.mjs")).toBe(false);
    expect(isHostBundleCompanionFile("lib/test-private-directory.mjs")).toBe(false);
    expect(isHostBundleCompanionFile("deploy/manage-hub.mjs")).toBe(false);
  });

  it("ships every module the companion entry points import", () => {
    const pending = ["cli.mjs", "server.mjs", "service.mjs"];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      expect(isHostBundleCompanionFile(file), file).toBe(true);
      const source = readFileSync(join(companionRoot, file), "utf8");
      for (const match of source.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
        pending.push(join(dirname(file), match[1]!).replaceAll("\\", "/"));
      }
    }
    expect(seen.size).toBeGreaterThan(3);
  });
});

describe("publish script", () => {
  const script = join(repoRoot, "scripts/publish-gitlab-host-bundle.sh");

  function archive(dir: string, name: string, pty: HostBundleManifest["pty"]) {
    const root = join(dir, "src", name);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, HOST_BUNDLE_MANIFEST_FILE),
      JSON.stringify({ version: "1.0.54", pty }, null, 2),
    );
    const tarball = join(dir, `${name}.tar.gz`);
    expect(spawnSync("tar", ["-czf", tarball, "-C", join(dir, "src"), name]).status).toBe(0);
    const digest = spawnSync("shasum", ["-a", "256", tarball], { encoding: "utf8" }).stdout.split(
      " ",
    )[0]!;
    writeFileSync(`${tarball}.sha256`, formatSha256Line(digest, `${name}.tar.gz`));
    return tarball;
  }

  function publish(dir: string) {
    // PATH without glab: validation must fail before any token lookup.
    return spawnSync("bash", [script, dir], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: dir },
    });
  }

  it("refuses proof bundles, unbuilt pty and digest mismatches before uploading", () => {
    const proof = mkdtempSync(join(tmpdir(), "host-bundle-publish-"));
    roots.push(proof);
    archive(proof, "synara-host-1.0.54-linux-x64-proof", "unbuilt");
    expect(publish(proof).stderr).toContain("proof bundles");

    const unbuilt = mkdtempSync(join(tmpdir(), "host-bundle-publish-"));
    roots.push(unbuilt);
    archive(unbuilt, "synara-host-1.0.54-linux-x64", "unbuilt");
    const unbuiltRun = publish(unbuilt);
    expect(unbuiltRun.status).toBe(1);
    expect(unbuiltRun.stderr).toContain("node-pty binding was not built");

    const tampered = mkdtempSync(join(tmpdir(), "host-bundle-publish-"));
    roots.push(tampered);
    const tarball = archive(tampered, "synara-host-1.0.54-linux-arm64", "built");
    writeFileSync(
      `${tarball}.sha256`,
      formatSha256Line("0".repeat(64), "synara-host-1.0.54-linux-arm64.tar.gz"),
    );
    const tamperedRun = publish(tampered);
    expect(tamperedRun.status).toBe(1);
    expect(tamperedRun.stderr).toContain("does not match its .sha256");

    const valid = mkdtempSync(join(tmpdir(), "host-bundle-publish-"));
    roots.push(valid);
    archive(valid, "synara-host-1.0.54-linux-x64", "built");
    const validRun = publish(valid);
    // Passes every check and stops at the missing glab login: nothing uploads.
    expect(validRun.status).not.toBe(0);
    expect(validRun.stderr).not.toContain("Refusing");
  });
});
