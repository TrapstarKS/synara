import type {
  ProviderKind,
  ServerProviderStatus,
  ServerProviderVersionAdvisory,
} from "@synara/contracts";
import { resolveCodexHome } from "@synara/shared/codexConfig";
import { isRetiredCodexExecutable } from "@synara/shared/codexExecutable";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { posix, win32 } from "node:path";

import { executableCandidates, hasPathSeparator } from "../executableLookup.ts";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import {
  CLI_VERSION_PATTERN,
  compareParsedCliVersions,
  normalizeCliVersion,
  splitPrerelease,
  type ParsedCliVersion,
} from "./cliVersion.ts";

const LATEST_VERSION_CACHE_TTL_MS = 60 * 60 * 1_000;
const LATEST_VERSION_TIMEOUT_MS = 4_000;
const PROVIDER_UPDATE_ACTION_MESSAGE = "Install the update now or review provider settings.";

type ProviderInstallSource = "npm" | "bun" | "pnpm" | "homebrew" | "native" | "unknown";

export interface ProviderLatestVersionSource {
  readonly kind: "npm" | "homebrew";
  readonly name: string;
  readonly homebrewKind?: "formula" | "cask";
}

export interface ProviderHomebrewPackageDefinition {
  readonly name: string;
  readonly kind: "formula" | "cask";
  readonly isCommandPath?: (commandPath: string) => boolean;
}

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderKind;
  readonly packageName: string | null;
  readonly latestVersionSource: ProviderLatestVersionSource | null;
  readonly update: ProviderMaintenanceCommandAction | null;
}

export interface ProviderMaintenanceCommandAction {
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
  /** Put the selected provider binary's directory first so its package manager matches. */
  readonly pathPrepend?: string;
}

export interface ProviderMaintenanceCapabilityResolutionOptions {
  readonly binaryPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly realCommandPath?: string | null;
  readonly commandDirectory?: string | null;
}

export interface PackageManagedProviderMaintenanceDefinition {
  readonly provider: ProviderKind;
  readonly binaryName: string;
  readonly npmPackageName: string | null;
  readonly homebrew:
    | (ProviderHomebrewPackageDefinition & {
        readonly variants?: ReadonlyArray<ProviderHomebrewPackageDefinition>;
      })
    | null;
  readonly latestVersionSource?: ProviderLatestVersionSource | null;
  readonly nativeUpdate: {
    readonly executable: string;
    readonly args: (installSource: ProviderInstallSource) => ReadonlyArray<string>;
    readonly lockKey: string;
    readonly strategy: "always" | "matching-path";
    /** Explicit source for native installs. Null delegates update truth to the provider CLI. */
    readonly latestVersionSource?: ProviderLatestVersionSource | null;
    readonly excludedInstallSources?: ReadonlyArray<ProviderInstallSource>;
    readonly isCommandPath?: (commandPath: string, env?: NodeJS.ProcessEnv) => boolean;
  } | null;
}

const latestVersionCache = new Map<
  string,
  { readonly expiresAt: number; readonly version: string | null }
>();

/** V2 ships under different packages; never suggest a V1 package for a V2 binary. */
export function withOpenCodeMaintenanceVersion(
  definition: PackageManagedProviderMaintenanceDefinition,
  version: string | null | undefined,
): PackageManagedProviderMaintenanceDefinition {
  if (definition.provider !== "opencode" || !version?.startsWith("2.")) return definition;
  return {
    ...definition,
    npmPackageName: "@opencode/cli",
    latestVersionSource: { kind: "npm", name: "@opencode/cli" },
    homebrew: { name: "anomalyco/tap/opencode-v2", kind: "formula" },
  };
}
const SEMVER_NUMBER_SEGMENT = /^\d+$/;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeSemverVersion(version: string): string {
  return normalizeCliVersion(version.trim().replace(/^v/, ""));
}

function parseSemver(value: string): ParsedCliVersion | null {
  const { main, prerelease } = splitPrerelease(normalizeSemverVersion(value));
  const segments = main.split(".");
  if (segments.length !== 3) {
    return null;
  }

  const [majorSegment, minorSegment, patchSegment] = segments;
  if (
    majorSegment === undefined ||
    minorSegment === undefined ||
    patchSegment === undefined ||
    !SEMVER_NUMBER_SEGMENT.test(majorSegment) ||
    !SEMVER_NUMBER_SEGMENT.test(minorSegment) ||
    !SEMVER_NUMBER_SEGMENT.test(patchSegment)
  ) {
    return null;
  }

  return {
    major: Number.parseInt(majorSegment, 10),
    minor: Number.parseInt(minorSegment, 10),
    patch: Number.parseInt(patchSegment, 10),
    prerelease:
      prerelease
        ?.split(".")
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0) ?? [],
  };
}

