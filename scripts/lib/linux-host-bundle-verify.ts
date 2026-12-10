// Standalone verifier for the Linux host bundle (BOTN-D03). It is copied into
// the bundle as bin/verify-bundle.ts and run there by the bundled Node 24
// (type stripping), so it may import only node: builtins and must keep to
// erasable TypeScript syntax.
//
//   node/bin/node bin/verify-bundle.ts [bundle-root]
//
// The archive digest (<archive>.sha256) proves the download; this check proves
// the extracted tree still matches the manifest the packager wrote: every file,
// its SHA-256 and executable bit, no extra or missing files, and no native
// binary for another platform or CPU.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HOST_BUNDLE_ARCHES = ["x64", "arm64"] as const;
export type HostBundleArch = (typeof HOST_BUNDLE_ARCHES)[number];
export const HOST_BUNDLE_MANIFEST_FILE = "synara-host-manifest.json";

export interface HostBundleFile {
  readonly sha256: string;
  readonly executable: boolean;
}

export interface HostBundleManifest {
  readonly schemaVersion: 1;
  readonly name: "synara-host";
  readonly version: string;
  readonly platform: "linux";
  readonly arch: HostBundleArch;
  readonly sourceCommit: string;
  readonly lockfileSha256: string;
  readonly node: { readonly version: string; readonly distributionSha256: string };
  // "unbuilt" marks a proof bundle packaged off Linux: node-pty has no Linux
  // prebuilds, so its binding is missing and the bundle must not be published.
  readonly pty: "built" | "unbuilt";
  readonly files: Readonly<Record<string, HostBundleFile>>;
}

// ELF e_machine values for the supported CPUs.
const ELF_MACHINE: Record<HostBundleArch, number> = { x64: 0x3e, arm64: 0xb7 };
const MACH_O_MAGICS = new Set([
  "cffaedfe",
  "cefaedfe",
  "feedfacf",
  "feedface",
  "cafebabe",
  "bebafeca",
]);

export type NativeBinaryKind = "elf" | "mach-o" | "pe";

export function classifyNativeBinary(
  bytes: Uint8Array,
): { kind: NativeBinaryKind; elfMachine?: number; elf64?: boolean } | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length >= 20 && buffer.subarray(0, 4).toString("hex") === "7f454c46") {
    return { kind: "elf", elfMachine: buffer.readUInt16LE(18), elf64: buffer[4] === 2 };
  }
  if (buffer.length >= 4 && MACH_O_MAGICS.has(buffer.subarray(0, 4).toString("hex"))) {
    return { kind: "mach-o" };
  }
  if (buffer.length >= 64 && buffer.subarray(0, 2).toString("latin1") === "MZ") {
    const peOffset = buffer.readUInt32LE(60);
    if (
      peOffset + 4 <= buffer.length &&
      buffer.subarray(peOffset, peOffset + 4).toString("latin1") === "PE\0\0"
    ) {
      return { kind: "pe" };
    }
  }
  return null;
}

// Throws when a file is a native binary that cannot run on linux/<arch>.
export function assertLinuxNativeBinary(
  relativePath: string,
  bytes: Uint8Array,
  arch: HostBundleArch,
): void {
  const native = classifyNativeBinary(bytes);
  if (!native) return;
  if (native.kind !== "elf") {
    throw new Error(`Host bundle contains a ${native.kind} binary: ${relativePath}`);
  }
  if (native.elfMachine !== ELF_MACHINE[arch] || native.elf64 !== true) {
    throw new Error(
      `Host bundle contains an ELF binary for another CPU (e_machine ${native.elfMachine}, expected linux-${arch}): ${relativePath}`,
    );
  }
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Walks the bundle tree. Symlinks and special files are refused so an
// extracted bundle cannot point outside its own directory.
export function collectHostBundleFiles(
  root: string,
  arch: HostBundleArch,
): Record<string, HostBundleFile> {
  const files: Record<string, HostBundleFile> = {};
  const visit = (relative: string) => {
    const path = relative === "" ? root : join(root, relative);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`Host bundle contains a symlink: ${relative}`);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).toSorted()) {
        visit(relative === "" ? entry : `${relative}/${entry}`);
      }
      return;
    }
    if (!stat.isFile()) throw new Error(`Host bundle contains a special file: ${relative}`);
    if (relative === HOST_BUNDLE_MANIFEST_FILE) return;
    const bytes = readFileSync(path);
    assertLinuxNativeBinary(relative, bytes, arch);
    files[relative] = { sha256: sha256(bytes), executable: (stat.mode & 0o111) !== 0 };
  };
  visit("");
  return files;
}

export function readHostBundleManifest(root: string): HostBundleManifest {
  const manifest = JSON.parse(
    readFileSync(join(root, HOST_BUNDLE_MANIFEST_FILE), "utf8"),
  ) as HostBundleManifest;
  if (
    manifest?.schemaVersion !== 1 ||
    manifest.name !== "synara-host" ||
    manifest.platform !== "linux" ||
    !HOST_BUNDLE_ARCHES.includes(manifest.arch) ||
    typeof manifest.files !== "object" ||
    manifest.files === null
  ) {
    throw new Error("Unsupported Synara host bundle manifest.");
  }
  return manifest;
}

// Returns the list of differences; an empty list means the tree is intact.
export function verifyHostBundle(root: string, manifest = readHostBundleManifest(root)): string[] {
  const actual = collectHostBundleFiles(root, manifest.arch);
  const problems: string[] = [];
  for (const [path, expected] of Object.entries(manifest.files)) {
    const found = actual[path];
    if (!found) problems.push(`missing: ${path}`);
    else if (found.sha256 !== expected.sha256) problems.push(`changed: ${path}`);
    else if (found.executable !== expected.executable) problems.push(`mode changed: ${path}`);
  }
  for (const path of Object.keys(actual)) {
    if (!Object.hasOwn(manifest.files, path)) problems.push(`unexpected: ${path}`);
  }
  return problems.toSorted();
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  try {
    const manifest = readHostBundleManifest(root);
    const problems = verifyHostBundle(root, manifest);
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem);
      console.error(`Synara host bundle ${manifest.version} failed verification.`);
      process.exit(1);
    }
    console.log(
      `Synara host bundle ${manifest.version} linux-${manifest.arch}: ${Object.keys(manifest.files).length} files verified.`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
