// Linux host bundle (BOTN-D03): Node 24 + @synara/cli + the companion, packed
// for one CPU so a headless host (a VPS) runs without a system Node or npm.
// Pure helpers live here; scripts/build-linux-host-bundle.ts does the I/O.
import {
  HOST_BUNDLE_ARCHES,
  type HostBundleArch,
  type HostBundleFile,
  type HostBundleManifest,
} from "./linux-host-bundle-verify.ts";

export {
  HOST_BUNDLE_ARCHES,
  HOST_BUNDLE_MANIFEST_FILE,
  assertLinuxNativeBinary,
  classifyNativeBinary,
  collectHostBundleFiles,
  readHostBundleManifest,
  verifyHostBundle,
  type HostBundleArch,
  type HostBundleFile,
  type HostBundleManifest,
} from "./linux-host-bundle-verify.ts";

// Official nodejs.org Linux builds, pinned by digest (SHASUMS256.txt for the
// release). Keep the version equal to .mise.toml; bump both together and copy
// the two linux-*.tar.xz lines from https://nodejs.org/dist/v<version>/SHASUMS256.txt.
export const HOST_BUNDLE_NODE = {
  version: "24.13.1",
  sha256: {
    x64: "30215f90ea3cd04dfbc06e762c021393fa173a1d392974298bbc871a8e461089",
    arm64: "c827d3d301e2eed1a51f36d0116b71b9e3d9e3b728f081615270ea40faac34c1",
  },
} as const satisfies { version: string; sha256: Record<HostBundleArch, string> };

export const nodeDistributionFileName = (arch: HostBundleArch) =>
  `node-v${HOST_BUNDLE_NODE.version}-linux-${arch}.tar.xz`;
export const nodeDistributionUrl = (arch: HostBundleArch) =>
  `https://nodejs.org/dist/v${HOST_BUNDLE_NODE.version}/${nodeDistributionFileName(arch)}`;

// The fork publishes host bundles beside the desktop feed, in their own GitLab
// generic package so a host bundle never appears in the desktop updater feed.
export const HOST_BUNDLE_PACKAGE_BASE_URL =
  "https://gitlab.com/api/v4/projects/87841179/packages/generic/synara-host";

export function parseHostBundleArch(value: string): HostBundleArch {
  if ((HOST_BUNDLE_ARCHES as ReadonlyArray<string>).includes(value)) {
    return value as HostBundleArch;
  }
  throw new Error(`Unsupported host bundle arch '${value}'; expected x64 or arm64.`);
}

