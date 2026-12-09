import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { discordPage, matches, readSource, runJson, validateSource } from "./sources.mjs";

const source = {
  id: "discord",
  type: "discord",
  channelId: "100000000000000000",
  cliPath: "/approved/discord.mjs",
};
const message = (id, text = "new release") => ({
  id,
  text,
  authorId: "200000000000000000",
  author: "Person",
  bot: false,
});

test("baseline skips existing Discord messages, later pages advance and filter already seen ids", () => {
  const old = message("300000000000000001");
  const fresh = message("300000000000000002");
  assert.deepEqual(discordPage(source, undefined, { messages: [old] }), {
    cursor: old.id,
    events: [],
  });
  const page = discordPage(source, old.id, { messages: [fresh, old] });
  assert.equal(discordPage(source, fresh.id, { messages: [old] }).cursor, fresh.id);
  assert.equal(page.cursor, fresh.id);
  assert.deepEqual(
    page.events.map((event) => event.id),
    [fresh.id],
  );
});

test("Discord envelope remains bounded for escaped control characters", () => {
  const page = discordPage(source, "300000000000000000", {
    messages: [message("300000000000000001", "\u0000".repeat(8000))],
  });
  assert.ok(JSON.stringify(page.events[0]).length < 12_000);
});

test("Discord excludes bots unless explicit and combines author/text filters", () => {
  assert.equal(matches(source, { ...message("300000000000000001"), bot: true }), false);
  const filtered = { ...source, authorIds: ["200000000000000000"], contains: "release" };
  assert.equal(matches(filtered, message("300000000000000001")), true);
  assert.equal(
    matches(filtered, { ...message("300000000000000001"), authorId: "200000000000000001" }),
    false,
  );
  assert.equal(matches(filtered, message("300000000000000001", "unrelated")), false);
});

test("Gmail combines exact sender, subject and labels; similar attacker addresses fail", () => {
  const gmail = {
    id: "mail",
    type: "gmail",
    account: "me@example.com",
    container: "workspace",
    filters: { from: ["alerts@example.com"], subjectContains: ["build"], labelsAll: ["INBOX"] },
  };
  validateSource(gmail);
  const event = { from: "CI <alerts@example.com>", subject: "Build failed", labels: ["INBOX"] };
  assert.equal(matches(gmail, event), true);
  assert.equal(matches(gmail, { ...event, from: "alerts@example.com.attacker.test" }), false);
  assert.equal(matches(gmail, { ...event, labels: ["SENT"] }), false);
  assert.throws(() => validateSource({ ...gmail, filters: {} }), /explicit/);
});

test("Discord reads only through configured CLI with argument array, and truncates text", async () => {
  let command;
  const page = await readSource(source, "300000000000000000", {
    run: async (...args) => {
      command = args;
      return { messages: [message("300000000000000001", "a".repeat(8000))] };
    },
  });
  assert.equal(command[0], process.execPath);
  assert.deepEqual(command[1], [
    source.cliPath,
    "read",
    source.channelId,
    "--after",
    "300000000000000000",
  ]);
  assert.equal(page.events[0].text.length, 6000);
  assert.throws(() => validateSource({ ...source, cliPath: "relative/discord.mjs" }), /absolute/);
});

test("invalid subprocess output/errors do not leak stdout, stderr or command details", async () => {
  await assert.rejects(
    runJson(process.execPath, ["-e", "console.error('private secret'); process.exit(1)"]),
    { message: "Source read failed; verify its local credentials and configuration" },
  );
  await assert.rejects(runJson(process.execPath, ["-e", "console.log('private secret')"]), {
    message: "Source read failed; verify its local credentials and configuration",
  });
});

test("Gmail helper passes selected account and cursor to existing private container", async () => {
  let invocation;
  const gmail = {
    id: "mail",
    type: "gmail",
    account: "me@example.com",
    container: "workspace",
    filters: { labelsAll: ["INBOX"] },
  };
  await readSource(
    gmail,
    { historyId: "123" },
    {
      gmailHelper: "# helper",
      run: async (...args) => {
        invocation = args;
        return { cursor: { historyId: "124" }, events: [] };
      },
    },
  );
  assert.equal(invocation[0], "docker");
  assert.equal(invocation[1][4], "workspace");
  assert.equal(JSON.parse(invocation[1].at(-1)).account, gmail.account);
  assert.equal(invocation[2], "# helper\n");
});

