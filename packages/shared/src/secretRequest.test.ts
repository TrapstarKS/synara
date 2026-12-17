import {
  SECRET_REQUEST_VALUE_MAX_BYTES,
  SecretRequestFulfillInput,
  SecretRequestId,
  ThreadId,
  type SecretRequest,
} from "@synara/contracts";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { generatePairingKeyPair } from "./hostSecrets";
import { openSecretRequestValue, sealSecretRequestValue } from "./secretRequest";

const request: SecretRequest = {
  threadId: ThreadId.makeUnsafe("host-thread"),
  id: SecretRequestId.makeUnsafe("request"),
  label: "API key",
  reason: "Deploy",
  status: "pending",
  expiresAt: "2026-12-16T18:30:00.000Z",
};

it("round-trips the exact value through the RPC wire schema, including the full byte budget", async () => {
  const pair = await generatePairingKeyPair();
  const peer = { ...request, recipientPublicJwk: pair.publicJwk };
  for (const value of ["\uFEFF  fixture 🔑 ", "\u0001".repeat(SECRET_REQUEST_VALUE_MAX_BYTES)]) {
    const sealed = await sealSecretRequestValue(peer, value);
    const payload = Schema.decodeUnknownSync(SecretRequestFulfillInput)({
      id: request.id,
      value: sealed,
      delivery: "file",
    });
    if (typeof payload.value === "string") throw new Error("Expected a sealed value");
    expect(await openSecretRequestValue(request, payload.value, pair.privateKey)).toBe(value);
  }
});

it("rejects modified prompts, replay against another request, and a different host key", async () => {
  const pair = await generatePairingKeyPair();
  const peer = { ...request, recipientPublicJwk: pair.publicJwk };
  const sealed = await sealSecretRequestValue(peer, "test-only");
  for (const change of [
    { id: SecretRequestId.makeUnsafe("new-request") },
    { reason: "Other purpose" },
    { target: "github" as const },
    { expiresAt: "2026-12-16T19:30:00.000Z" },
  ]) {
    await expect(
      openSecretRequestValue({ ...request, ...change }, sealed, pair.privateKey),
    ).rejects.toThrow();
  }
  const other = await generatePairingKeyPair();
  await expect(openSecretRequestValue(request, sealed, other.privateKey)).rejects.toThrow();
});
