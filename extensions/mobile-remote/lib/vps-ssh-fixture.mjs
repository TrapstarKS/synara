import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicBytes = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
const seed = privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32);
const word = (value) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};
const field = (value) => {
  const bytes = Buffer.from(value);
  return Buffer.concat([word(bytes.length), bytes]);
};
const publicBlob = Buffer.concat([field("ssh-ed25519"), field(publicBytes)]);
const privateBlob = Buffer.concat([
  word(1),
  word(1),
  field("ssh-ed25519"),
  field(publicBytes),
  field(Buffer.concat([seed, publicBytes])),
  field("disposable-test-key"),
]);
const padding = Buffer.from(
  Array.from({ length: 8 - (privateBlob.length % 8) }, (_, index) => index + 1),
);
const container = Buffer.concat([
  Buffer.from("openssh-key-v1\0"),
  field("none"),
  field("none"),
  field(""),
  word(1),
  field(publicBlob),
  field(Buffer.concat([privateBlob, padding])),
]);

export const sshFixture = {
  host: "vps.example.test",
  port: 22,
  user: "synara-test",
  privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${container
    .toString("base64")
    .match(/.{1,70}/g)
    .join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
  hostKey: `ssh-ed25519 ${publicBlob.toString("base64")}`,
};
