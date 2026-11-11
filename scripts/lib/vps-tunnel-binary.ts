import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

export const VPS_TUNNEL_VERSION = "1.12.0";
const artifacts: Record<string, { name: string; sha256: string }> = {
  "darwin-arm64": {
    name: "darwin_arm64.gz",
    sha256: "707a4b932eea214765146504a0df246cefc415b4297af65a80dd67cf69ba85a9",
  },
  "darwin-x64": {
    name: "darwin_amd64.gz",
    sha256: "4aeae36c867f11c8e8c3f2b913a0e063ea3c6d29e1c14a52ed2e6eef8cfc4395",
  },
  "linux-arm64": {
    name: "linux_arm64.gz",
    sha256: "2ec6152cd2c74fe0146d4d79e4e7aa174521368c56e433d55e023a92ea404ec3",
  },
  "linux-x64": {
    name: "linux_amd64.gz",
    sha256: "f3f180f1d93aa72cce4e6386f98cc06569a0146fbd65eb4423cf83e6434bcfe6",
  },
  "win32-arm64": {
    name: "windows_arm64.zip",
    sha256: "907e1538ab86522fa4b11d7e45192b5f54e74beb88745093f6b2ca5b6e4efbc8",
  },
  "win32-x64": {
    name: "windows_amd64.zip",
    sha256: "600a8ad6f03bc7f6d285fd01ab6a3f8a657204adaafa5666ade9451d18df1ebc",
  },
};
const run = promisify(execFile);

export function vpsTunnelArtifact(platform: string, arch: string) {
  const artifact = artifacts[`${platform}-${arch}`];
  if (!artifact) throw new Error(`Unsupported VPS tunnel platform: ${platform}/${arch}`);
  return {
    ...artifact,
    url: `https://github.com/jpillora/chisel/releases/download/v${VPS_TUNNEL_VERSION}/chisel_${VPS_TUNNEL_VERSION}_${artifact.name}`,
    binaryName: platform === "win32" ? "chisel.exe" : "chisel",
  };
}

export function verifyVpsTunnelArchive(bytes: Uint8Array, expected: string) {
  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("VPS tunnel archive checksum mismatch");
  }
}

export async function provisionVpsTunnel(
  destination: string,
  platform: string,
  arch: string,
): Promise<string> {
  if (platform === "darwin" && arch === "universal") {
    const temporary = await mkdtemp(join(tmpdir(), "synara-vps-universal-"));
    try {
      const arm = await provisionVpsTunnel(join(temporary, "arm64"), platform, "arm64");
      const intel = await provisionVpsTunnel(join(temporary, "x64"), platform, "x64");
      await mkdir(destination, { recursive: true });
      const output = join(destination, "chisel");
      await run("lipo", ["-create", arm, intel, "-output", output]);
      await chmod(output, 0o755);
      return output;
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  const artifact = vpsTunnelArtifact(platform, arch);
  const response = await fetch(artifact.url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`VPS tunnel download failed: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  verifyVpsTunnelArchive(archive, artifact.sha256);
  await mkdir(destination, { recursive: true });
  let binary: Buffer;
  if (artifact.name.endsWith(".gz")) {
    binary = gunzipSync(archive);
  } else {
    const temporary = await mkdtemp(join(tmpdir(), "synara-vps-tunnel-"));
    try {
      const archivePath = join(temporary, "chisel.zip");
      await writeFile(archivePath, archive);
      try {
        await run("tar", ["-xf", archivePath, "-C", temporary]);
      } catch {
        await run("unzip", ["-q", archivePath, "-d", temporary]);
      }
      binary = await readFile(join(temporary, "chisel.exe"));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  const output = join(destination, artifact.binaryName);
  await writeFile(output, binary, { mode: 0o755 });
  await chmod(output, 0o755);
  return output;
}