export function compareSemverVersions(left: string, right: string): number {
  const parsedLeft = parseSemver(left);
  const parsedRight = parseSemver(right);
  if (!parsedLeft || !parsedRight) {
    return left.localeCompare(right);
  }

  return compareParsedCliVersions(parsedLeft, parsedRight);
}

export function parseGenericCliVersion(output: string): string | null {
  const match = CLI_VERSION_PATTERN.exec(output);
  return match?.[1] ? normalizeSemverVersion(match[1]) : null;
}

export function normalizeCommandPath(commandPath: string): string {
  return commandPath.replaceAll("\\", "/").toLowerCase();
}

// The standalone installer links the visible command into a versioned release.
// Codex itself checks that this release belongs to the active CODEX_HOME.
export function isCodexStandaloneCommandPath(
  commandPath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const windows = /\.exe$/i.test(commandPath);
  const profile = windows ? env.USERPROFILE : env.HOME;
  const home = profile && !env.CODEX_HOME?.trim() ? `${profile}/.codex` : resolveCodexHome(env);
  if (!(windows ? win32 : posix).isAbsolute(home)) return false;
  const root = (windows ? normalizeCommandPath(home) : home).replace(/\/+$/, "");
  const path = windows ? normalizeCommandPath(commandPath) : commandPath;
  const prefix = `${root}/packages/standalone/releases/`;
  if (!path.startsWith(prefix)) return false;
  const release = path.slice(prefix.length);
  const match = /^(\d+\.\d+\.\d+)-(?:aarch64|x86_64)-(.+)$/.exec(release);
  // Older CLIs can interpret "update" as a prompt instead of a subcommand.
  if (!match?.[1] || compareSemverVersions(match[1], "0.126.0") < 0) return false;
  return windows
    ? /^pc-windows-msvc\/(?:bin\/)?codex\.exe$/.test(match[2]!)
    : /^(?:apple-darwin|unknown-linux-musl)\/(?:bin\/)?codex$/.test(match[2]!);
}

/**
 * npm resolves its global prefix from the `node` binary that runs it, not from
 * npm's own location, so a bare `npm install -g` can write to a different
 * install tree than the one the detected provider binary lives in (e.g. a
 * Homebrew-prefix install checked by Synara while nvm's node makes npm install
 * into nvm's prefix). Derive the prefix that owns the detected binary so the
 * update can pin it explicitly.
 */
export function deriveNpmGlobalPrefix(commandPath: string): string | null {
  // normalizeCommandPath preserves length, so indices map back onto the
  // original string, keeping its casing and separators intact.
  const normalized = normalizeCommandPath(commandPath);
  const unixIndex = normalized.indexOf("/lib/node_modules/");
  if (unixIndex > 0) {
    return commandPath.slice(0, unixIndex);
  }
  const windowsIndex = normalized.indexOf("/npm/node_modules/");
  if (windowsIndex > 0) {
    return commandPath.slice(0, windowsIndex + "/npm".length);
  }
  return null;
}

/** Unattended updates must target the same package and prefix as the verified command. */
export function matchesGlobalNpmInstallation(
  definition: PackageManagedProviderMaintenanceDefinition,
  update: ProviderMaintenanceCommandAction,
  real: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!definition.npmPackageName || !update.lockKey.startsWith("npm-global:")) return false;
  const prefix = update.lockKey.slice("npm-global:".length);
  if (platform === "win32") {
    // The shim and its target were verified in resolveWindowsNpmShimPrefix.
    return (
      win32.basename(real).toLowerCase() === definition.binaryName + ".cmd" &&
      win32.relative(prefix, win32.dirname(real)) === ""
    );
  }
  const root = posix.join(prefix, "lib", "node_modules", definition.npmPackageName);
  return real.startsWith(root + posix.sep);
}

