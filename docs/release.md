# Release Checklist

This document covers publishing desktop releases from one tag and targeted
build-only diagnosis. An ordinary release uses one publication run after its
version, release notes and lockfile are final.

## What the workflow does

- Triggers:
  - Manual dispatch defaults to build-only validation and uploads workflow artifacts without publishing anything.
  - Pushing a tag alone does not start this workflow.
  - Publication requires dispatching against the exact release tag with `publish_release=true`.
- Verifies source provenance first, then runs static verification, five test partitions,
  and shared compilation in parallel. Every verification and test partition gates publication.
- Builds two native targets from the shared desktop/server/web bundle:
  - macOS `arm64` DMG
  - Windows `x64` NSIS installer
- Packs the server tarball in the shared bundle job, including in build-only runs.
  The optional npm publication job consumes the same compiled server instead of rebuilding it.
- Publishes one versioned GitHub Release with all produced files.
  - Versions with a suffix after `X.Y.Z` (for example `1.2.3-alpha.1`) are published as GitHub prereleases.
  - Stable clean-lane releases are GitHub Latest; the 0.4.x compatibility release remains historical.
- Publishes default `latest*.yml` metadata plus byte-identical `synara*.yml` aliases on every stable release so existing packaged binaries keep working.
- Keeps the historical 0.4.x compatibility release unchanged; current stable payloads stay on their own GitHub Latest release.
- Publishes prerelease installers only on their versioned GitHub prerelease; prereleases never replace the stable `synara` update manifests.
- Optionally publishes the CLI package (`apps/server`, npm package `@synara/cli`) with npm trusted publishing.
- Published macOS artifacts must be signed. Windows publication currently uses
  an explicit version-scoped unsigned exception; otherwise Azure signing is
  required. Build-only runs may produce unsigned artifacts when signing secrets
  are unavailable.

## Re-enabling Actions on this fork

