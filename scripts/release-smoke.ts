// FILE: release-smoke.ts
// Purpose: Smoke-tests release version alignment and ARM64 macOS updater manifests.
// Layer: Release verification script
// Depends on: update-release-package-versions.ts and prepare-release-update-feed.ts.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  SYNARA_DESKTOP_UPDATE_CHANNEL,
  SYNARA_PRODUCTION_BUNDLE_ID,
} from "@synara/shared/desktopIdentity";

import {
  readReleaseUpdatePolicyConfig,
  resolveReleaseUpdatePolicy,
  RETIRED_BETA_RELEASE_ERROR,
} from "./lib/release-update-policy.ts";
import {
  RELEASE_LOCKFILE_PATH,
  RELEASE_PATCHES_PATH,
  RELEASE_WORKSPACE_MANIFEST_PATHS,
} from "./lib/release-workspace-manifests.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function copyWorkspaceManifestFixture(targetRoot: string): void {
  for (const relativePath of RELEASE_WORKSPACE_MANIFEST_PATHS) {
    const sourcePath = resolve(repoRoot, relativePath);
    const destinationPath = resolve(targetRoot, relativePath);
    mkdirSync(dirname(destinationPath), { recursive: true });
    cpSync(sourcePath, destinationPath);
  }
  cpSync(resolve(repoRoot, RELEASE_LOCKFILE_PATH), resolve(targetRoot, RELEASE_LOCKFILE_PATH));
  cpSync(resolve(repoRoot, RELEASE_PATCHES_PATH), resolve(targetRoot, RELEASE_PATCHES_PATH), {
    recursive: true,
  });
}

function writeMacManifestFixture(targetRoot: string): string {
  const assetDirectory = resolve(targetRoot, "release-assets");
  mkdirSync(assetDirectory, { recursive: true });

  const arm64Path = resolve(assetDirectory, "latest-mac.yml");

  writeFileSync(
    arm64Path,
    `version: 9.9.9-smoke.0
files:
  - url: Synara-9.9.9-smoke.0-arm64.zip
    sha512: arm64zip
    size: 125621344
path: Synara-9.9.9-smoke.0-arm64.zip
sha512: arm64zip
releaseDate: '2026-03-08T10:32:14.587Z'
`,
  );

  return arm64Path;
}

function assertContains(haystack: string, needle: string, message: string): void {
  if (!haystack.includes(needle)) {
    throw new Error(message);
  }
}

function assertNotContains(haystack: string, needle: string, message: string): void {
  if (haystack.includes(needle)) {
    throw new Error(message);
  }
}

function verifyCanonicalIdentity(): void {
  const serverPackage = JSON.parse(
    readFileSync(resolve(repoRoot, "apps/server/package.json"), "utf8"),
  ) as { name?: string; bin?: Record<string, string> };
  if (serverPackage.name !== "@synara/cli") {
    throw new Error(`Expected CLI package @synara/cli, got ${serverPackage.name ?? "<missing>"}.`);
  }
  const expectedBinaries = {
    synara: "dist/index.mjs",
    "synara-compact-database": "dist/compactDatabase.mjs",
    "synara-restore-migration-backup": "dist/restoreMigrationBackup.mjs",
  };
  if (JSON.stringify(serverPackage.bin ?? {}) !== JSON.stringify(expectedBinaries)) {
    throw new Error(
      "Expected the CLI to expose only the Synara entry point and database maintenance binaries.",
    );
  }
  if (SYNARA_PRODUCTION_BUNDLE_ID !== "com.emanueledipietro.synara") {
    throw new Error(`Unexpected production bundle ID: ${SYNARA_PRODUCTION_BUNDLE_ID}.`);
  }
  if (SYNARA_DESKTOP_UPDATE_CHANNEL !== "synara") {
    throw new Error(`Unexpected desktop update channel: ${SYNARA_DESKTOP_UPDATE_CHANNEL}.`);
  }

  const releasePolicy = readReleaseUpdatePolicyConfig(repoRoot);
  const resolvedPolicy = resolveReleaseUpdatePolicy("9.9.9", releasePolicy);
  if (
    resolvedPolicy.lane !== "clean" ||
    !resolvedPolicy.makeLatest ||
    resolvedPolicy.mirrorToStableChannel
  ) {
    throw new Error("Expected stable clean Synara releases to publish on GitHub Latest.");
  }
  let retiredBetaError: unknown;
  try {
    resolveReleaseUpdatePolicy("9.9.10-beta.1", releasePolicy);
  } catch (error) {
    retiredBetaError = error;
  }
  if (
    !(retiredBetaError instanceof Error) ||
    retiredBetaError.message !== RETIRED_BETA_RELEASE_ERROR
  ) {
    throw new Error("Expected release preflight to refuse retired Beta release tags.");
  }
}