export function makeProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderKind;
  readonly packageName: string | null;
  readonly latestVersionSource?: ProviderLatestVersionSource | null;
  readonly updateExecutable: string | null;
  readonly updateArgs: ReadonlyArray<string>;
  readonly updateLockKey: string | null;
  readonly updatePathPrepend?: string | null;
}): ProviderMaintenanceCapabilities {
  const update =
    input.updateExecutable === null || input.updateLockKey === null
      ? null
      : {
          command: [input.updateExecutable, ...input.updateArgs]
            .map((part) => (/\s/.test(part) ? `"${part}"` : part))
            .join(" "),
          executable: input.updateExecutable,
          args: input.updateArgs,
          lockKey: input.updateLockKey,
          ...(nonEmptyString(input.updatePathPrepend)
            ? { pathPrepend: nonEmptyString(input.updatePathPrepend)! }
            : {}),
        };
  return {
    provider: input.provider,
    packageName: input.packageName,
    latestVersionSource:
      input.latestVersionSource !== undefined
        ? input.latestVersionSource
        : input.packageName
          ? { kind: "npm", name: input.packageName }
          : null,
    update,
  };
}

function makeManualOnlyProviderMaintenanceCapabilities(input: {
  readonly provider: ProviderKind;
  readonly packageName: string | null;
}): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: input.provider,
    packageName: input.packageName,
    updateExecutable: null,
    updateArgs: [],
    updateLockKey: null,
  });
}

function makeNpmGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  pathPrepend?: string | null,
  globalPrefix?: string | null,
): ProviderMaintenanceCapabilities {
  if (!definition.npmPackageName) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: null,
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "npm",
    updateArgs: [
      "install",
      "-g",
      ...(globalPrefix ? ["--prefix", globalPrefix] : []),
      `${definition.npmPackageName}@latest`,
    ],
    // One lock per install tree: sibling instances sharing a prefix run in series.
    updateLockKey: globalPrefix ? `npm-global:${globalPrefix}` : "npm-global",
    ...(pathPrepend === undefined ? {} : { updatePathPrepend: pathPrepend }),
  });
}

function makeBunGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  pathPrepend?: string | null,
): ProviderMaintenanceCapabilities {
  if (!definition.npmPackageName) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: null,
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "bun",
    updateArgs: ["i", "-g", `${definition.npmPackageName}@latest`],
    updateLockKey: "bun-global",
    ...(pathPrepend === undefined ? {} : { updatePathPrepend: pathPrepend }),
  });
}

function makePnpmGlobalProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  pathPrepend?: string | null,
): ProviderMaintenanceCapabilities {
  if (!definition.npmPackageName) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: null,
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
    updateExecutable: "pnpm",
    updateArgs: ["add", "-g", `${definition.npmPackageName}@latest`],
    updateLockKey: "pnpm-global",
    ...(pathPrepend === undefined ? {} : { updatePathPrepend: pathPrepend }),
  });
}

function makeHomebrewProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  homebrewPackage: ProviderHomebrewPackageDefinition | null,
  pathPrepend?: string | null,
): ProviderMaintenanceCapabilities {
  if (!homebrewPackage) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: definition.npmPackageName,
    });
  }

  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: null,
    latestVersionSource: resolveLatestVersionSourceForInstallSource(
      definition,
      "homebrew",
      homebrewPackage,
    ),
    updateExecutable: "brew",
    updateArgs:
      homebrewPackage.kind === "cask"
        ? ["upgrade", "--cask", homebrewPackage.name]
        : ["upgrade", homebrewPackage.name],
    updateLockKey: "homebrew",
    ...(pathPrepend === undefined ? {} : { updatePathPrepend: pathPrepend }),
  });
}

function resolveLatestVersionSourceForInstallSource(
  definition: PackageManagedProviderMaintenanceDefinition,
  installSource: ProviderInstallSource,
  homebrewPackage?: ProviderHomebrewPackageDefinition | null,
): ProviderLatestVersionSource | null {
  if (definition.latestVersionSource) {
    return definition.latestVersionSource;
  }
  if (
    installSource === "native" &&
    definition.nativeUpdate &&
    definition.nativeUpdate.latestVersionSource !== undefined
  ) {
    return definition.nativeUpdate.latestVersionSource;
  }
  if (installSource === "homebrew" && homebrewPackage) {
    return {
      kind: "homebrew",
      name: homebrewPackage.name,
      homebrewKind: homebrewPackage.kind,
    };
  }
  return definition.npmPackageName ? { kind: "npm", name: definition.npmPackageName } : null;
}

