import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const requireFromScripts = createRequire(new URL("../../scripts/package.json", import.meta.url));
const yaml = requireFromScripts("yaml");
const workflow = read("../workflows/ci.yml");
const setup = read("../actions/setup-workspace/action.yml");
const gate = workflow.match(
  /- name: Aggregate lane results[\s\S]*?        run: \|\n([\s\S]*?)(?=\n  [a-z_]+:|$)/,
)?.[1];
assert.ok(gate, "The actual aggregate shell must be covered, not a separate approximation");
const code = gate
  .split("\n")
  .map((line) => line.replace(/^          /, ""))
  .join("\n");
const lanes = ["TYPECHECK", "UNIT", "BROWSER", "BUILD", "WINDOWS_PROCESS", "MIGRATION_LINEAGE"];
const runGate = (overrides = {}) =>
  spawnSync("bash", ["-e", "-c", code], {
    encoding: "utf8",
    env: {
      ...process.env,
      CHANGES: "success",
      CODE: "true",
      STATIC_FAST: "success",
      ...Object.fromEntries(lanes.map((lane) => [lane, "success"])),
      ...overrides,
    },
  }).status;

test("full validation and deliberate docs-only skips pass the exact aggregate", () => {
  assert.equal(runGate(), 0);
  assert.equal(
    runGate({ CODE: "false", ...Object.fromEntries(lanes.map((lane) => [lane, "skipped"])) }),
    0,
  );
});
for (const lane of lanes) {
  test(`${lane}: failure, cancellation and unexpected skip cannot pass`, () => {
    for (const status of ["failure", "cancelled", "skipped", ""])
      assert.notEqual(runGate({ [lane]: status }), 0);
  });
}
test("planning failures, invalid output and static failures fail closed", () => {
  for (const status of ["failure", "cancelled", "skipped", ""]) {
    assert.notEqual(runGate({ CHANGES: status }), 0);
    assert.notEqual(runGate({ STATIC_FAST: status }), 0);
  }
  for (const value of ["", "undefined", "TRUE"]) assert.notEqual(runGate({ CODE: value }), 0);
});
test("docs-only cannot hide a failing or unexpectedly executed heavy lane", () => {
  const docs = { CODE: "false", ...Object.fromEntries(lanes.map((lane) => [lane, "skipped"])) };
  for (const lane of lanes)
    for (const status of ["success", "failure", "cancelled", ""])
      assert.notEqual(runGate({ ...docs, [lane]: status }), 0);
});
test("required check, independent static lane and full-history lineage stay intact", () => {
  assert.ok(workflow.includes("name: Format, Lint, Typecheck, Test, Browser Test, Build"));
  const staticJob = workflow.split("  static-fast:\n")[1].split("  static-typecheck:\n")[0];
  assert.ok(!staticJob.includes("needs:"));
  assert.ok(staticJob.includes("node scripts/release-smoke.ts"));
  assert.ok(!workflow.includes("  release_smoke:"));
  assert.ok(workflow.includes("fetch-depth: 0"));
  assert.ok(workflow.includes("git tag --list 'v[0-9]*'"));
  assert.ok(!workflow.includes("continue-on-error"));
});
test("install scopes preserve lifecycle limits and the scripts workspace links", () => {
  assert.ok(setup.includes("full) bun install --frozen-lockfile --concurrent-scripts=1"));
  assert.ok(
    setup.includes(
      "static) bun install --frozen-lockfile --filter './' --filter '@synara/scripts' --concurrent-scripts=1",
    ),
  );
  assert.ok(
    setup.includes(
      "runtime) bun install --frozen-lockfile --filter '!@synara/marketing' --concurrent-scripts=1",
    ),
  );
  assert.ok(!setup.includes("--ignore-scripts"));
  assert.ok(setup.includes("runner.os != 'Windows' && inputs.scope == 'full'"));
  assert.ok(setup.includes("inputs.turbo == 'true'"));
  const turbo = JSON.parse(read("../../turbo.json"));
  assert.equal(turbo.tasks.test.cache, false);
  assert.equal(turbo.tasks.typecheck.cache, false);
});
test("shared TypeScript patches have one postinstall owner and propagate failures", () => {
  const root = JSON.parse(read("../../package.json"));
  for (const path of [
    "../../apps/web/package.json",
    "../../apps/server/package.json",
    "../../packages/contracts/package.json",
    "../../packages/shared/package.json",
    "../../scripts/package.json",
  ]) {
    const manifest = JSON.parse(read(path));
    for (const lifecycle of ["preinstall", "install", "postinstall", "prepare"]) {
      assert.doesNotMatch(
        manifest.scripts?.[lifecycle] ?? "",
        /effect-language-service|patch:typescript/,
        `${path}: ${lifecycle} must not race the root patcher`,
      );
    }
  }
  for (const [legacyExit, nativeExit] of [
    ["0", "0"],
    ["1", "0"],
    ["0", "2"],
  ]) {
    const result = spawnSync(
      "bash",
      [
        "-e",
        "-c",
        `node() { printf 'legacy:%s\\n' "$*"; return "$LEGACY_EXIT"; }
effect-tsgo() { printf 'native:%s\\n' "$*"; return "$NATIVE_EXIT"; }
${root.scripts.postinstall}`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, LEGACY_EXIT: legacyExit, NATIVE_EXIT: nativeExit },
      },
    );
    assert.equal(result.status, Number(legacyExit) || Number(nativeExit), result.stderr);
    assert.deepEqual(result.stdout.trim().split("\n"), [
      "legacy:scripts/patch-workspace-typescript.ts",
      ...(legacyExit === "0"
        ? ["native:patch --typescript --typescript-package @typescript/native"]
        : []),
    ]);
  }
});
test("AppSnap release builds require an exact toolchain hit and intact bytes", () => {
  const action = yaml.parse(read("../actions/appsnap-helper/action.yml"));
  const steps = action.runs.steps;
  const restore = steps.find((step) => step.id === "restore");
  const select = steps.find((step) => step.name === "Select exact AppSnap build");
  const compile = steps.find((step) => step.id === "compile");
  const save = steps.find((step) => step.uses?.startsWith("actions/cache/save@"));
  assert.equal(action.inputs["save-cache"].default, "false");
  assert.ok(compile.if.includes("inputs.save-cache == 'true'"));
  assert.ok(compile.if.includes("github.event.repository.default_branch"));
  assert.equal(save.if, "steps.compile.outcome == 'success'");
  assert.equal(save.with.key, "${{ steps.restore.outputs.cache-primary-key }}");
  assert.equal(save.with.path, restore.with.path);
  assert.equal(select.if, "steps.restore.outputs.cache-hit == 'true'");
  assert.equal(restore.with["restore-keys"], undefined);
  for (const input of [
    "runner.arch",
    "steps.toolchain.outputs.digest",
    "apps/desktop/native/appsnap/*.swift",
    "build-appsnap-helper.mjs",
    "native-build-cache.mjs",
    ".github/actions/appsnap-helper/action.yml",
  ])
    assert.ok(restore.with.key.includes(input), input);

  const root = mkdtempSync(join(tmpdir(), "appsnap-release-"));
  try {
    const dir = join(root, "appsnap-release");
    mkdirSync(dir);
    writeFileSync(join(dir, "helper"), "fixture", { mode: 0o755 });
    writeFileSync(join(dir, "helper.build.json"), "{}");
    const env = { ...process.env, RUNNER_TEMP: root, GITHUB_ENV: join(root, "env") };
    const check = () => spawnSync("bash", ["-eo", "pipefail", "-c", select.run], { env }).status;
    execFileSync("bash", ["-ec", "shasum -a 256 helper helper.build.json > helper.sha256"], {
      cwd: dir,
    });
    assert.equal(check(), 0);
    assert.ok(readFileSync(env.GITHUB_ENV, "utf8").includes("SYNARA_APPSNAP_RELEASE_HELPER="));
    writeFileSync(join(dir, "helper"), "changed");
    assert.notEqual(check(), 0);
    writeFileSync(join(dir, "helper"), "fixture");
    writeFileSync(join(dir, "helper.build.json"), "changed");
    assert.notEqual(check(), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("caches restore in every consumer and save from one owner per key", () => {
  const steps = Object.fromEntries(
    setup
      .split("\n    - name: ")
      .slice(1)
      .map((step) => [step.split("\n")[0], step]),
  );
  const modulesKey =
    "${{ runner.os }}-${{ runner.arch }}-bun-modules-v2-electron-${{ inputs.electron }}-${{ hashFiles('bun.lock', 'package.json', 'patches/**') }}";
  // The Bun package archive shared the modules hash, so it missed whenever it was needed.
  assert.ok(!setup.includes("~/.bun/install/cache"));
  const restore = steps["Restore node_modules"];
  assert.ok(restore.includes("uses: actions/cache/restore@v5"));
  assert.ok(restore.includes("if: ${{ runner.os != 'Windows' && inputs.scope == 'full' }}"));
  assert.ok(restore.includes(`key: ${modulesKey}`));
  assert.ok(!restore.includes("restore-keys"), "modules restore stays exact-key only");
  const save = steps["Save node_modules"];
  assert.ok(save.includes("uses: actions/cache/save@v5"));
  for (const condition of [
    "runner.os != 'Windows'",
    "inputs.scope == 'full'",
    "inputs.save-modules == 'true'",
    "steps.modules.outputs.cache-hit != 'true'",
  ])
    assert.ok(save.includes(condition), condition);
  assert.ok(save.includes("key: ${{ steps.modules.outputs.cache-primary-key }}"));
  assert.equal(setup.match(/actions\/cache\/save@/g)?.length, 1);
  const actionDefault = setup.split("  save-modules:\n")[1].split("\n\n")[0];
  assert.ok(actionDefault.includes('default: "false"'), "restore-only unless a job opts in");
  // One saver per CI key: typecheck owns electron:false, Desktop Build owns electron:true.
  const savers = workflow
    .split(/\n  (?=[a-z_-]+:\n)/)
    .filter((job) => job.includes('save-modules: "true"'))
    .map((job) => job.split(":")[0]);
  assert.deepEqual(savers, ["static-typecheck", "build"]);
  assert.equal(workflow.match(/save-modules: "true"/g)?.length, 2);
  // Turbo: pull requests restore the default branch's newest entry; only non-PR
  // runs on the default branch save (the fork has no push triggers).
  const main =
    "github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
  assert.ok(steps["Restore Turbo outputs"].includes("uses: actions/cache/restore@v5"));
  assert.ok(steps["Restore Turbo outputs"].includes(`inputs.turbo == 'true' && !(${main})`));
  assert.ok(steps["Cache Turbo outputs (main)"].includes("uses: actions/cache@v5"));
  assert.ok(steps["Cache Turbo outputs (main)"].includes(`inputs.turbo == 'true' && ${main}`));
  const saving = Object.entries(steps)
    .filter(([, step]) => step.includes("uses: actions/cache@"))
    .map(([name]) => name);
  assert.deepEqual(saving, ["Cache Turbo outputs (main)", "Cache Electron runtime"]);
  // One path list for both Turbo steps: actions/cache versions entries by path.
  const turboPaths = (step) => step.split("path: |\n")[1].split("        key:")[0];
  assert.equal(
    turboPaths(steps["Restore Turbo outputs"]),
    turboPaths(steps["Cache Turbo outputs (main)"]),
  );
  assert.ok(turboPaths(steps["Restore Turbo outputs"]).includes("react-compiler"));
});
test("Windows install uses the runner-volume cache without changing other platforms", () => {
  const install = setup.match(
    /- name: Install dependencies[\s\S]*?      run: \|\n([\s\S]*?)(?=\n    - name:)/,
  )?.[1];
  assert.ok(install);
  const command = install
    .split("\n")
    .map((line) => line.replace(/^        /, ""))
    .join("\n");
  for (const platform of ["Windows", "Linux", "macOS"]) {
    const result = spawnSync(
      "bash",
      [
        "-e",
        "-c",
        `bun() { printf 'cache=%s\\n' "$BUN_INSTALL_CACHE_DIR"; printf 'arg=%s\\n' "$@"; }\n${command}`,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          RUNNER_OS: platform,
          RUNNER_TEMP: "/runner temp",
          WORKSPACE_SCOPE: "runtime",
          BUN_INSTALL_CACHE_DIR: "/existing-cache",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes("arg=--concurrent-scripts=1\n"), platform);
    const expectedCache =
      platform === "Windows" ? "/runner temp/bun-install-cache" : "/existing-cache";
    assert.ok(result.stdout.includes(`cache=${expectedCache}\n`), platform);
    assert.ok(
      result.stdout.includes(
        "arg=install\narg=--frozen-lockfile\narg=--filter\narg=!@synara/marketing\narg=--concurrent-scripts=1\n",
      ),
      platform,
    );
  }
});
test("native Windows runtime and recovery tests are not replaced with Linux checks", () => {
  const windows = workflow.split("  windows_process:\n")[1].split("  migration_lineage:\n")[0];
  for (const file of [
    "scripts/node-pty-smoke.mjs",
    "src/windowsProcess.test.ts",
    "src/platformProcess.test.ts",
    "src/processRuntime.test.ts",
    "src/filesystemPlatform.test.ts",
    "src/platformEnvironment.test.ts",
    "src/platform/processTreeController.test.ts",
    "src/provider/supervisedProcessTeardown.test.ts",
    "src/provider/providerStartupLifecycle.test.ts",
    "src/processRunner.test.ts",
    "src/providerUsage/providers/droidSecureStorage.test.ts",
    "src/windowsProcessEffect.test.ts",
    "src/backendShutdown.windows.integration.test.ts",
    "src/migrationRecovery.test.ts",
    "src/desktopMigrationRecovery.test.ts",
    "src/persistence/MigrationBackup.test.ts",
    "src/persistence/Migrations/MigrationReplay.test.ts",
  ])
    assert.ok(windows.includes(file), file);
});

test("measured critical-path distribution stays three-way and skips redundant apt provisioning", () => {
  for (const shard of ["1/3", "2/3", "3/3"])
    assert.ok(workflow.includes(`test-args: "--shard=${shard}"`), `server ${shard}`);
  // Pinned placement only moves whole files between shards; each shard stays serial.
  const server = JSON.parse(read("../../apps/server/package.json"));
  assert.equal(server.scripts.test, "vitest run --maxWorkers=1 --no-file-parallelism");
  const serverConfig = read("../../apps/server/vitest.config.ts");
  assert.ok(serverConfig.includes("sequence: { sequencer: PinnedShardSequencer }"));
  for (const shard of ["1/3", "2/3", "3/3"])
    assert.ok(workflow.includes(`shard: ${shard}`), `browser ${shard}`);
  for (const project of ["chat-follow", "chat-projects", "chat-workflows"])
    assert.ok(workflow.includes(`project: ${project}`), project);
  const browser = workflow.split("  browser:\n")[1].split("  build:\n")[0];
  assert.ok(browser.includes("./node_modules/.bin/playwright install chromium"));
  assert.ok(!browser.includes("playwright install --with-deps chromium"));
});
