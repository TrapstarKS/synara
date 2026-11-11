import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyVpsTunnelArchive, vpsTunnelArtifact } from "./vps-tunnel-binary";

describe("VPS tunnel artifacts", () => {
  it.each(["darwin", "win32", "linux"])(
    "pins both %s architectures to official checksummed assets",
    (platform) => {
      for (const arch of ["arm64", "x64"]) {
        const artifact = vpsTunnelArtifact(platform, arch);
        expect(artifact.url).toMatch(
          /^https:\/\/github\.com\/jpillora\/chisel\/releases\/download\/v1\.12\.0\//,
        );
        expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(artifact.binaryName).toBe(platform === "win32" ? "chisel.exe" : "chisel");
      }
    },
  );
  it("rejects corrupted downloads before extraction", () => {
    const bytes = Buffer.from("verified archive");
    const digest = createHash("sha256").update(bytes).digest("hex");
    expect(() => verifyVpsTunnelArchive(bytes, digest)).not.toThrow();
    expect(() => verifyVpsTunnelArchive(Buffer.from("different archive"), digest)).toThrow(
      "checksum mismatch",
    );
    expect(() => vpsTunnelArtifact("linux", "untrusted")).toThrow("Unsupported");
  });
});