function makeNativeProviderMaintenanceCapabilities(
  definition: PackageManagedProviderMaintenanceDefinition,
  installSource: ProviderInstallSource,
  executable?: string | null,
  pathPrepend?: string | null,
): ProviderMaintenanceCapabilities | null {
  if (!definition.nativeUpdate) {
    return null;
  }

  return makeProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: installSource === "homebrew" ? null : definition.npmPackageName,
    // Prefer explicit upstream metadata for channels like third-party Homebrew taps,
    // then fall back to the package manager channel when its public API is usable.
    latestVersionSource: resolveLatestVersionSourceForInstallSource(definition, installSource),
    updateExecutable: executable ?? definition.nativeUpdate.executable,
    updateArgs: definition.nativeUpdate.args(installSource),
    updateLockKey: definition.nativeUpdate.lockKey,
    ...(pathPrepend === undefined ? {} : { updatePathPrepend: pathPrepend }),
  });
}

function detectInstallSource(
  definition: PackageManagedProviderMaintenanceDefinition,
  commandPath: string,
  env?: NodeJS.ProcessEnv,
): ProviderInstallSource {
  if (definition.nativeUpdate?.isCommandPath?.(commandPath, env)) {
    return "native";
  }
  if (isBunGlobalCommandPath(commandPath)) {
    return "bun";
  }
  if (isPnpmGlobalCommandPath(commandPath)) {
    return "pnpm";
  }
  if (isNpmGlobalCommandPath(commandPath)) {
    return "npm";
  }
  if (isHomebrewCommandPath(commandPath)) {
    return "homebrew";
  }
  return "unknown";
}

function makeProviderMaintenanceForInstallSource(input: {
  readonly definition: PackageManagedProviderMaintenanceDefinition;
  readonly installSource: ProviderInstallSource;
  readonly homebrewPackage?: ProviderHomebrewPackageDefinition | null;
  readonly executable?: string | null;
  readonly pathPrepend?: string | null;
  /** Path that matched install-source detection, used to pin the install tree. */
  readonly commandPath?: string | null;
}): ProviderMaintenanceCapabilities {
  const { definition, installSource, homebrewPackage, executable, pathPrepend, commandPath } =
    input;
  if (
    definition.nativeUpdate?.strategy === "always" &&
    !definition.nativeUpdate.excludedInstallSources?.includes(installSource)
  ) {
    return (
      makeNativeProviderMaintenanceCapabilities(
        definition,
        installSource,
        executable,
        pathPrepend,
      ) ??
      makeManualOnlyProviderMaintenanceCapabilities({
        provider: definition.provider,
        packageName: definition.npmPackageName,
      })
    );
  }
  if (installSource === "native") {
    return (
      makeNativeProviderMaintenanceCapabilities(
        definition,
        installSource,
        executable,
        pathPrepend,
      ) ??
      makeManualOnlyProviderMaintenanceCapabilities({
        provider: definition.provider,
        packageName: definition.npmPackageName,
      })
    );
  }
  if (installSource === "bun") {
    return makeBunGlobalProviderMaintenanceCapabilities(definition, pathPrepend);
  }
  if (installSource === "pnpm") {
    return makePnpmGlobalProviderMaintenanceCapabilities(definition, pathPrepend);
  }
  if (installSource === "npm") {
    const prefix = commandPath ? deriveNpmGlobalPrefix(commandPath) : null;
    // A repository-local .bin shim or an unrelated npm wrapper must never
    // authorize a global install. Windows .cmd shims are verified separately.
    if (definition.provider === "codex" || definition.provider === "claudeAgent") {
      const relative =
        prefix && commandPath ? normalizeCommandPath(commandPath.slice(prefix.length)) : "";
      if (
        !prefix ||
        !(posix.isAbsolute(prefix) || win32.isAbsolute(prefix)) ||
        (!relative.startsWith(`/lib/node_modules/${definition.npmPackageName}/`) &&
          !relative.startsWith(`/node_modules/${definition.npmPackageName}/`))
      ) {
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: definition.provider,
          packageName: definition.npmPackageName,
        });
      }
    }
    return makeNpmGlobalProviderMaintenanceCapabilities(definition, pathPrepend, prefix);
  }
  if (installSource === "homebrew") {
    return makeHomebrewProviderMaintenanceCapabilities(
      definition,
      homebrewPackage ?? definition.homebrew,
      pathPrepend,
    );
  }
  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
  });
}

