import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));

test("real CLI baselines, recovers a stale lock, and fails closed without leaking private JSON", async () => {
  const home = await mkdtemp(join(tmpdir(), "synara-events-cli-"));
  const configPath = join(home, "config.json");
  const sourcePath = join(home, "discord.mjs");
  const config = {
    version: 1,
    sources: [
      {
        id: "chat",
        type: "discord",
        enabled: true,
        channelId: "100000000000000000",
        cliPath: sourcePath,
        destination: {
          url: "https://example.com/api/hooks/PRIVATE_TOKEN",
          secret: "PRIVATE_SECRET",
        },
      },
    ],
  };
  const run = (command) =>
    execute(process.execPath, [cli, command], {
      env: { ...process.env, SYNARA_EVENTS_HOME: home },
    });
  try {
    await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
    await writeFile(
      sourcePath,
      'console.log(JSON.stringify({messages:[{id:"300000000000000001",text:"old",authorId:"200000000000000000"}]}))',
      { mode: 0o600 },
    );
    assert.equal(JSON.parse((await run("check")).stdout).enabledSources, 1);
    await writeFile(join(home, "worker.lock"), "999999999", { mode: 0o600 });
    await run("once");
    assert.equal(
      JSON.parse(await readFile(join(home, "cursors.json"), "utf8")).chat.cursor,
      "300000000000000001",
    );
    assert.equal(
      JSON.parse(await readFile(join(home, "delivery/outbox.json"), "utf8")).pending.length,
      0,
    );
    await writeFile(sourcePath, 'console.error("PRIVATE_SOURCE_CONTENT"); process.exit(1)', {
      mode: 0o600,
    });
    await assert.rejects(
      run("once"),
      (error) => error.code === 1 && !error.stderr.includes("PRIVATE_SOURCE_CONTENT"),
    );
    await writeFile(configPath, '{"secret":"PRIVATE_SECRET" BROKEN', { mode: 0o600 });
    await assert.rejects(run("check"), (error) => !error.stderr.includes("PRIVATE_SECRET"));
    if (process.platform !== "win32") {
      await writeFile(configPath, JSON.stringify(config));
      await chmod(configPath, 0o644);
      await assert.rejects(run("check"), /private, owned/);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