test("Gmail helper exit codes become failure classes without leaking output", async () => {
  const gmail = {
    id: "mail",
    type: "gmail",
    account: "me@example.com",
    container: "workspace",
    filters: { labelsAll: ["INBOX"] },
  };
  for (const [code, kind] of [
    [3, "auth_expired"],
    [4, "transient"],
    [5, "not_connected"],
    [1, "failed"],
  ]) {
    await assert.rejects(
      readSource(gmail, undefined, {
        gmailHelper: "# helper",
        run: () =>
          runJson(process.execPath, [
            "-e",
            `console.error("token me@example.com"); process.exit(${code})`,
          ]),
      }),
      (error) => {
        assert.equal(error.kind, kind);
        assert.doesNotMatch(`${error.message} ${error.stack}`, /me@example\.com|token/);
        return true;
      },
    );
  }
});

// BOT-81: Discord source coverage with a sanitized CLI fixture and no network.
const discordFixture = () =>
  JSON.parse(readFileSync(new URL("./fixtures/discord-read.json", import.meta.url), "utf8"));
const guildSource = {
  ...source,
  channelId: "1100000000000000001",
  guildId: "1000000000000000001",
};
const noNetwork = (t) =>
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Discord source must not use the network");
  });

test("Discord fixture message converts into a bounded bridge event", async (t) => {
  const fetchMock = noNetwork(t);
  const page = await readSource(guildSource, "1300000000000000001", {
    run: async () => discordFixture(),
  });
  assert.equal(page.cursor, "1300000000000000003");
  assert.deepEqual(page.events[0], {
    id: "1300000000000000002",
    channelId: guildSource.channelId,
    authorId: "1200000000000000001",
    author: "Example Person",
    bot: false,
    text: "Deploy finished on staging",
    at: "2026-12-09T08:00:00.000Z",
    url: "https://discord.com/channels/1000000000000000001/1100000000000000001/1300000000000000002",
    attachments: [{ filename: "build.log" }],
  });
  assert.deepEqual(
    page.events.filter((event) => matches(guildSource, event)).map((event) => event.id),
    ["1300000000000000002"],
  );
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("Discord dedupes by message id within a page and across re-reads", () => {
  const fixture = discordFixture();
  const duplicated = { messages: [...fixture.messages, ...discordFixture().messages] };
  const first = discordPage(guildSource, "1300000000000000001", duplicated);
  assert.deepEqual(
    first.events.map((event) => event.id),
    ["1300000000000000002", "1300000000000000003"],
  );
  const again = discordPage(guildSource, first.cursor, discordFixture());
  assert.equal(again.cursor, first.cursor);
  assert.deepEqual(again.events, []);
});

test("Discord CLI credential failure does not expose or log the token", async (t) => {
  const fakeToken = "fake-discord-token.NOT-REAL.0000";
  const directory = mkdtempSync(join(tmpdir(), "agent-events-discord-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cliPath = join(directory, "discord.mjs");
  writeFileSync(
    cliPath,
    `console.log(${JSON.stringify(`{"error":"401 Unauthorized ${fakeToken}"`)});\n` +
      `console.error(${JSON.stringify(`Invalid token ${fakeToken}`)});\nprocess.exit(2);\n`,
  );
  const fetchMock = noNetwork(t);
  const logged = [];
  for (const method of ["log", "error", "warn", "info", "debug"])
    t.mock.method(console, method, (...args) => logged.push(args.join(" ")));
  const failure = await readSource(
    validateSource({ ...guildSource, cliPath }),
    "1300000000000000001",
  ).then(
    () => assert.fail("expected the source to fail"),
    (error) => error,
  );
  assert.equal(
    failure.message,
    "Source read failed; verify its local credentials and configuration",
  );
  assert.equal(failure.exitCode, 2);
  for (const text of [failure.message, String(failure.stack), JSON.stringify(failure), ...logged])
    assert.equal(text.includes(fakeToken), false);
  assert.equal(fetchMock.mock.callCount(), 0);
});