function resolveHomebrewPackageForCommandPath(
  definition: PackageManagedProviderMaintenanceDefinition,
  commandPath: string,
): ProviderHomebrewPackageDefinition | null {
  const homebrew = definition.homebrew;
  if (!homebrew) {
    return null;
  }
  return homebrew.variants?.find((variant) => variant.isCommandPath?.(commandPath)) ?? homebrew;
}

function isBunGlobalCommandPath(commandPath: string): boolean {
  return normalizeCommandPath(commandPath).includes("/.bun/bin/");
}

function isPnpmGlobalCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/.local/share/pnpm/") ||
    normalized.includes("/library/pnpm/") ||
    normalized.includes("/local/share/pnpm/") ||
    normalized.includes("/appdata/local/pnpm/") ||
    normalized.includes("/pnpm/global/")
  );
}

function isNpmGlobalCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/node_modules/.bin/") ||
    normalized.includes("/lib/node_modules/") ||
    normalized.includes("/npm/node_modules/")
  );
}

function isHomebrewCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.includes("/opt/homebrew/caskroom/") ||
    normalized.includes("/usr/local/caskroom/") ||
    normalized.includes("/opt/homebrew/cellar/") ||
    normalized.includes("/usr/local/cellar/") ||
    normalized.includes("/homebrew/cellar/") ||
    normalized.startsWith("/opt/homebrew/bin/") ||
    normalized.startsWith("/usr/local/bin/")
  );
}

export function resolvePackageManagedProviderMaintenance(
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
): ProviderMaintenanceCapabilities {
  const binaryPath = nonEmptyString(options?.binaryPath);
  if (!binaryPath) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: definition.provider,
      packageName: definition.npmPackageName,
    });
  }

  const commandPaths = [options?.realCommandPath, binaryPath]
    .map(nonEmptyString)
    .filter((value): value is string => value !== null);

  for (const commandPath of commandPaths) {
    const installSource = detectInstallSource(definition, commandPath, options?.env);
    if (
      definition.provider === "codex" &&
      installSource === "native" &&
      commandPath !== options?.realCommandPath
    ) {
      continue;
    }
    if (installSource !== "unknown") {
      return makeProviderMaintenanceForInstallSource({
        definition,
        installSource,
        ...(installSource === "homebrew"
          ? { homebrewPackage: resolveHomebrewPackageForCommandPath(definition, commandPath) }
          : {}),
        executable: binaryPath,
        commandPath,
        ...(options?.commandDirectory === undefined
          ? {}
          : { pathPrepend: options.commandDirectory }),
      });
    }
  }

  if (!hasPathSeparator(binaryPath)) {
    return makeProviderMaintenanceForInstallSource({
      definition,
      installSource: "unknown",
      executable: binaryPath,
      ...(options?.commandDirectory === undefined ? {} : { pathPrepend: options.commandDirectory }),
    });
  }

  return makeManualOnlyProviderMaintenanceCapabilities({
    provider: definition.provider,
    packageName: definition.npmPackageName,
  });
}