function verifyReleaseWorkflowSafety(): void {
  const readText = (path: string) =>
    readFileSync(resolve(repoRoot, path), "utf8").replaceAll("\r\n", "\n");
  const workflow = readFileSync(
    resolve(repoRoot, ".github/workflows/release.yml"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  assertContains(
    workflow,
    "\npermissions: {}\n",
    "Expected the release workflow to deny GITHUB_TOKEN permissions by default.",
  );
  assertNotContains(
    workflow,
    "permissions:\n  contents: write\n  id-token: write",
    "Release-wide publication permissions must not be inherited by every job.",
  );
  assertContains(
    workflow,
    "  preflight:\n    name: Preflight\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n    permissions:\n      contents: read",
    "Expected preflight to receive read-only repository access.",
  );
  // Share admission, platform routing, and trigger checks with release CI.
  execFileSync(
    process.execPath,
    [
      "--test",
      resolve(repoRoot, ".github/scripts/release-contracts.test.mjs"),
      resolve(repoRoot, ".github/scripts/fork-workflows.test.mjs"),
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
  assertContains(
    workflow,
    "  build:\n    name: Build ${{ matrix.label }}\n    needs: [preflight, build_mac_icon, bundle]\n    runs-on: ${{ matrix.runner }}\n    timeout-minutes: 60\n    permissions:\n      contents: read",
    "Expected artifact builds to receive read-only repository access.",
  );
  assertContains(
    workflow,
    "- label: macOS arm64\n            runner: macos-15",
    "Expected the arm64 native release runner to retain the macOS 15 SDK.",
  );
  for (const toolchain of [
    "native_developer_dir=/Applications/Xcode_16.4.app/Contents/Developer",
    "DEVELOPER_DIR: /Applications/Xcode_26.3.app/Contents/Developer",
    "runs-on: macos-26",
    "name: mac-icon-catalog",
    'echo "SYNARA_MAC_ICON_CATALOG=$RUNNER_TEMP/mac-icon/Assets.car" >> "$GITHUB_ENV"',
  ]) {
    assertContains(workflow, toolchain, "Expected separate native and icon release toolchains.");
  }
  assertContains(
    workflow,
    "pkg-config libssl-dev libx11-dev libxtst-dev libxrandr-dev libxfixes-dev libxrender-dev libxcb-shape0-dev libxcb-xfixes0-dev libxkbcommon-dev libwayland-dev",
    "Expected the Linux release to install the native driver's build dependencies.",
  );
  assertContains(
    workflow,
    "    permissions:\n      contents: read\n      id-token: write\n    steps:",
    "Expected only CLI publication to combine repository reads with npm OIDC.",
  );
  assertContains(
    workflow,
    "  test:\n    name: Test (${{ matrix.label }})\n    needs: preflight\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n    permissions:\n      contents: read",
    "Expected every test partition to run after source provenance with read-only access.",
  );
  assertNotContains(
    workflow,
    "  build_server_tarball:",
    "The server tarball must reuse the shared bundle instead of rebuilding after native packaging.",
  );
  assertContains(
    workflow.split("  bundle:\n")[1]?.split("  build:\n")[0] ?? "",
    'node apps/server/scripts/cli.ts pack --out release-server --app-version "${{ needs.preflight.outputs.version }}"',
    "Expected the read-only shared bundle job to produce the versioned server tarball.",
  );
  assertContains(
    workflow,
    "  release:\n    name: Publish GitHub Release\n    if: ${{ needs.preflight.outputs.publish_release == 'true' }}\n    needs: [preflight, verify, test, build]\n    runs-on: ubuntu-24.04\n    timeout-minutes: 10\n    permissions:\n      contents: write",
    "Expected GitHub publication to receive write access only after every validation and build lane.",
  );
  assertContains(
    workflow,
    "repositories: ${{ github.event.repository.name }}\n          permission-contents: write",
    "Expected release finalization to mint a repository-scoped contents token.",
  );
  assertContains(
    workflow,
    "publish_release:\n        description:",
    "Expected a manual publication opt-in input.",
  );
  assertContains(
    workflow,
    "default: false\n        type: boolean",
    "Expected manual release runs to default to build-only mode.",
  );
  assertContains(
    workflow,
    "publish_release: ${{ steps.release_mode.outputs.publish_release }}",
    "Expected preflight to expose the resolved publication mode.",
  );
  assertContains(
    workflow,
    "if: ${{ needs.preflight.outputs.publish_release == 'true' }}",
    "Expected GitHub publication to require explicit publication mode.",
  );
  assertContains(
    workflow,
    "needs.preflight.outputs.publish_release == 'true' && vars.SYNARA_PUBLISH_CLI == '1'",
    "Expected CLI publication to require explicit publication mode.",
  );
  assertContains(
    workflow,
    "needs.preflight.outputs.publish_release == 'true' && vars.SYNARA_FINALIZE_RELEASE == '1'",
    "Expected release finalization to require explicit publication mode.",
  );
  assertContains(
    workflow,
    "SYNARA_PUBLISH_RELEASE: ${{ needs.preflight.outputs.publish_release }}",
    "Expected artifact signing admission to know whether artifacts will be published.",
  );
  assertContains(
    workflow,
    "Publishing macOS artifacts requires every signing and notarization secret.",
    "Expected macOS publication to fail closed when signing is unavailable.",
  );
  assertContains(
    workflow,
    "Import persistent TrapRAM-compatible macOS signing certificate",
    "Expected the macOS release lane to import the persistent TrapRAM-compatible certificate.",
  );
  assertContains(
    workflow,
    "MAC_CERT_P12: ${{ secrets.MAC_CERT_P12 }}",
    "Expected macOS publication to use the persistent certificate secret.",
  );
  assertContains(
    workflow,
    "--mac-signing-mode adhoc",
    "Expected the fork release lane to select persistent ad-hoc macOS signing.",
  );
  assertContains(
    workflow,
    "Publishing Windows artifacts requires every Azure Trusted Signing secret.",
    "Expected Windows publication to fail closed when signing is unavailable.",
  );
  assertNotContains(
    workflow,
    "Windows signing is optional",
    "Windows publication must not retain the unsigned-installer fallback.",
  );
  assertContains(
    workflow,
    "node scripts/verify-release-source-provenance.ts",
    "Expected preflight to bind release source provenance before artifact jobs.",
  );
  assertContains(
    workflow,
    "source_commit: ${{ steps.source_provenance.outputs.source_commit }}",
    "Expected the verified source commit to be a preflight output.",
  );
  assertContains(
    workflow,
    "lockfile_sha256: ${{ steps.source_provenance.outputs.lockfile_sha256 }}",
    "Expected the verified lockfile digest to be a preflight output.",
  );
  assertContains(
    workflow,
    '--source-commit "$SOURCE_COMMIT"',
    "Expected desktop packaging to revalidate the verified source commit.",
  );
  assertContains(
    workflow,
    '--lockfile-sha256 "$LOCKFILE_SHA256"',
    "Expected desktop packaging to revalidate the verified lockfile digest.",
  );
  assertNotContains(
    workflow,
    "Align package versions to release version",
    "Release jobs must not mutate package versions after source provenance is established.",
  );
  assertContains(
    workflow,
    "node scripts/write-release-artifact-provenance.ts",
    "Expected every platform lane to prove collected artifacts before upload.",
  );
  assertNotContains(
    workflow,
    "latest-mac-x64.yml",
    "The release workflow must not require a macOS x64 updater manifest.",
  );
  assertNotContains(
    workflow,
    "macos-15-intel",
    "The release workflow must not schedule an Intel macOS runner.",
  );
  assertContains(
    workflow,
    "APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}",
    "Expected macOS signing admission to pin the post-build Team ID.",
  );
  assertContains(
    workflow,
    "AZURE_TRUSTED_SIGNING_SUBJECT_DN: ${{ secrets.AZURE_TRUSTED_SIGNING_SUBJECT_DN }}",
    "Expected Windows signing admission to require the exact certificate subject DN.",
  );
  assertContains(
    workflow,
    '--expected-windows-subject-dn "$EXPECTED_WINDOWS_SUBJECT_DN"',
    "Expected Windows artifact provenance to verify the exact certificate subject DN.",
  );
  assertContains(
    workflow,
    "AZURE_TRUSTED_SIGNING_PUBLISHER_NAME: ${{ secrets.AZURE_TRUSTED_SIGNING_PUBLISHER_NAME }}",
    "Expected the Windows build to receive the publisher identity that is pinned in the bundle.",
  );
  assertContains(
    workflow,
    "node scripts/verify-packaged-desktop-startup.ts",
    "Expected every native payload to pass isolated packaged startup before upload.",
  );
  // Synara Beta is retired: no job may cut or tag a new beta release.
  for (const retired of ["cut_next_beta", "SYNARA_AUTO_BETA"])
    assertNotContains(workflow, retired, `Synara Beta is retired; remove ${retired}.`);

  const cliScript = readText("apps/server/scripts/cli.ts");
  for (const [fragment, message] of [
    ["makeTempDirectoryScoped", "CLI publication to build an exclusively owned package tree"],
    ["cwd: stagedPackageDir", "npm publication to run only from the isolated CLI stage"],
    ["Staged CLI bin target is missing its Node shebang", "staged CLI commands to stay executable"],
  ] as const)
    assertContains(cliScript, fragment, `Expected ${message}.`);
  assertNotContains(
    cliScript,
    ".publish-bak",
    "CLI publication must not mutate and restore source-tree assets.",
  );
  assertContains(
    readText("apps/desktop/tsdown.config.mts"),
    "__SYNARA_WINDOWS_UPDATER_PUBLISHER__",
    "Expected the Windows updater publisher identity to be compiled into the main bundle.",
  );
  assertNotContains(
    readText("apps/desktop/src/electronUpdaterSecurity.ts"),
    "return feedPublisherNames",
    "Runtime signature verification must not trust publisher names from mutable updater config.",
  );
}

function verifyDesktopStageLockAuthority(): void {
  const buildScript = readFileSync(resolve(repoRoot, "scripts/build-desktop-artifact.ts"), "utf8");
  const gitAttributes = readFileSync(resolve(repoRoot, ".gitattributes"), "utf8");
  assertContains(
    gitAttributes,
    "bun.lock text eol=lf",
    "Expected bun.lock to retain byte-identical LF endings on every release runner.",
  );
  assertContains(
    buildScript,
    "bun install --frozen-lockfile --ignore-scripts --linker hoisted",
    "Expected Linux desktop staging to keep the existing frozen workspace install.",
  );
  assertContains(
    buildScript,
    'if (platform === "win")',
    "Expected Windows staging to use its explicit Bun lockfile-workaround path.",
  );
  assertContains(
    buildScript,
    "bun install --omit=dev --ignore-scripts --linker hoisted",
    "Expected Windows staging to omit dev dependencies without Bun's implicitly frozen production mode.",
  );
  assertContains(
    buildScript,
    'else if (platform === "mac")',
    "Expected production filtering to remain scoped to the validated macOS path.",
  );
  assertContains(
    buildScript,
    "bun install --production --frozen-lockfile --ignore-scripts --linker hoisted --cpu=${cpu} --filter @synara/cli --filter @synara/desktop",
    "Expected macOS staging to install the runtime workspaces from the unchanged Bun 1.4.2 lockfile.",
  );
  assertContains(
    buildScript,
    "Frozen staging install changed the repository lockfile copy.",
    "Expected macOS staging to reject any lockfile drift even after a successful install.",
  );
  assertContains(
    buildScript,
    "collectStageRuntimePackages(stageAppDir, runtimeDependencyNames)",
    "Expected production staging to verify the entire runtime closure before checking its patches.",
  );
  assertContains(
    buildScript,
    'npm rebuild node-pty --foreground-scripts --prefix ${path.join(stageAppDir, "node_modules", "node-pty")}',
    "Expected Linux desktop staging to build only node-pty after the script-free frozen install.",
  );
  assertNotContains(
    buildScript,
    "npm rebuild --foreground-scripts",
    "Desktop staging must never enable every dependency lifecycle script.",
  );
  assertNotContains(
    buildScript,
    "bun pm trust --all",
    "Desktop staging must never trust every dependency lifecycle script.",
  );
  assertContains(
    buildScript,
    'createRequire(new URL("./package.json", import.meta.url))',
    "Expected desktop packaging to resolve dependencies from the owning scripts workspace.",
  );
  assertContains(
    buildScript,
    'requireFromScriptsWorkspace.resolve("electron-builder/cli.js")',
    "Expected desktop packaging to resolve electron-builder across Bun hoisting layouts.",
  );
  assertContains(
    buildScript,
    "`${process.execPath} ${electronBuilderCliPath}",
    "Expected desktop packaging to invoke electron-builder through Node without platform-specific bin shims.",
  );
  assertNotContains(
    buildScript,
    "electron-builder.cmd",
    "Desktop packaging must not depend on a Windows bin shim that Bun may hoist elsewhere.",
  );
  assertContains(
    buildScript,
    "synaraCommitHash: commitHash",
    "Expected the staged package to carry its exact source commit.",
  );
  assertContains(
    buildScript,
    "synaraLockfileSha256: resolvedLockfileSha256",
    "Expected the staged package to carry its repository lockfile digest.",
  );
  assertContains(
    buildScript,
    "synaraWindowsPublisherSubject: resolvedBuildConfig.windowsPublisherSubject",
    "Expected signed Windows packages to carry the independently configured certificate subject DN.",
  );

  // Release CI runs the prepare phase while the portable build, the icon
  // catalog and the signing step are still ahead, so it must read none of them.
  const prepareStart = buildScript.indexOf("const prepareDesktopStage = ");
  const prepareEnd = buildScript.indexOf("const buildDesktopArtifact = ");
  if (prepareStart < 0 || prepareEnd <= prepareStart)
    throw new Error("Expected a separate desktop prepare phase before packaging.");
  const preparePhase = buildScript.slice(prepareStart, prepareEnd);
  for (const stage of [
    '"cua-provision"',
    '"appsnap-helper"',
    '"window-material-addon"',
    '"cloudflared-provision"',
    '"production-dependencies"',
  ])
    assertContains(preparePhase, stage, `Expected the prepare phase to stage ${stage}.`);
  for (const input of [
    "dist-electron",
    "serverDist",
    "desktopDist",
    "apps/server/dist",
    "SYNARA_PORTABLE_BUILD_MANIFEST",
    "verifyPortableBuild",
    "assertPlatformBuildResources",
    "SYNARA_MAC_ICON_CATALOG",
    "createBuildConfig",
    "signed",
    "CSC_",
    "APPLE_",
    "AZURE_",
    "electron-packaging",
  ])
    assertNotContains(
      preparePhase,
      input,
      `The desktop prepare phase must not read ${input}; it runs before that input exists.`,
    );

  const lockfile = readFileSync(resolve(repoRoot, RELEASE_LOCKFILE_PATH), "utf8");
  const packagesSectionOffset = lockfile.indexOf('\n  "packages": {');
  if (packagesSectionOffset < 0) {
    throw new Error("Expected bun.lock to contain a packages section.");
  }
  const workspaceImporters = lockfile.slice(0, packagesSectionOffset);
  for (const manifestPath of RELEASE_WORKSPACE_MANIFEST_PATHS) {
    const workspacePath = manifestPath === "package.json" ? "" : dirname(manifestPath);
    if (!workspaceImporters.includes(`${JSON.stringify(workspacePath)}: {`)) {
      throw new Error(`Expected ${manifestPath} to have a matching importer in bun.lock.`);
    }
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), "synara-release-smoke-"));

try {
  verifyCanonicalIdentity();
  verifyReleaseWorkflowSafety();
  verifyDesktopStageLockAuthority();
  copyWorkspaceManifestFixture(tempRoot);

  execFileSync(
    process.execPath,
    [
      resolve(repoRoot, "scripts/update-release-package-versions.ts"),
      "9.9.9-smoke.0",
      "--root",
      tempRoot,
    ],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );

  execFileSync("bun", ["install", "--lockfile-only", "--ignore-scripts"], {
    cwd: tempRoot,
    stdio: "inherit",
  });

  const lockfile = readFileSync(resolve(tempRoot, "bun.lock"), "utf8");
  assertContains(
    lockfile,
    `"version": "9.9.9-smoke.0"`,
    "Expected bun.lock to contain the smoke version.",
  );

  const arm64Path = writeMacManifestFixture(tempRoot);
  const assetDirectory = dirname(arm64Path);
  const windowsManifestPath = resolve(assetDirectory, "latest.yml");
  writeFileSync(windowsManifestPath, "version: 9.9.9-smoke.0\nfiles: []\n");
  execFileSync(
    process.execPath,
    [resolve(repoRoot, "scripts/prepare-release-update-feed.ts"), assetDirectory, "--no-linux"],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );

  const arm64Manifest = readFileSync(arm64Path, "utf8");
  assertContains(
    arm64Manifest,
    "Synara-9.9.9-smoke.0-arm64.zip",
    "ARM64 updater manifest is missing its ZIP asset.",
  );
  assertNotContains(
    arm64Manifest,
    ".dmg",
    "macOS updater manifests must describe only the finalized ZIP artifacts.",
  );
  assertNotContains(
    arm64Manifest,
    "x64.zip",
    "The macOS updater manifest must not require an Intel ZIP asset.",
  );
  assertContains(
    readFileSync(resolve(assetDirectory, "synara-mac.yml"), "utf8"),
    "Synara-9.9.9-smoke.0-arm64.zip",
    "The dedicated macOS update channel must point to the ARM64 feed.",
  );

  console.log("Release smoke checks passed.");
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
