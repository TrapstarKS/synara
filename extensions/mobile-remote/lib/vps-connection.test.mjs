import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import { adminAddress } from "./admin.mjs";
import {
  parseVpsConnection,
  readVpsConnection,
  validateVpsConnection,
  writeVpsConnection,
  writeVpsSshFiles,
} from "./vps-connection.mjs";
import { sshFixture } from "./vps-ssh-fixture.mjs";

const configuration = {
  version: 1,
  publicOrigin: "https://macbook.synara.traphub.xyz",
  tunnelUrl: "https://synara.traphub.xyz/tunnel",
  fingerprint: Buffer.alloc(32, 4).toString("base64"),
  auth: `macbook:${"s".repeat(43)}`,
  reversePort: 62001,
};

function fixture(t) {
  const directory = createPrivateFixtureDirectory("synara-vps-config-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("VPS configuration round trips privately and missing configuration is optional", (t) => {
  const directory = fixture(t);
  assert.equal(readVpsConnection(directory), null);
  assert.deepEqual(writeVpsConnection(directory, configuration), configuration);
  assert.deepEqual(readVpsConnection(directory), configuration);
  if (process.platform !== "win32") {
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(statSync(join(directory, "vps-connection.json")).mode & 0o777, 0o600);
  }
});

test("VPS configuration enforces HTTPS, full fingerprints, bounded ports and credential shape", () => {
  for (const override of [
    { version: 2 },
    { publicOrigin: "http://macbook.example.com" },
    { publicOrigin: "https://user:password@macbook.example.com" },
    { publicOrigin: "https://macbook.example.com/path" },
    { tunnelUrl: "ws://example.com/tunnel" },
    { tunnelUrl: "https://example.com/tunnel?secret=x" },
    { fingerprint: "partial" },
    { fingerprint: "a".repeat(43) + "=" },
    { auth: "host:short" },
    { reversePort: 0 },
    { reversePort: 1023 },
    { reversePort: 65536 },
    { reversePort: "62001" },
    { reverseHost: "0.0.0.0" },
  ])
    assert.throws(() => validateVpsConnection({ ...configuration, ...override }));
  assert.doesNotThrow(() => validateVpsConnection({ ...configuration, reversePort: 65535 }));
  assert.throws(
    () => parseVpsConnection('{"auth":"secret-value"'),
    (error) => !error.message.includes("secret-value"),
  );
  assert.throws(() => parseVpsConnection(" ".repeat(16385)), /too large/);
});

test("SSH imports validate the exact host, user, unencrypted PEM and pinned ed25519 key", () => {
  const input = { ...configuration, ssh: sshFixture };
  assert.deepEqual(validateVpsConnection(input), input);
  for (const override of [
    { host: "vps.example.test;command" },
    { host: "user@vps.example.test" },
    { port: 0 },
    { port: 65536 },
    { port: "22" },
    { user: "root\ncommand" },
    { user: "-option" },
    { privateKey: "not a key" },
    { privateKey: "x".repeat(8193) },
    { privateKey: sshFixture.privateKey.replace("OPENSSH", "RSA") },
    { hostKey: sshFixture.hostKey + "\nother-host other-key" },
    { hostKey: "ssh-ed25519 AAAA" },
    { hostKey: sshFixture.hostKey.replace("ssh-ed25519", "ssh-rsa") },
    { proxyCommand: "anything" },
  ])
    assert.throws(() => validateVpsConnection({ ...input, ssh: { ...sshFixture, ...override } }));
  assert.throws(() => validateVpsConnection({ ...input, ssh: null }));
  assert.throws(() => validateVpsConnection({ ...input, ssh: {} }));
  assert.equal(
    validateVpsConnection({
      ...input,
      ssh: { ...sshFixture, privateKey: sshFixture.privateKey.replaceAll("\n", "\r\n") },
    }).ssh.privateKey,
    sshFixture.privateKey,
  );
});