// Windows npm creates a batch file beside node_modules, not a symlink into it.
// Verify the selected shim and its target before offering a prefix-pinned update.
const resolveWindowsNpmShimPrefix = Effect.fn("resolveWindowsNpmShimPrefix")(function* (
  definition: PackageManagedProviderMaintenanceDefinition,
  commandPath: string,
  env: NodeJS.ProcessEnv,
) {
  if (win32.basename(commandPath).toLowerCase() !== `${definition.binaryName}.cmd`) return null;
  const prefix = win32.dirname(commandPath);
  const normalized = normalizeCommandPath(prefix);
  const configured = env.NPM_CONFIG_PREFIX ?? env.npm_config_prefix;
  const appData =
    env.APPDATA ?? (env.USERPROFILE && win32.join(env.USERPROFILE, "AppData", "Roaming"));
  const defaultPrefix = appData && win32.join(appData, "npm");
  if (
    !win32.isAbsolute(prefix) ||
    ![defaultPrefix, configured].some(
      (dir) =>
        dir && win32.isAbsolute(dir) && normalizeCommandPath(win32.resolve(dir)) === normalized,
    )
  ) {
    return null;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const maxBytes = 16 * 1024;
  const shim = yield* collectUint8StreamText({
    stream: fileSystem.stream(commandPath, { bytesToRead: maxBytes + 1 }),
    maxBytes,
  }).pipe(Effect.orElseSucceed(() => null));
  if (!shim || shim.truncated) return null;
  const script = normalizeCommandPath(shim.text)
    .trimEnd()
    .replace(/ +%\*$/, " %*");
  if (!/^set dp0=%~dp0$/m.test(script)) return null;
  const targets = definition.provider === "codex" ? ["bin/codex.js"] : ["bin/claude.exe", "cli.js"];
  for (const target of targets) {
    const relative = `node_modules/${definition.npmPackageName}/${target}`;
    const lastLine = script.slice(script.lastIndexOf("\n") + 1);
    const invocation = `"%dp0%/${relative}" %*`;
    if (
      lastLine === invocation ||
      lastLine.replace(/ +/g, " ").endsWith(`"%_prog%" ${invocation}`)
    ) {
      const exists = yield* fileSystem
        .exists(win32.join(prefix, relative))
        .pipe(Effect.orElseSucceed(() => false));
      return exists ? prefix : null;
    }
  }
  return null;
});

export const resolveProviderMaintenanceCapabilitiesEffect = Effect.fn(
  "resolveProviderMaintenanceCapabilitiesEffect",
)(function* (
  definition: PackageManagedProviderMaintenanceDefinition,
  options?: ProviderMaintenanceCapabilityResolutionOptions,
) {
  const requested = nonEmptyString(options?.binaryPath) ?? definition.binaryName;
  // Match resolveCodexExecutable when an older desktop still points at its
  // retired bundled runtime. The actual CLI can be later on PATH.
  const binaryPath =
    definition.provider === "codex" &&
    hasPathSeparator(requested) &&
    isRetiredCodexExecutable(requested)
      ? definition.binaryName
      : requested;
  const fileSystem = yield* FileSystem.FileSystem;
  const windowsCli =
    (options?.platform ?? process.platform) === "win32" &&
    (definition.provider === "codex" || definition.provider === "claudeAgent");
  if (hasPathSeparator(binaryPath) && (!windowsCli || options?.realCommandPath)) {
    const realCommandPath =
      nonEmptyString(options?.realCommandPath) ??
      (yield* fileSystem.realPath(binaryPath).pipe(Effect.orElseSucceed(() => null)));
    return resolvePackageManagedProviderMaintenance(definition, {
      ...options,
      binaryPath,
      realCommandPath,
    });
  }

  // For Codex and Claude use the same PATHEXT search as launch. npm's extensionless
  // shell script can otherwise hide the actual .cmd shim or a higher-priority .exe.
  //
  // `options.env` is used whole, with no per-key fallback to `process.env`. An earlier version
  // read `options.env.PATH ?? process.env.PATH`, which could report a provider as installed
  // because *this* process can see it while the child environment we were asked about cannot.
  // The production caller passes `buildProviderChildEnvironment(...)`, which always carries PATH.
  for (const candidate of executableCandidates(binaryPath, {
    ...(options?.platform === undefined ? {} : { platform: options.platform }),
    ...(options?.env === undefined ? {} : { env: options.env }),
    allowExtensionlessOnWindows: !windowsCli,
  })) {
    const exists = yield* fileSystem.exists(candidate.path).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      continue;
    }
    const realCommandPath = yield* fileSystem
      .realPath(candidate.path)
      .pipe(Effect.orElseSucceed(() => (definition.provider === "codex" ? null : candidate.path)));
    if (
      definition.provider === "codex" &&
      realCommandPath &&
      isRetiredCodexExecutable(realCommandPath)
    ) {
      continue;
    }
    if (windowsCli && realCommandPath) {
      const prefix = yield* resolveWindowsNpmShimPrefix(
        definition,
        realCommandPath,
        options?.env ?? process.env,
      );
      if (prefix) return makeNpmGlobalProviderMaintenanceCapabilities(definition, prefix, prefix);
    }
    return resolvePackageManagedProviderMaintenance(definition, {
      ...options,
      binaryPath,
      realCommandPath,
      commandDirectory: candidate.directory,
    });
  }

  return resolvePackageManagedProviderMaintenance(definition, {
    ...options,
    binaryPath,
  });
});