The default branch of `TrapstarKS/synara` is `codex/mobile-remote`. Before accepting
GitHub's fork activation notice, review the workflows and push the changes that
remove unwanted automatic triggers to that default branch. A candidate branch
alone does not change scheduled workflows, which run from the default branch.
[GitHub's fork activation flow](https://docs.github.com/en/code-security/how-tos/find-and-fix-code-vulnerabilities/configure-code-scanning/configure-code-scanning#configuring-default-setup-for-a-repository)
is under **Actions**, using **I understand my workflows, go ahead and enable them**;
it enables all existing workflows on the fork.

Each run uses the workflow definition from its event's commit or ref; changes on
the default branch do not rewrite definitions on old branches or tags. Include
the reviewed workflow changes in the release candidate and new release tag, and
validate those refs. See [workflow triggers](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflows#workflow-triggers)
and [scheduled events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).
Release remains an explicit manual dispatch with every verification, test, and
native build required before publication.

## Desktop flavors

Synara ships one public desktop app, **Synara** (Stable), from `main`. The other
flavors are separate identities with their own data homes and update paths:
**Synara Remote** (packaged early access, see [Synara Remote](remote.md)),
**Canary** (local source build, see the [Canary guide](canary.md)), **Cua** and
development builds. Synara Beta has been retired; already-installed Beta apps
keep their own `~/.synara-beta` data and receive no further updates, and Synara
never reads, imports or migrates that data.

```bash
bun run dist:desktop:artifact -- --platform mac --target dmg --arch arm64 --flavor remote
```

`--flavor` accepts `production` (default), `canary`, `cua`, or `remote`, and the
`SYNARA_DESKTOP_FLAVOR` env var is equivalent. The packaged `package.json` embeds the
resolved flavor (`synaraDesktopFlavor`), so a packaged build cannot silently lose its
identity at runtime; on packaged builds the embedded value wins over the env var.

### Pre-release features

`packages/shared/src/betaFeatures.ts` holds `BETA_ONLY_FEATURES`, the single
list of features that ship in pre-release builds but not in Stable (the
historical name is kept). `isBetaFeatureEnabled` turns a listed feature off only
for the `production` desktop flavor; Remote, Cua, Canary, development, and
non-desktop hosts keep it. In this fork the list keeps `accountProfileSync` and
`accountInbox` (account-saved Inbox history) off in Stable. Simplified Chinese ships in
Stable. Mates keep their Beta label in Stable and run only where the server's
`mates.enabled` setting is on (on by default, `false` turns it off, no Alto). On the fork’s packaged Stable desktop without a configured Stable account service,
Canvas, local Artifacts and Inbox chat recaps work without billing. Recaps use the configured
generation provider and may consume quota. Settings → Chats controls generation. The Mac
Notch island defaults to on in builds without billing. Publishing to a hosted account still
requires permission from that service. SSH Hosts are also
labeled Beta in Stable, with the same local-only setup and SSH authentication.
Remote does not ship the SSH runtime.

To put a feature behind the list:

- Add its key to `BETA_ONLY_FEATURES`.
- Gate it on the server, which is authoritative: resolve the host flavor with
  `desktopFlavorFromBundleId(process.env[SYNARA_DESKTOP_BUNDLE_ID_ENV])` and
  refuse the capability there, not just in the UI.
- Hide it on the web with a constant built from
  `desktopFlavorFromProtocol(window.location.protocol, import.meta.env.DEV)` —
  hide entry points rather than disabling them, and coerce any persisted or
  replayed value to off so stale state cannot re-arm the feature.
- Keep any migrations or persisted fields additive and inert on Stable.

Promote a feature to Stable by deleting its entry; every gate resolves itself.

## Database upgrade safety

Released main builds such as v1.1.0 recorded migrations 1–135 and 141 while
reserving slots 136–140. This exact history upgrades automatically after a
recovery backup is saved. Unknown divergent histories require explicit consent.
Backup validation and interrupted-migration recovery apply to both paths.

## Updater release gate

Before publication, exercise the updater in an isolated packaged build from the exact candidate. Verify initialization and an update check, then download, install, and relaunch through a controlled feed on the platform being qualified. Record the source commit, version, platform, feed and result. A normal packaged startup smoke or a mocked module test is not evidence that the updater can initialize or install. If an earlier installed version cannot start its updater, document the one-time manual in-place recovery; do not describe that upgrade as automatic.

> **Synara Beta retired (upstream 1.8).** The Beta app identity, its installer and
> Stable→Beta import were removed. `vX.Y.Z-beta.N` tags are refused by
> `resolveReleaseUpdatePolicy`. The fork's GitLab feed `beta` channel no longer has a
> buildable flavor; publish only the `synara` channel.

## Release latency

The [v0.8.61 publication run](https://github.com/TrapstarKS/synara/actions/runs/35436163991)
on September 19, 2026 took 21m16s before these changes. Its shared bundle job took
2m05s, macOS Intel took 16m01s, the subsequent server tarball job took 1m48s,
and publication took 55s. Verification ran concurrently and took 11m02s, including
9m38s in tests. These overlapping job durations must not be added together.

The release now packs the server from existing output, removes the serial server
rebuild after native packaging, and distributes tests across core, web and three
server shards. The core filter owns all other workspaces, including future ones;
`.github/scripts/release-contracts.test.mjs` checks the actual Turbo task graph for
omissions and duplicate ownership. Test results remain uncached.

Verification reuses the existing workspace setup caches. Shared compilation has
an OS/architecture/toolchain-input-scoped Turbo and React compiler cache; Turbo
still validates task inputs. Cache availability follows GitHub's branch/tag
scope: a new tag cannot reuse a different tag's cache, but can reuse the default
branch's cache. Build-only validation on the default branch can populate it.
See the [cache access restrictions](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache).

Windows uses `RUNNER_TEMP` for both the Bun cache and temporary staging, matching
the hosted checkout volume. Already-compressed installers and tarballs use
`compression-level: 0` when uploaded as workflow artifacts. These changes remove
repeated work; the before-run timings are not a measured after-run speedup or a
two-minute end-to-end guarantee.

On macOS, staging uses Bun 1.4.2's frozen production install for the CLI and
desktop workspaces. It verifies the source and staging lockfile hashes, follows
all required runtime dependencies and peers inside the stage, and checks every
reachable copy of patched dependencies. Windows keeps its existing temporary
lockfile workaround; Linux keeps its original frozen install. A local macOS
probe installed 363 packages instead of the 1,622 logged by the old Intel stage,
then verified 20 runtime roots, 341 reachable packages, isolated imports, and
rejection of a deliberately damaged dependency patch. Package counts are not
elapsed-time measurements.

`SYNARA_APPSNAP_CACHE_DIR` enables the release helper cache. Its key includes
architecture, Swift/SDK identity, build script and Swift sources. The original
helper still checks its source fingerprint and signature before reusing a cached
binary; publication signs a separate staging copy. A local Apple Silicon probe
measured 98.08s for a cold build and 0.69s for a cache hit, with byte-identical
outputs. Corrupt-cache recovery rebuilt and verified the helper. These are local
observations, not hosted-runner timing guarantees. The retired Codex Luna Max Fast
archive is no longer downloaded or packaged. Production icon copies remain available.

Both native release jobs run regressions for local-image paths, Codex homes,
folder classification, symbolic links and native file-manager targets. They then
install official Codex `0.159.2` in the runner's temporary directory for an
opt-in startup/MCP smoke. This checks the normal home, process-local config,
authenticated MCP discovery, and process teardown without an account login or
model turn. The test CLI is not included in the desktop artifact.

Both native jobs also run the remote companion's recovery tests. Packaged startup
must prove that the extracted desktop's bundled companion answers its loopback
status endpoint, in addition to starting the backend and window. The smoke uses
a private temporary mobile home, an unused port and an explicit test origin; it
does not change Tailscale or use a user's pairing state. This verifies native
packaging and local service availability, not connectivity to a particular user's
computer over their tailnet.

### VPS mobile companion artifacts

Desktop staging also bundles the VPS-capable mobile companion, its CLI and its
tunnel runner. `scripts/lib/vps-tunnel-binary.ts` pins Chisel **1.12.0** and verifies
each platform archive's SHA256 before extraction. The executable and retained
license are packaged outside asar under `Resources/mobile-tunnel`; macOS signing
includes the executable. Universal macOS staging joins the verified arm64/x64
binaries. The runtime refuses a different Chisel version.

Do not package connector configurations, pairing links, host credentials or hub
state. Those remain operator/device-owned data. Stable, Beta and Remote have
separate companion homes and ports; updating a desktop must preserve that
isolation. Run `node --test extensions/mobile-remote/lib/*.test.mjs` with the
affected staging tests. A successful package build does not establish public
VPS connectivity, browser pairing, phone push delivery or Windows runtime
qualification. Follow the [VPS operator guide](../extensions/mobile-remote/VPS.md)
for enrollment and real-device acceptance, and the normal release checks below
before publishing.

### Linux host bundle

A headless Synara host (a VPS that runs the server and companion 24/7) installs from
one archive per CPU instead of a system Node or npm:
`synara-host-<version>-linux-<x64|arm64>.tar.gz`. It contains the official Node
**24.13.1** glibc build (pinned by SHA-256 in `scripts/lib/linux-host-bundle.ts`;
keep it equal to `.mise.toml`), `@synara/cli` from the packed server tarball with a
frozen `bun.lock` install for that CPU (tracked patches checked), the companion's
tracked runtime files with `npm ci --omit=dev`, the launchers
`bin/synara-host-server`, `bin/synara-host-companion` and
`bin/synara-host-companion-cli`, and `synara-host-manifest.json`, which records each file's
SHA-256 and executable bit. The packager drops `.bin` links, musl-only packages and
prebuilds for other platforms, and refuses symlinks, Mach-O/PE files and ELF files
for another CPU. Musl hosts (Alpine) are not supported.

```sh
node apps/server/scripts/cli.ts pack --out release-server --app-version X.Y.Z
node scripts/build-linux-host-bundle.ts --arch x64 \
  --server-tarball release-server/synara-server-X.Y.Z.tar.gz --out release-host
```

node-pty ships no Linux prebuilds, so a publishable bundle must be built on Linux with
the target CPU and the node-gyp toolchain (`python3`, `make`, `g++`). On another host,
`--proof` writes a `-proof` archive without the pty binding (`"pty": "unbuilt"`), which
is only for local checks. Each archive gets a `<archive>.sha256` in `sha256sum -c`
format. After extraction, `node/bin/node bin/verify-bundle.ts` checks the tree against
the manifest.

Publishing is a release action that needs the owner's authorization:
`scripts/publish-gitlab-host-bundle.sh release-host` uploads to the GitLab generic
package `synara-host/<version>/` (archives first, then digests). Before it reads the
glab token, it refuses proof bundles, an unbuilt pty, mixed versions and archives that
do not match their digest. The host bundle is not part of the desktop updater feed.
The release workflow does not build it yet.

### Verification record: September 19, 2026

The [previous build-only run](https://github.com/TrapstarKS/synara/actions/runs/35435489024)
on application commit `790f4897` took 13m38s. The
[first candidate](https://github.com/TrapstarKS/synara/actions/runs/35464852806)
passed in 11m48s, including the newly added server-tarball validation. Every test
partition, native build, provenance check and packaged-startup smoke passed.
The [final-code confirmation](https://github.com/TrapstarKS/synara/actions/runs/35465779116)
on `be33f6981` passed in **9m00s**, with the first candidate's caches available.
This is 4m38s (34.0%) less elapsed time than the earlier build-only run.
This is the like-for-like workflow comparison; the earlier 21m16s publication
also included a serial server rebuild and public release upload.

| Job / workflow                 | Earlier build-only | First candidate | Final-code confirmation |
| ------------------------------ | -----------------: | --------------: | ----------------------: |
| Entire workflow                |             13m38s |          11m48s |                   9m00s |
| Shared bundle                  |              2m03s |           1m52s |                     38s |
| Slowest verification/test lane |              9m25s |           4m47s |                   3m23s |
| macOS Intel                    |             11m19s |           9m30s |                   8m05s |
| macOS ARM64                    |              8m20s |           4m24s |                   5m04s |
| Windows x64                    |              9m34s |           6m08s |                   6m31s |

The new shared-bundle job includes packing the server tarball; the old one did
not. Verification/test rows compare the slowest blocking lane after partitioning,
not summed runner time. ARM64 and Windows varied between the two candidates,
despite reusable caches. The confirmation also includes the final ZIP identity
check, so this is not an isolated cache benchmark or a guaranteed percentage for
future tags. No production publication time has been measured for the candidate.

The first candidate's Windows installs took 16.42s in the checkout and 13.38s
in staging, versus 100.21s and 103.66s in the previous publication run. macOS
staging took 1.16s on ARM64 and 3.32s on Intel. The already-generated ZIP was
reused on both architectures. These are observed samples; runner variability
and cache scope still affect subsequent releases.

The final-code run confirmed both macOS architectures reused their validated ZIPs
and cached AppSnap helpers. Windows dependency installs took 16.95s and 13.81s
(30.76s combined), consistent with the first candidate's reduced installation
cost. The native Intel packaging job remained the longest lane.

Local validation used the pinned Bun 1.4.2. Typechecking all seven workspaces,
lint, workflow contract tests, actionlint, release smoke, the desktop build and
packing/inspecting the existing server output passed. The final ZIP regression
suite passed 15 tests using the real builder, ZIP utilities and macOS signing
tools, including rejecting a validly signed ZIP from another build.

The complete local test run was also attempted; it was not fully green. Its
remaining failures were in the unchanged `ProviderRuntimeIngestion.test.ts` and
`chatgptConnector/tools/execSessions.test.ts`; a focused repeat passed the former
and retained two command-completion failures in the latter. The corresponding
Linux release partitions passed. Global formatting reported 16 unchanged files
from the baseline, and the Windows boundary scanner reported existing ChatGPT
connector violations. The release files themselves passed formatting and diff
checks. These unrelated failures were not hidden by weakening checks or editing
the application. No production release or notarization-service run was performed
for this optimization.

## Desktop auto-update notes

- Runtime updater: `electron-updater` in `apps/desktop/src/main.ts`.
- Update UX:
  - Background checks run on startup delay + interval.
  - New updates are prepared/downloaded in the background after detection; install/restart stays manual.
  - The desktop UI shows a rocket update button while preparing and switches to an install action once the update is ready.
- Provider (fork): GitLab Generic Package Registry (`provider: generic`) at `https://gitlab.com/api/v4/projects/87841179/packages/generic/synara-desktop/latest/`, overridable with `SYNARA_DESKTOP_UPDATE_URL`. The project's package registry must allow anonymous pulls (`package_registry_access_level: public`). Publish a local build with `scripts/publish-gitlab-update-feed.sh <assets-dir> [synara|beta]`, which uploads payloads, then installer signatures, then manifests.
- Update signing key (unsigned Windows builds, D-108): a build without an Authenticode publisher DN accepts an installer only with a valid `<installer>.sig` from the same feed: an ed25519 signature over the installer's sha512, bound to the flavor (`production` for the `synara` channel, `beta` for `beta`). There is no fallback; a missing key, missing `.sig`, or mismatch blocks the update.
  - Create the key once, outside the repository, and keep it with the owner: `openssl genpkey -algorithm ed25519 -out ~/.synara-keys/update-signing.pem`. Never commit, log, or paste it.
  - Embed the public key at build time: `SYNARA_UPDATE_SIGNING_PUBLIC_KEY="$(openssl pkey -in ~/.synara-keys/update-signing.pem -pubout -outform DER | tail -c 32 | base64)"`.
  - Publish with `SYNARA_UPDATE_SIGNING_PRIVATE_KEY_FILE=~/.synara-keys/update-signing.pem` (or the PEM in `SYNARA_UPDATE_SIGNING_PRIVATE_KEY`). The publish script signs every `.exe` with `scripts/sign-update-artifact.ts` before uploading anything and refuses to publish when signing fails. With `SYNARA_UPDATE_SIGNING_PUBLIC_KEY` also set, the signer rejects a private key that does not match it.
  - The same embedded key decides whether another computer may update a packaged Windows build: without a valid key, the build reports that it cannot be updated remotely and the [fleet update](core-concepts.md#updating-several-computers) skips it. If the NSIS installer handoff fails, that app refuses further installs until it is relaunched, because a detached installer may still be running.
  - The Windows installers themselves stay unsigned under the version-scoped `SYNARA_ALLOW_UNSIGNED_WINDOWS_RELEASE` exception described in [Azure Trusted Signing setup](#3-azure-trusted-signing-setup-windows); the `.sig` does not replace that variable.
- Windows install handoff: `quitAndInstall(true, true)` runs the NSIS installer silently and relaunches the new version (`--updated /S --force-run`), so remote and fleet updates complete with nobody at the computer; macOS keeps the Squirrel defaults. Every refusal to start an install (closing, update check or download running, interface update preparing, updater not ready) is logged as `[desktop-updater] Install not started` and published as an install error on the downloaded update instead of leaving the fleet at "updating 0 of 1". Installing on quit stays the opt-in `download-and-install-on-quit` background-update mode; the plain Quit never installs by default.
- The fork's manual-download fallback opens `https://gitlab.com/NotTrap/synara/-/releases/permalink/latest`, where the installer links are listed.
- Provider (GitHub, opt-in): GitHub Releases (`provider: github`) when `SYNARA_DESKTOP_UPDATE_REPOSITORY` is set.
- Repository visibility: public. The authenticated private-repository provider does not honor custom channel filenames.
- Runtime channel: `synara`. Stable clean-lane releases publish both `latest` and `synara` metadata; the 0.4.x compatibility release remains available for historical migration.
- GitHub repository slug source: `SYNARA_DESKTOP_UPDATE_REPOSITORY` (format `owner/repo`).
- Required Synara release assets for updater:
  - platform installers (`.exe`, `.dmg`, plus macOS `.zip` for Squirrel.Mac update payloads)
  - `synara-mac.yml` and `synara.yml` metadata
  - the current macOS/Windows matrix includes `synara-mac.yml`, `synara.yml`, `latest-mac.yml`, and `latest.yml`; Linux publication is not enabled in this workflow
  - if Linux publication is enabled, each Linux architecture owns one feed: electron-updater
    appends the architecture to Linux manifest names (`synara-linux.yml` for x64,
    `synara-linux-arm64.yml` for arm64, beside `latest-linux.yml` and `latest-linux-arm64.yml`).
    The pinned 0.4.x compatibility release stays on the x64 trio because it predates arm64.
  - `*.blockmap` files, except the macOS update `.zip.blockmap` removed during zip finalization
- Enforced upgrade path:
  - Stable clean Synara releases are created with `make_latest=true` and carry both manifest names for each published platform in the versioned release.
  - The historical 0.4.x compatibility release remains available for predecessor migration and is never overwritten by a clean-lane release.
  - Clean releases do not mirror payloads onto the historical compatibility release, so the 0.4.x line remains immutable.
  - Clean-release publication fails closed if either the default Latest manifests or the dedicated `synara` aliases are missing.
- Production desktop builds omit web/server/desktop source maps by default to keep update payloads small. Set `SYNARA_WEB_SOURCEMAP=1`, `SYNARA_SERVER_SOURCEMAP=1`, or `SYNARA_DESKTOP_SOURCEMAP=1` only for a diagnostic release that needs them.
- macOS metadata note:
  - Installed macOS apps persist alternate icon choices using `NSWorkspace` custom-icon metadata, and reapply the saved choice on launch after an update. Default removes the override so the bundled icon follows system appearance. This requires a writable app bundle; development Electron bundles are not customized.
  - Custom icons leave signed `Contents` unchanged, but add Finder metadata that `codesign --verify --strict` rejects on a customized installation. Validate pristine distribution artifacts with the strict checks below. A local notarized app copy retained normal signature verification and Gatekeeper acceptance after customization; signed release/update testing must still cover this path.
  - The DMG release path asks electron-builder for the DMG only. The app is
    notarized and stapled before the DMG is built. While Apple notarizes the
    DMG, the finalizer creates the updater ZIP once from that app with `ditto`
    and writes its `latest-mac.yml` hash/size for each architecture; there is no
    preliminary ZIP or ZIP blockmap to generate and discard. Both must succeed
    before any artifact leaves the stage.
  - The workflow merges the per-arch macOS metadata, then keeps the merged manifest as `latest-mac.yml` and copies it to `synara-mac.yml` for stable releases.
  - The desktop build script reuses the builder's `.zip` when its Electron framework symlinks are intact and both the original and extracted app signatures are valid. Matching the resource seal, signed executable, and plist also rejects a validly signed ZIP from another build. It patches the matching `latest-mac*.yml` hash/size and removes `.zip.blockmap` to retain full-archive updates. Legacy ZIPs with missing or flattened framework symlinks are rebuilt with `ditto` and pass the same checks. Unsealed build-only apps retain the previous rebuild-from-source behavior. Archive read/extraction errors and invalid or mismatched signatures otherwise fail the build.
  - macOS updater downloads intentionally use the full zip payload so Squirrel.Mac installs the exact signed archive validated by release build.
- Windows install handoff waits for the app-owned hosted runner and mobile companion to close, because both use the installed executable. Failed handoffs restore their previous connection state. A stale NSIS installer is a separate process: diagnose its exact executable and PID before closing it; never kill every process named Synara or remove user data to recover an update.
- Local smoke test:
  - Run `bun run release:smoke:mac-update -- --skip-build --build-version 0.1.5` on macOS after local desktop/server/web dist files exist.
  - The smoke builds a mock update artifact, validates manifest hash/size, serves a HEAD-only local endpoint, confirms the manifest and zip are addressable without downloading the zip body, then cleans up its temp output.
  - Boolean env flags for release scripts accept `true/false`, `1/0`, `yes/no`, and `on/off`; CLI flags are still preferred for repeatable local commands.

## 0) npm OIDC trusted publishing setup (CLI)

When `SYNARA_PUBLISH_CLI=1`, the workflow restores the shared compiled bundle and
publishes with `npm publish` from an isolated distribution stage. Source package
versions must already match the release tag; publication does not rewrite them.

Checklist:

1. Confirm the npm account controls the `@synara` scope and can publish `@synara/cli`.
2. In npm package settings, configure Trusted Publisher:
   - Provider: GitHub Actions
   - Repository: this repo
   - Workflow file: `.github/workflows/release.yml`
   - Environment (if used): match your npm trusted publishing config
3. Ensure npm account and org policies allow trusted publishing for the package.
4. Create and push release tag `vX.Y.Z`, then dispatch `release.yml` against that
   tag with `version=X.Y.Z` and `publish_release=true`. After successful validation
   and builds, the optional job runs `npm publish --access public --tag latest`
   from its isolated stage.

## Synara notes

- Every stable versioned release must include both the default `latest` updater metadata and the dedicated `synara` aliases alongside its installers.
- The published release title should read `Synara vX.Y.Z`.
- By default, the first-party desktop release path does not require CLI publish or post-release version-bump automation.
- Optional jobs stay disabled unless repository variables enable them:
  - `SYNARA_PUBLISH_CLI=1`
  - `SYNARA_FINALIZE_RELEASE=1`

## 1) Build-only native CI validation

Use this before publication to validate macOS ARM64 and Windows.
Build-only mode uploads installers, updater metadata, provenance, and the server
tarball as workflow artifacts. It does not create a tag, publish a GitHub Release
or npm package, expose a public updater feed, or make a version-bump commit.

Before validation, run `node scripts/update-release-package-versions.ts X.Y.Z`
to set the candidate version in `apps/server/package.json`,
`apps/desktop/package.json`, `apps/web/package.json`, and
`packages/contracts/package.json`. Synchronize `bun.lock`, update `CHANGELOG.md`,
and commit those changes with the candidate. Preflight requires all four package
versions to match the requested version even in build-only mode.

1. Push the release-candidate branch so GitHub Actions can check it out.
2. Start the workflow in build-only mode:
   - `gh workflow run release.yml --ref BRANCH -f version=X.Y.Z -f publish_release=false`
3. Wait for `.github/workflows/release.yml` to finish.
4. Confirm preflight, static verification, all five test partitions, shared bundle/server tarball, and both native builds pass.
5. Download the workflow artifacts and sanity-check the macOS and Windows installers.

To publish, select the exact release tag for the dispatch and pass `publish_release=true`. This is intentionally opt-in.

Ticket stapling and validation retry only the observed Apple transport failure:
exit 68 accompanied by `NSURLErrorDomain Code=-1005` (connection lost). The same
command and payload are attempted at most four times, with waits of 5, 15 and
30 seconds. This applies during app/DMG finalization and provenance validation.
Every attempt retains its diagnostics. Exhausted retries, other validation errors,
signals and process-launch errors still fail the job; notarization is not
resubmitted and no signature, Gatekeeper or startup check is skipped. The bounded
backoff follows [Apple's guidance for CloudKit network failures](https://developer.apple.com/documentation/cloudkit/ckerror/code/networkfailure).

### macOS release toolchains

Mac application bundles declare `LSMinimumSystemVersion` 13.0 through electron-builder's
`mac.minimumSystemVersion`. The bundled Claude and Cua executables require macOS 13;
the application manifest must not advertise Electron's lower deployment target as the
requirement for the complete bundle. This applies to signed, unsigned and local ad-hoc
packages, including DMG and update ZIP payloads.
The generated and retained macOS update feeds use Darwin `22.0.0` for this minimum,
because electron-updater compares `os.release()` rather than the macOS product version.

The [read-only v1.0.1 inspection](https://github.com/Emanuele-web04/synara/actions/runs/38163962883)
found app/Electron metadata at 12.0 and bundled Claude/Cua at 13.0 on both architectures.
The [actual Homebrew audit](https://github.com/Emanuele-web04/synara/actions/runs/38166229495)
rejected a cask requiring 13 because the old app plist still declares 12. This source fix
does not modify signed historical releases. Recheck a newly built and published DMG's
plist and native payload before refreshing the cask; the old audit failure remains
unresolved until a matching release is available. Metadata inspection and macOS 15
startup checks do not establish runtime behavior on macOS 13.

The native macOS release runner uses macOS 15. Native helpers and the pinned
Cua apple-metal bridge build with Xcode 16.4's macOS 15 SDK. A separate macOS 26
job compiles the architecture-independent Icon Composer catalog with Xcode 26.3
from the same release checkout and passes it through a required workflow artifact.
`scripts/mac-icon-catalog.ts` owns the source selection, `actool` arguments and
Xcode pin for every compile, including the manual producer in `cua-release-cache.yml`;
the fork's release compiles the production catalog directly instead of restoring that
producer's cache.
`SYNARA_MAC_ICON_CATALOG` points packaging at that catalog; a missing file fails
the build. This avoids Apple's AssetRuntime framework crash on macOS 15 without
changing the native SDK. Local builds without that variable compile icons with
the selected Xcode on the local host.

An older `actool` can exit successfully without creating `Assets.car`; that is a
packaging failure, not permission to silently omit the Liquid Glass icon.

### Linux native build dependencies

The release job installs the Cua driver's OpenSSL, X11, XCB, xkbcommon and
Wayland development libraries before provisioning. This matches the build
prerequisites in `cua-linux-check.yml`; it does not qualify Linux Computer Use
as a supported 0.9.0 feature.

### Local DMG appearance validation

On an Apple Silicon Mac, build the DMG and macOS update ZIP in `release/` with:

```bash
SYNARA_DESKTOP_UPDATE_REPOSITORY=Emanuele-web04/synara bun run dist:desktop:dmg:arm64
```

`dist:desktop:dmg:x64` builds the Intel app; on Apple Silicon, add the
`x86_64-apple-darwin` Rust target for Cua, and launching it needs Rosetta 2. The updater repository setting is needed for
ZIP manifest finalization outside GitHub Actions. The build passes
`--publish never` to electron-builder and defaults to unsigned; release signing,
notarization, and updater settings remain controlled by the existing release flow.

The Dmgly layout lives in `scripts/lib/desktop-platform-build-config.ts` and uses
`apps/desktop/resources/dmgly/assets/dmg-background.png`. The packaging script
copies this resources directory into its staging app, keeping the background path
valid there. `scripts/lib/desktop-runtime-resources.ts` excludes the `dmgly`
directory from the runtime resource copy on every platform, so installer artwork
and the reference icon stay out of the installed app and update ZIP. The supplied
642×406 PNG is a 1× background with its text and arrow
already baked in. Do not add duplicate text or arrows. It has no baked label
backgrounds. The exported `app-icon.png` is retained alongside it as a reference;
the app continues to use the existing production ICNS generation pipeline.

Mount the resulting DMG in Finder and check the 642×406 window, 128px icons,
and icon centers at (172, 135) for `Synara.app` and (514, 241) for `Applications`.
Verify both real filename labels remain readable and unclipped. Finder renders
the app icon and Applications link, so their appearance can differ from Dmgly's
preview; Retina displays also scale the supplied 1× background. Local Finder
preferences can override the DMG's saved hidden path/status bars, reducing the
visible background and requiring scrolling to reveal the Applications label.

## 2) Apple signing + notarization setup (macOS)

The fork can use the persistent `MAC_CERT_P12` / `MAC_CERT_PASSWORD` identity
validated by the workflow. That signing mode does not perform Apple notarization.
Without that pair, the Developer ID path requires the following secrets:

- `CSC_LINK`
- `CSC_KEY_PASSWORD`
- `APPLE_API_KEY`
- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER`
- `APPLE_TEAM_ID`

Checklist:

1. Apple Developer account access:
   - Team has rights to create Developer ID certificates.
2. Create `Developer ID Application` certificate.
3. Export certificate + private key as `.p12` from Keychain.
4. Base64-encode the `.p12` and store as `CSC_LINK`.
5. Store the `.p12` export password as `CSC_KEY_PASSWORD`.
6. In App Store Connect, create an API key (Team key).
7. Add API key values:
   - `APPLE_API_KEY`: contents of the downloaded `.p8`
   - `APPLE_API_KEY_ID`: Key ID
   - `APPLE_API_ISSUER`: Issuer ID
   - `APPLE_TEAM_ID`: Developer Team ID embedded in the signed application
8. Re-run a tag release and confirm macOS artifacts are signed/notarized.

Notes:

- `APPLE_API_KEY` is stored as raw key text in secrets.
- The workflow writes it to a temporary `AuthKey_<id>.p8` file at runtime.

## 3) Azure Trusted Signing setup (Windows)

The current Windows release policy publishes x64 installers unsigned under an
explicit version-scoped exception. Before pushing the release tag, set the
repository Actions variable `SYNARA_ALLOW_UNSIGNED_WINDOWS_RELEASE` to the exact
version without the `v` prefix (for example, `0.8.4`). The workflow checks equality
with the resolved release version before packaging; do not use a permanent broad
opt-out. Packaging, source provenance, startup smoke, and artifact upload must
still pass. Missing Azure credentials are expected for this unsigned path.

Before startup smoke and artifact upload, the Windows job scans each final
installer with Microsoft Defender. The guard enables protection and removes
the hosted image's exclusions inside that disposable runner, updates security
intelligence, verifies the actual file is not excluded, and requires an explicit
clean scan plus unchanged installer bytes. The configured signature source gets
at most three attempts; exhausted errors or definitions older than 24 hours
require a successful update from Microsoft's direct MMPC source, also bounded
to three attempts. Failed default updates reach MMPC before any intermediate
state/readiness RPC, because the same platform transition can make reads fail.
Between failed MMPC attempts, bounded service/engine readiness recovery may
restart a stopped WinDefend before retrying; this does not delay the first direct
fallback. The readiness gate also runs after a successful update. Each call allows
at most 120 seconds and all calls share 240 seconds of readiness time; time spent
outside readiness checks does not consume that budget. The existing ten-minute
qualification timeout remains a final fail-closed bound on slower vendor calls.
Every failed attempt is preserved. No scan may proceed on a reported fresh state
without a successful update call. Full error records and independent final
evidence captures preserve the original failure; incomplete evidence also blocks
publication.
An older local timestamp then requires the installed version to match the latest
version fetched from Microsoft's security intelligence page; unavailable or
ambiguous vendor data fails closed. Missing signatures or Defender's own
out-of-date status also block the scan. Detection, remediation, stale
intelligence, a missing file, or a scan error blocks publication. Scan evidence
is retained as `windows-defender-x64`, including on failure. Final evidence is
captured independently so one failing status read does not mask the original
scan/update error or suppress the remaining captures.

For this disposable GitHub-hosted public-release qualification only, the guard
also enables cloud protection (`MAPSReporting=2`), automatic safe sample submission
(`SubmitSamplesConsent=1`), and block at first sight. Safe samples may be sent to
Microsoft; this does not authorize changing a user's machine or submitting private
artifacts. These preferences must remain enabled before and after scanning, and
`MpCmdRun -ValidateMapsConnection` must succeed before scanning; its output and
exit code are retained. Configured cloud protection alone does not prove MAPS
connectivity. See Microsoft's [block-at-first-sight guidance](https://learn.microsoft.com/en-us/defender-endpoint/configure-block-at-first-sight-microsoft-defender-antivirus)
and [network validation guidance](https://learn.microsoft.com/en-us/defender-endpoint/configure-network-connections-microsoft-defender-antivirus).

Run `pwsh -NoProfile -NonInteractive -File scripts/verify-windows-defender.test.ps1`
for mocked guard contracts, including cloud-policy failure, failed MAPS, bounded
update/fallback, unready service/engine, changed bytes, detections and incomplete
evidence. These contracts do not qualify real Defender or a particular installer.
Changes to the guard also run `Windows Defender Prerequisites` on a disposable
Windows runner: the real guard scans a copied, Microsoft-signed system probe that
is never executed, retaining its hash and live service/signature/MAPS evidence.
The public system binary is not uploaded as evidence. That probe qualifies only
the prerequisites and cannot qualify Synara's installer or its browser reputation.
Each final release artifact still requires its own live scan. This server scan
does not replace Windows 11 browser-download qualification, prove that the cloud
classified a particular installer, or establish that an antivirus download block
has been fixed.

Windows builds omit the optional native cookie reader for external browser
profiles. Packaged startup inspects both the extracted resources and the ASAR
file inventory for the reader before launching the application. Windows users
can sign in directly in the integrated browser and access Saved logins.

Signing, provenance, and startup smoke alone do not establish Microsoft Defender
acceptance. For a reported antivirus block, collect the exact artifact hash,
engine/definition versions, and detected component before changing packaging;
see [Windows Defender investigation and qualification](windows-defender-1376.md).

Without the matching exception, published Windows installers must be signed with
Azure Trusted Signing, and the workflow fails closed when a required signing
value is absent. A requested signed release requires all of the following secrets:

- `AZURE_TENANT_ID`
- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_TRUSTED_SIGNING_ENDPOINT`
- `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`
- `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`
- `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`
- `AZURE_TRUSTED_SIGNING_SUBJECT_DN`

Signing checklist:

1. Create Azure Trusted Signing account and certificate profile.
2. Record ATS values:
   - Endpoint
   - Account name
   - Certificate profile name
   - Publisher name
   - Full certificate subject distinguished name
3. Create/choose an Entra app registration (service principal).
4. Grant service principal permissions required by Trusted Signing.
5. Create a client secret for the service principal.
6. Add Azure secrets listed above in GitHub Actions secrets.
7. Re-run a build-only workflow and confirm the Windows installer is signed.

For a signed release, run a build-only workflow and verify the generated
installer's Authenticode identity matches both the configured publisher name and
full subject distinguished name.

## 4) Ongoing release checklist

Interface-only updates use the compatibility manifests and build stamps described
in [interface updates](interface-updates.md). Rebuild all three outputs from the
same source before packaging; do not replace manifests in an old build to make an
update appear compatible with a running backend.

1. Ensure the repository's default branch (`codex/mobile-remote` for `TrapstarKS/synara`) is green in CI.
2. Prepare and commit the four release package versions, `bun.lock`, and `CHANGELOG.md` as described in [build-only validation](#1-build-only-native-ci-validation).
3. Run the build-only native CI validation for that release-candidate branch and version.
4. Run `node scripts/resolve-release-update-policy.ts X.Y.Z` and confirm it reports the expected lane, `make_latest`, and `mirror_to_stable_channel` values before creating the tag.
5. Create release tag: `vX.Y.Z`.
6. Push the tag, then dispatch `release.yml` against it with `version=X.Y.Z` and `publish_release=true`.
7. Verify workflow steps:
   - preflight passes
   - static verification and every test partition pass
   - all matrix builds pass
   - release job uploads expected files
8. For a stable clean-lane release, confirm the new versioned release is GitHub Latest, contains the default `latest` manifests plus their `synara` aliases for macOS and Windows, and left the historical compatibility release unchanged.
9. Smoke test downloaded artifacts.

## 5) Troubleshooting

- macOS build unsigned when expected signed:
  - Check all Apple secrets are populated and non-empty.
- Published Windows build rejected before packaging:
  - For the unsigned release policy, check that `SYNARA_ALLOW_UNSIGNED_WINDOWS_RELEASE` matches the exact version without `v`.
  - For a signed release, check all eight Azure ATS, identity, and auth secrets are populated and non-empty.
- Build fails with signing error:
  - Re-check certificate/profile names and tenant/client credentials.