test("SSH files are written privately and pin both default and non-default port hostnames", (t) => {
  const directory = fixture(t);
  const input = { ...configuration, ssh: sshFixture };
  writeVpsConnection(directory, input);
  assert.deepEqual(readVpsConnection(directory), input);
  const files = writeVpsSshFiles(directory, input);
  assert.equal(readFileSync(files.privateKey, "utf8"), sshFixture.privateKey);
  assert.equal(
    readFileSync(files.knownHosts, "utf8"),
    `${sshFixture.host} ${sshFixture.hostKey}\n`,
  );
  writeVpsSshFiles(directory, { ...input, ssh: { ...sshFixture, port: 2222 } });
  assert.equal(
    readFileSync(files.knownHosts, "utf8"),
    `[${sshFixture.host}]:2222 ${sshFixture.hostKey}\n`,
  );
  if (process.platform !== "win32") {
    for (const path of Object.values(files)) assert.equal(statSync(path).mode & 0o777, 0o600);
    chmodSync(files.privateKey, 0o644);
    assert.throws(() => writeVpsSshFiles(directory, input), /private/);
    chmodSync(files.privateKey, 0o600);
    rmSync(files.knownHosts);
    symlinkSync(files.privateKey, files.knownHosts);
    assert.throws(() => writeVpsSshFiles(directory, input), /regular file/);
  }
});

test(
  "VPS configuration refuses symlinks and files readable by another user",
  { skip: process.platform === "win32" },
  (t) => {
    const directory = fixture(t);
    const path = join(directory, "vps-connection.json");
    writeVpsConnection(directory, configuration);
    chmodSync(path, 0o644);
    assert.throws(() => readVpsConnection(directory), /private/);
    chmodSync(path, 0o600);
    rmSync(path);
    const target = join(directory, "target.json");
    writeFileSync(target, JSON.stringify(configuration), { mode: 0o600 });
    symlinkSync(target, path);
    assert.throws(() => readVpsConnection(directory), /regular file/);
    assert.throws(() => writeVpsConnection(directory, configuration), /regular file/);
  },
);

test("CLI imports from stdin and reports status without emitting credentials", (t) => {
  const directory = fixture(t);
  const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
  const run = (args, input) =>
    spawnSync(process.execPath, [cli, ...args], {
      input,
      encoding: "utf8",
      env: { ...process.env, SYNARA_MOBILE_HOME: directory },
    });
  const imported = run(["vps-import", "-"], JSON.stringify(configuration));
  assert.equal(imported.status, 0, imported.stderr);
  assert.ok(!`${imported.stdout}${imported.stderr}`.includes(configuration.auth));
  assert.equal(existsSync(join(directory, "vps-connection.json")), true);
  const status = run(["vps-status"]);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout), {
    configured: true,
    publicOrigin: configuration.publicOrigin,
    hubOrigin: "https://synara.traphub.xyz",
    reversePort: 62001,
  });
  const rejected = run(["vps-import", "-"], '{"auth":"secret-to-hide"');
  assert.equal(rejected.status, 1);
  assert.ok(!`${rejected.stdout}${rejected.stderr}`.includes("secret-to-hide"));
  assert.deepEqual(
    JSON.parse(readFileSync(join(directory, "vps-connection.json"), "utf8")),
    configuration,
  );
});

test("CLI peer-add reads a private pairing link from stdin without echoing it", async (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, "state.json"), JSON.stringify({ adminToken: "test-admin-token" }), {
    mode: 0o600,
  });
  const link = "https://macbook.synara.traphub.xyz/mobile#pair=private-pairing-token";
  let received;
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      received = JSON.parse(body);
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({ id: "macbook", name: received.name, origin: configuration.publicOrigin }),
      );
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(adminAddress(directory), resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../cli.mjs", import.meta.url)), "peer-add", "MacBook", "-"],
    {
      env: { ...process.env, SYNARA_MOBILE_HOME: directory },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  child.stdin.end(link + "\n");
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(code, 0, output);
  assert.deepEqual(received, { name: "MacBook", link });
  assert.ok(!output.includes("private-pairing-token"));
});