function deriveVersionAdvisory(input: {
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
}): Pick<ServerProviderVersionAdvisory, "status" | "message"> {
  if (!input.currentVersion || !input.latestVersion) {
    return { status: "unknown", message: null };
  }
  if (compareSemverVersions(input.currentVersion, input.latestVersion) < 0) {
    return {
      status: "behind_latest",
      message: PROVIDER_UPDATE_ACTION_MESSAGE,
    };
  }
  return { status: "current", message: null };
}

export function createProviderVersionAdvisory(input: {
  readonly provider: ProviderKind;
  readonly currentVersion: string | null;
  readonly latestVersion?: string | null;
  readonly checkedAt?: string | null;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
}): ServerProviderVersionAdvisory {
  const capabilities =
    input.maintenanceCapabilities ??
    makeManualOnlyProviderMaintenanceCapabilities({ provider: input.provider, packageName: null });
  const latestVersion = input.latestVersion ?? null;
  const advisory = deriveVersionAdvisory({
    currentVersion: input.currentVersion,
    latestVersion,
  });

  return {
    status: advisory.status,
    currentVersion: input.currentVersion,
    latestVersion,
    // Knowable when a registry can be queried, or when a latest version was already
    // resolved. Self-updating CLIs satisfy neither, so their status is pinned to
    // "unknown" and must not be presented as "an update is waiting".
    latestVersionKnowable: capabilities.latestVersionSource !== null || latestVersion !== null,
    updateCommand: capabilities.update?.command ?? null,
    canUpdate: capabilities.update !== null,
    checkedAt: input.checkedAt ?? null,
    message: advisory.message,
  };
}

const fetchNpmLatestVersion = Effect.fn("fetchNpmLatestVersion")(function* (packageName: string) {
  return yield* Effect.tryPromise(async () => {
    const response = await fetch(
      `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`,
      {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(LATEST_VERSION_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as { version?: unknown };
    return nonEmptyString(payload.version);
  }).pipe(Effect.catch(() => Effect.succeed(null)));
});

const fetchHomebrewLatestVersion = Effect.fn("fetchHomebrewLatestVersion")(function* (
  source: ProviderLatestVersionSource,
) {
  if (source.kind !== "homebrew" || !source.homebrewKind) {
    return null;
  }
  return yield* Effect.tryPromise(async () => {
    const response = await fetch(
      `https://formulae.brew.sh/api/${source.homebrewKind}/${encodeURIComponent(source.name)}.json`,
      {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(LATEST_VERSION_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as {
      version?: unknown;
      versions?: { stable?: unknown };
    };
    return nonEmptyString(
      source.homebrewKind === "cask" ? payload.version : payload.versions?.stable,
    );
  }).pipe(Effect.catch(() => Effect.succeed(null)));
});

export const resolveLatestProviderVersion = Effect.fn("resolveLatestProviderVersion")(function* (
  maintenanceCapabilities: ProviderMaintenanceCapabilities,
) {
  const source = maintenanceCapabilities.latestVersionSource;
  if (!source) {
    return null;
  }

  const cacheKey =
    source.kind === "homebrew"
      ? `homebrew:${source.homebrewKind ?? "unknown"}:${source.name}`
      : `npm:${source.name}`;
  const cached = latestVersionCache.get(cacheKey);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (cached && cached.expiresAt > now) {
    return cached.version;
  }

  const version =
    source.kind === "homebrew"
      ? yield* fetchHomebrewLatestVersion(source)
      : yield* fetchNpmLatestVersion(source.name);
  latestVersionCache.set(cacheKey, {
    expiresAt: now + LATEST_VERSION_CACHE_TTL_MS,
    version,
  });
  return version;
});

export const enrichProviderStatusWithVersionAdvisory = Effect.fn(
  "enrichProviderStatusWithVersionAdvisory",
)(function* (
  status: ServerProviderStatus,
  maintenanceCapabilities: ProviderMaintenanceCapabilities,
) {
  if (!status.available || !status.version) {
    return {
      ...status,
      versionAdvisory: createProviderVersionAdvisory({
        provider: maintenanceCapabilities.provider,
        currentVersion: status.version ?? null,
        checkedAt: status.checkedAt,
        maintenanceCapabilities,
      }),
    };
  }

  const latestVersion = yield* resolveLatestProviderVersion(maintenanceCapabilities);
  return {
    ...status,
    versionAdvisory: createProviderVersionAdvisory({
      provider: maintenanceCapabilities.provider,
      currentVersion: status.version,
      latestVersion,
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      maintenanceCapabilities,
    }),
  };
});
