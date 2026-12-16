import { Effect, FileSystem, Path } from "effect";

const BUNDLE_ONLY_RESOURCE_ENTRIES = new Set([
  "dmgly",
  "Assets.car",
  "Synara.icns",
  "cua-driver",
  "cloudflared",
  "localizations",
]);
// Old local build output must not reintroduce the retired fork into an artifact.
const RETIRED_CODEX_ARCHIVE = "codex-luna-max-fast-aarch64-apple-darwin.tar.gz";

export const stageDesktopRuntimeResources = Effect.fn("stageDesktopRuntimeResources")(function* (
  buildResourcesDir: string,
  runtimeResourcesDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const entries = yield* fs.readDirectory(buildResourcesDir);
  yield* fs.makeDirectory(runtimeResourcesDir, { recursive: true });
  for (const entry of entries) {
    if (BUNDLE_ONLY_RESOURCE_ENTRIES.has(entry) || entry === RETIRED_CODEX_ARCHIVE) continue;
    yield* fs.copy(path.join(buildResourcesDir, entry), path.join(runtimeResourcesDir, entry));
  }
});