export function hostBundleName(
  version: string,
  arch: HostBundleArch,
  options: { proof?: boolean } = {},
): string {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid host bundle version '${version}'.`);
  }
  return `synara-host-${version}-linux-${arch}${options.proof ? "-proof" : ""}`;
}

export const hostBundleArchiveName = (name: string) => `${name}.tar.gz`;

export function hostBundlePackageUrl(version: string, fileName: string): string {
  return `${HOST_BUNDLE_PACKAGE_BASE_URL}/${encodeURIComponent(version)}/${encodeURIComponent(fileName)}`;
}

// sha256sum/shasum -c format, so `sha256sum -c <archive>.sha256` works on the host.
export function formatSha256Line(sha256: string, fileName: string): string {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Expected a lowercase SHA-256 digest.");
  if (!/^[A-Za-z0-9._-]+$/.test(fileName)) throw new Error(`Unsafe file name: ${fileName}`);
  return `${sha256}  ${fileName}\n`;
}

export function parseSha256Line(text: string, fileName: string): string {
  const match = /^([a-f0-9]{64})\s+\*?(\S+)\s*$/.exec(text.trim());
  if (!match || match[2] !== fileName) {
    throw new Error(`Digest file does not name ${fileName}.`);
  }
  return match[1]!;
}

// Companion files shipped in the bundle: the tracked runtime sources, without
// tests, test fixtures, or the VPS hub deployment tooling (the host never
// manages the relay hub; that stays with the synara-hub user).
export function isHostBundleCompanionFile(relativePath: string): boolean {
  if (relativePath.startsWith("deploy/")) return false;
  if (relativePath.endsWith(".test.mjs")) return false;
  if (relativePath === ".gitignore" || relativePath === "CHISEL-LICENSE.txt") return false;
  return !["lib/vps-ssh-fixture.mjs", "lib/test-private-directory.mjs"].includes(relativePath);
}

// Prebuilt native folders (node-gyp-build layout: <pkg>/prebuilds/<platform>-<arch>)
// that do not target linux-<arch> are removed rather than shipped.
export function isForeignPrebuildDirectory(name: string, arch: HostBundleArch): boolean {
  return name !== `linux-${arch}` && !name.startsWith(`linux-${arch}-`);
}

// The bundled Node is the official glibc build, so musl-only optional
// packages (e.g. claude-agent-sdk-linux-x64-musl) and *.musl.node bindings can
// never load; they are removed. A musl host (Alpine) is not supported.
export function isMuslOnlyEntry(name: string): boolean {
  return name.endsWith("-musl") || name.endsWith(".musl.node");
}

export const HOST_BUNDLE_LAUNCHERS = {
  "bin/synara-host-server": "server/dist/index.mjs",
  "bin/synara-host-companion": "companion/server.mjs",
  "bin/synara-host-companion-cli": "companion/cli.mjs",
} as const;

export function hostBundleLauncher(entry: string): string {
  return [
    "#!/bin/sh",
    "# Synara host bundle launcher: runs the bundled Node 24, never a system Node.",
    "set -eu",
    'root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)',
    `exec "$root/node/bin/node" "$root/${entry}" "$@"`,
    "",
  ].join("\n");
}

const REQUIRED_FILES = [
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
] as const;
const REQUIRED_EXECUTABLES = ["node/bin/node", ...Object.keys(HOST_BUNDLE_LAUNCHERS)] as const;
export const NODE_PTY_BINDING = "server/node_modules/node-pty/build/Release/pty.node";

// Asserts the inventory the packager produced before it is archived.
export function assertHostBundleInventory(
  files: Readonly<Record<string, HostBundleFile>>,
  pty: HostBundleManifest["pty"],
): void {
  for (const path of REQUIRED_FILES) {
    if (!files[path]) throw new Error(`Host bundle is missing ${path}.`);
  }
  for (const path of REQUIRED_EXECUTABLES) {
    if (!files[path]?.executable) throw new Error(`Host bundle is missing executable ${path}.`);
  }
  const hasPty = Boolean(files[NODE_PTY_BINDING]);
  if (pty === "built" && !hasPty) throw new Error(`Host bundle is missing ${NODE_PTY_BINDING}.`);
  if (pty === "unbuilt" && hasPty) throw new Error("Proof bundle unexpectedly has a pty binding.");
  for (const path of Object.keys(files)) {
    const parts = path.split("/");
    if (parts.includes(".bin")) throw new Error(`Host bundle ships a package .bin link: ${path}`);
    if (path.startsWith("companion/") && !path.startsWith("companion/node_modules/")) {
      if (!isHostBundleCompanionFile(path.slice("companion/".length))) {
        throw new Error(`Host bundle ships a companion test or deploy file: ${path}`);
      }
    }
  }
}

// Archive listing check: every entry stays inside the single top-level bundle
// directory, and the regular files are exactly the manifest plus itself.
export function assertHostBundleArchiveEntries(
  entries: ReadonlyArray<string>,
  name: string,
  manifest: HostBundleManifest,
): void {
  const files = new Set<string>();
  for (const entry of entries) {
    const path = entry.replace(/^\.\//, "").replace(/\/$/, "");
    const parts = path.split("/");
    if (parts[0] !== name || parts.some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`Unsafe host bundle archive entry: ${entry}`);
    }
    if (!entry.endsWith("/") && parts.length > 1) files.add(parts.slice(1).join("/"));
  }
  const expected = new Set([...Object.keys(manifest.files), "synara-host-manifest.json"]);
  for (const path of expected) {
    if (!files.has(path)) throw new Error(`Host bundle archive is missing ${path}.`);
  }
  for (const path of files) {
    // Directory entries listed without a trailing slash are prefixes of files.
    if (!expected.has(path) && ![...expected].some((file) => file.startsWith(`${path}/`))) {
      throw new Error(`Host bundle archive has an unlisted file: ${path}`);
    }
  }
}

export function createHostBundleManifest(input: {
  readonly version: string;
  readonly arch: HostBundleArch;
  readonly sourceCommit: string;
  readonly lockfileSha256: string;
  readonly pty: HostBundleManifest["pty"];
  readonly files: Readonly<Record<string, HostBundleFile>>;
}): HostBundleManifest {
  if (!/^[a-f0-9]{40}$/.test(input.sourceCommit)) {
    throw new Error("Host bundle requires the exact source commit.");
  }
  if (!/^[a-f0-9]{64}$/.test(input.lockfileSha256)) {
    throw new Error("Host bundle requires the lockfile SHA-256.");
  }
  assertHostBundleInventory(input.files, input.pty);
  return {
    schemaVersion: 1,
    name: "synara-host",
    version: input.version,
    platform: "linux",
    arch: input.arch,
    sourceCommit: input.sourceCommit,
    lockfileSha256: input.lockfileSha256,
    node: {
      version: HOST_BUNDLE_NODE.version,
      distributionSha256: HOST_BUNDLE_NODE.sha256[input.arch],
    },
    pty: input.pty,
    files: Object.fromEntries(
      Object.entries(input.files).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
}
