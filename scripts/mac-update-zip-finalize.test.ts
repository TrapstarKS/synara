// Native archive regression: exercise the pinned builder and macOS signing tools.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDesktopPlatformBuildConfig } from "./lib/desktop-platform-build-config.ts";

import { finalizeMacUpdateZip } from "./lib/mac-update-zip-finalize.ts";
import { assertMacUpdateManifestZipMetadata } from "./lib/mac-update-zip.ts";
import { parseMacUpdateManifest } from "./merge-mac-update-manifests.ts";

const roots: string[] = [];
const zipFileName = "Synara-0.0.1-arm64.zip";
const originalManifest = `version: 0.0.1
files:
  - url: ${zipFileName}
    sha512: oldzip
    size: 1
    blockMapSize: 50
  - url: Synara-0.0.1-arm64.dmg
    sha512: unchanged-dmg
    size: 200
path: ${zipFileName}
sha512: oldzip
`;

function command(program: string, args: string[], cwd?: string): void {
  execFileSync(program, args, { cwd, stdio: "pipe", timeout: 20000 });
}

function plist(executable: string, identifier: string, kind: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${executable}</string>
<key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundlePackageType</key><string>${kind}</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>`;
}

function fixture(signed = true) {
  const root = mkdtempSync(join(tmpdir(), "synara-zip-finalize-"));
  roots.push(root);
  const app = join(root, "mac", "Synara.app");
  const contents = join(app, "Contents");
  const framework = join(contents, "Frameworks", "Electron Framework.framework");
  const frameworkVersion = join(framework, "Versions", "A");
  for (const directory of [
    join(contents, "MacOS"),
    join(contents, "Resources"),
    ...["Helpers", "Libraries", "Resources"].map((name) => join(frameworkVersion, name)),
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  cpSync("/usr/bin/true", join(contents, "MacOS", "Synara"));
  cpSync("/usr/bin/true", join(frameworkVersion, "Electron Framework"));
  writeFileSync(join(contents, "Info.plist"), plist("Synara", "test.synara.zip", "APPL"));
  writeFileSync(
    join(frameworkVersion, "Resources", "Info.plist"),
    plist("Electron Framework", "test.synara.framework", "FMWK"),
  );
  writeFileSync(join(contents, "Resources", "payload.txt"), "signed payload");
  symlinkSync("A", join(framework, "Versions", "Current"));
  for (const name of ["Electron Framework", "Helpers", "Libraries", "Resources"]) {
    symlinkSync(`Versions/Current/${name}`, join(framework, name));
  }
  if (signed) {
    command("codesign", ["--force", "--sign", "-", "--timestamp=none", framework]);
    command("codesign", ["--force", "--sign", "-", "--timestamp=none", app]);
    command("codesign", ["--verify", "--deep", "--strict", app]);
  }
  const zipPath = join(root, zipFileName);
  const manifestPath = join(root, "latest-mac.yml");
  writeFileSync(manifestPath, originalManifest);
  writeFileSync(`${zipPath}.blockmap`, "remove for full-archive updates");
  return { root, app, zipPath, manifestPath };
}

async function builderZip(zipPath: string, app: string): Promise<void> {
  const requireFromScripts = createRequire(new URL("./package.json", import.meta.url));
  const requireFromBuilder = createRequire(requireFromScripts.resolve("electron-builder/cli.js"));
  const { archive } = requireFromBuilder("app-builder-lib/out/targets/archive.js") as {
    archive(
      format: string,
      out: string,
      source: string,
      options: Record<string, unknown>,
    ): Promise<string>;
  };
  await archive("zip", zipPath, app, {
    compression: "normal",
    withoutDir: false,
    preserveSymlinks: true,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "darwin")("macOS update archive finalization", () => {
  it("rebuilds unsigned build-only archives directly from the staged app", async () => {
    const { root, zipPath, manifestPath } = fixture(false);
    writeFileSync(zipPath, "previous unsigned output");
    const result = await finalizeMacUpdateZip({ stageDistDir: root, signed: false });
    expect(result.repacked).toBe(true);
    assertMacUpdateManifestZipMetadata(readFileSync(manifestPath, "utf8"), zipFileName, result);
  }, 30_000);

  it("rejects a validly signed archive from a different build", async () => {
    const { root, app, zipPath, manifestPath } = fixture();
    const otherRoot = mkdtempSync(join(tmpdir(), "synara-zip-other-build-"));
    roots.push(otherRoot);
    const otherApp = join(otherRoot, "Synara.app");
    cpSync(app, otherApp, { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(otherApp, "Contents", "Resources", "payload.txt"), "different signed build");
    command("codesign", ["--force", "--sign", "-", "--timestamp=none", otherApp]);
    command("codesign", ["--verify", "--deep", "--strict", otherApp]);
    await builderZip(zipPath, otherApp);
    const originalZip = readFileSync(zipPath);
    await expect(finalizeMacUpdateZip({ stageDistDir: root, signed: true })).rejects.toThrow(
      "does not match the staged app",
    );
    expect(readFileSync(zipPath)).toEqual(originalZip);
    expect(readFileSync(manifestPath, "utf8")).toBe(originalManifest);
  }, 30_000);

  it("reuses byte-identical builder output after real original and extracted signature checks", async () => {
    const { root, app, zipPath, manifestPath } = fixture();
    await builderZip(zipPath, app);
    const originalZip = readFileSync(zipPath);
    const result = await finalizeMacUpdateZip({ stageDistDir: root, signed: true });
    expect(result.repacked).toBe(false);
    expect(readFileSync(zipPath)).toEqual(originalZip);
    expect(result.size).toBe(statSync(zipPath).size);
    expect(result.sha512).toBe(createHash("sha512").update(originalZip).digest("base64"));
    expect(existsSync(`${zipPath}.blockmap`)).toBe(false);
    const manifest = readFileSync(manifestPath, "utf8");
    expect(manifest).toContain("sha512: unchanged-dmg");
    expect(manifest).not.toContain("blockMapSize");
    assertMacUpdateManifestZipMetadata(manifest, zipFileName, result);
  }, 30_000);

  it("repairs a legacy flattened archive with ditto and validates the signed result", async () => {
    const { root, app, zipPath, manifestPath } = fixture();
    command("zip", ["-q", "-r", zipPath, "Synara.app"], dirname(app));
    const result = await finalizeMacUpdateZip({ stageDistDir: root, signed: true });
    expect(result.repacked).toBe(true);
    assertMacUpdateManifestZipMetadata(readFileSync(manifestPath, "utf8"), zipFileName, result);
  }, 30_000);

  it("rejects a corrupt archive without repairing it or publishing new metadata", async () => {
    const { root, zipPath, manifestPath } = fixture();
    writeFileSync(zipPath, "not a zip archive");
    await expect(finalizeMacUpdateZip({ stageDistDir: root, signed: true })).rejects.toThrow(
      /unzip .* failed/,
    );
    expect(readFileSync(zipPath, "utf8")).toBe("not a zip archive");
    expect(readFileSync(manifestPath, "utf8")).toBe(originalManifest);
  }, 30_000);

  it("rejects changed signed resources in the archive even when its symlinks are valid", async () => {
    const { root, app, zipPath, manifestPath } = fixture();
    const alteredRoot = mkdtempSync(join(tmpdir(), "synara-zip-altered-"));
    roots.push(alteredRoot);
    const alteredApp = join(alteredRoot, "Synara.app");
    cpSync(app, alteredApp, { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(alteredApp, "Contents", "Resources", "payload.txt"), "tampered payload");
    await builderZip(zipPath, alteredApp);
    const originalZip = readFileSync(zipPath);
    await expect(finalizeMacUpdateZip({ stageDistDir: root, signed: true })).rejects.toThrow(
      /codesign .*synara-mac-update-zip-.* failed/,
    );
    expect(readFileSync(zipPath)).toEqual(originalZip);
    expect(readFileSync(manifestPath, "utf8")).toBe(originalManifest);
  }, 30_000);
});

function createDmgStage(productName: string, version: string, arch: string, updater: boolean) {
  const root = mkdtempSync(join(tmpdir(), "synara-update-zip-test-"));
  roots.push(root);
  const stage = join(root, "app");
  const dist = join(stage, "dist");
  const appName = `${productName}.app`;
  const app = join(dist, "mac", appName);
  const framework = join(app, "Contents/Frameworks/Electron Framework.framework");
  const current = join(framework, "Versions/A");
  mkdirSync(current, { recursive: true });
  writeFileSync(join(current, "Electron Framework"), "fixture framework bytes\n");
  for (const name of ["Helpers", "Libraries", "Resources"]) mkdirSync(join(current, name));
  symlinkSync("A", join(framework, "Versions/Current"));
  for (const name of ["Electron Framework", "Helpers", "Libraries", "Resources"]) {
    symlinkSync(`Versions/Current/${name}`, join(framework, name));
  }
  writeFileSync(join(app, "Contents/payload.txt"), "final packaged app bytes\n");
  writeFileSync(
    join(stage, "package.json"),
    JSON.stringify({
      productName,
      version,
      build: {
        mac: createDesktopPlatformBuildConfig({ platform: "mac", target: "dmg" }).mac,
        publish: updater ? [{ provider: "github" }] : null,
      },
    }),
  );
  const artifactStem = `${productName.replaceAll(" ", "-")}-${version}-${arch}`;
  // Container generation/signing is owned by electron-builder; this fixture
  // exercises the finalizer's real ditto archive and downstream manifest reader.
  writeFileSync(join(dist, `${artifactStem}.dmg`), "DMG fixture\n");
  return { root, stage, dist, appName, artifactStem };
}

describe.runIf(process.platform === "darwin")("macOS update ZIP finalization", () => {
  it.each([
    ["Synara", "1.0.2", "arm64", true],
    ["Synara Beta", "1.0.2-beta.1", "x64", true],
    ["Synara Canary", "1.0.2", "arm64", false],
  ] as const)(
    "creates the final %s ZIP and feed from a DMG-only stage",
    async (productName, version, arch, updater) => {
      const fixture = createDmgStage(productName, version, arch, updater);
      const result = await finalizeMacUpdateZip({
        stageDistDir: fixture.dist,
        signed: false,
        requireUpdateManifest: updater,
      });
      expect(result.zipFileName).toBe(`${fixture.artifactStem}.zip`);
      const bytes = readFileSync(result.zipPath);
      const sha512 = createHash("sha512").update(bytes).digest("base64");
      expect(result.sha512).toBe(sha512);
      expect(result.size).toBe(bytes.length);
      expect(existsSync(`${result.zipPath}.blockmap`)).toBe(false);

      const extracted = join(fixture.root, "extracted");
      execFileSync("ditto", ["-x", "-k", result.zipPath, extracted]);
      const framework = join(
        extracted,
        fixture.appName,
        "Contents/Frameworks/Electron Framework.framework",
      );
      expect(lstatSync(join(framework, "Electron Framework")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(framework, "Versions/Current"))).toBe("A");
      expect(readFileSync(join(framework, "Electron Framework"), "utf8")).toBe(
        "fixture framework bytes\n",
      );
      expect(readFileSync(join(extracted, fixture.appName, "Contents/payload.txt"), "utf8")).toBe(
        "final packaged app bytes\n",
      );

      const manifestPath = join(fixture.dist, "latest-mac.yml");
      expect(existsSync(manifestPath)).toBe(updater);
      if (updater) {
        const manifest = parseMacUpdateManifest(readFileSync(manifestPath, "utf8"), manifestPath);
        expect(manifest.version).toBe(version);
        expect(manifest.files).toEqual([
          { url: `${fixture.artifactStem}.zip`, sha512, size: bytes.length },
        ]);
        expect(Number.isFinite(Date.parse(manifest.releaseDate))).toBe(true);
        expect(result.updatedManifestPaths).toEqual([manifestPath]);
      } else {
        expect(result.updatedManifestPaths).toEqual([]);
      }
    },
  );

  it.each([false, true])(
    "keeps incompatible Macs from installing a macOS13 update (retained manifest: %s)",
    async (retainedManifest) => {
      const fixture = createDmgStage("Synara", "1.0.2", "arm64", true);
      const manifestPath = join(fixture.dist, "latest-mac.yml");
      if (retainedManifest) {
        execFileSync("ditto", [
          "-c",
          "-k",
          "--sequesterRsrc",
          "--keepParent",
          join(fixture.dist, "mac", fixture.appName),
          join(fixture.dist, `${fixture.artifactStem}.zip`),
        ]);
        writeFileSync(
          manifestPath,
          `version: 1.0.2
files:
  - url: ${fixture.artifactStem}.zip
    sha512: stale
    size: 1
minimumSystemVersion: '21.0.0'
releaseDate: '2026-10-25T00:00:00.000Z'
`,
        );
      }
      await finalizeMacUpdateZip({ stageDistDir: fixture.dist, signed: false });
      const manifest = parseMacUpdateManifest(readFileSync(manifestPath, "utf8"), manifestPath);
      expect(manifest.extras.minimumSystemVersion).toBe("22.0.0");

      // Exercise the installed updater's real compatibility gate: it compares Darwin releases.
      const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
      const { AppUpdater } = require("electron-updater/out/AppUpdater.js") as {
        AppUpdater: {
          prototype: {
            checkIfUpdateSupported(updateInfo: { minimumSystemVersion: string }): boolean;
          };
        };
      };
      const release = vi.spyOn(os, "release");
      const logger = { info: () => undefined, warn: () => undefined };
      const updateInfo = { minimumSystemVersion: String(manifest.extras.minimumSystemVersion) };
      release.mockReturnValue("21.6.0");
      expect(
        AppUpdater.prototype.checkIfUpdateSupported.call({ _logger: logger }, updateInfo),
      ).toBe(false);
      release.mockReturnValue("22.0.0");
      expect(
        AppUpdater.prototype.checkIfUpdateSupported.call({ _logger: logger }, updateInfo),
      ).toBe(true);
    },
  );

  it.each([true, false])(
    "recovers an interrupted ZIP before its manifest only for a DMG-only stage (%s)",
    async (dmgOnly) => {
      const fixture = createDmgStage("Synara Beta", "1.0.2-beta.1", "x64", true);
      const zipPath = join(fixture.dist, `${fixture.artifactStem}.zip`);
      execFileSync("ditto", [
        "-c",
        "-k",
        "--sequesterRsrc",
        "--keepParent",
        join(fixture.dist, "mac", fixture.appName),
        zipPath,
      ]);
      if (!dmgOnly) {
        const packagePath = join(fixture.stage, "package.json");
        const stagedPackage = JSON.parse(readFileSync(packagePath, "utf8"));
        stagedPackage.build.mac.target.push("zip");
        writeFileSync(packagePath, JSON.stringify(stagedPackage));
      }
      const manifestPath = join(fixture.dist, "latest-mac.yml");
      expect(existsSync(manifestPath)).toBe(false);
      const finalization = finalizeMacUpdateZip({ stageDistDir: fixture.dist, signed: false });
      if (!dmgOnly) {
        await expect(finalization).rejects.toThrow("Expected at least one macOS update manifest");
        expect(existsSync(manifestPath)).toBe(false);
        return;
      }
      const result = await finalization;
      const bytes = readFileSync(result.zipPath);
      const manifest = parseMacUpdateManifest(readFileSync(manifestPath, "utf8"), manifestPath);
      expect(manifest.files).toEqual([
        {
          url: `${fixture.artifactStem}.zip`,
          sha512: createHash("sha512").update(bytes).digest("base64"),
          size: bytes.length,
        },
      ]);
    },
  );

  it("creates a signed update ZIP from a signed DMG-only stage", async () => {
    const fixture = createDmgStage("Synara", "1.0.2", "arm64", true);
    const app = join(fixture.dist, "mac", fixture.appName);
    const framework = join(app, "Contents/Frameworks/Electron Framework.framework");
    // codesign rejects unsealed files directly under Contents.
    rmSync(join(app, "Contents/payload.txt"));
    mkdirSync(join(app, "Contents/MacOS"));
    cpSync("/usr/bin/true", join(app, "Contents/MacOS/Synara"));
    cpSync("/usr/bin/true", join(framework, "Versions/A/Electron Framework"));
    writeFileSync(join(app, "Contents/Info.plist"), plist("Synara", "test.synara.zip", "APPL"));
    writeFileSync(
      join(framework, "Versions/A/Resources/Info.plist"),
      plist("Electron Framework", "test.synara.framework", "FMWK"),
    );
    command("codesign", ["--force", "--sign", "-", "--timestamp=none", framework]);
    command("codesign", ["--force", "--sign", "-", "--timestamp=none", app]);
    const result = await finalizeMacUpdateZip({ stageDistDir: fixture.dist, signed: true });
    expect(result.repacked).toBe(true);
    expect(result.zipFileName).toBe(`${fixture.artifactStem}.zip`);
    expect(existsSync(join(fixture.dist, "latest-mac.yml"))).toBe(true);
  }, 30_000);

  it("packs the ZIP without blocking the event loop that awaits DMG notarization", async () => {
    const fixture = createDmgStage("Synara", "1.0.2", "arm64", true);
    const bin = join(fixture.root, "bin");
    const marker = join(fixture.root, "event-loop-ran");
    mkdirSync(bin);
    // The real ditto runs only after this process's timer fires. A blocking
    // subprocess call would starve that timer until the bounded wait fails.
    writeFileSync(
      join(bin, "ditto"),
      `#!/bin/sh
for _ in $(seq 1 100); do
  if [ -f "${marker}" ]; then exec /usr/bin/ditto "$@"; fi
  sleep 0.05
done
echo "event loop was blocked" >&2
exit 1
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    const finalization = finalizeMacUpdateZip({ stageDistDir: fixture.dist, signed: false });
    setTimeout(() => writeFileSync(marker, ""), 50);
    const result = await finalization;
    expect(result.zipFileName).toBe(`${fixture.artifactStem}.zip`);
    expect(existsSync(result.zipPath)).toBe(true);
  });

  it("requires the app signature before creating a signed update ZIP", async () => {
    const fixture = createDmgStage("Synara", "1.0.2", "arm64", true);
    await expect(
      finalizeMacUpdateZip({ stageDistDir: fixture.dist, signed: true }),
    ).rejects.toThrow("codesign");
    expect(existsSync(join(fixture.dist, `${fixture.artifactStem}.zip`))).toBe(false);
  });

  it("rejects a DMG whose version differs from its retained staging identity", async () => {
    const fixture = createDmgStage("Synara", "1.0.2", "arm64", true);
    const packagePath = join(fixture.stage, "package.json");
    const stagedPackage = JSON.parse(readFileSync(packagePath, "utf8"));
    stagedPackage.version = "1.0.3";
    writeFileSync(packagePath, JSON.stringify(stagedPackage));
    await expect(
      finalizeMacUpdateZip({ stageDistDir: fixture.dist, signed: false }),
    ).rejects.toThrow("does not match its staged package identity");
  });
});
