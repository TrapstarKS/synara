import {
  SecretRequestValue,
  type SecretRequest,
  type SealedSecretRequestValue,
} from "@synara/contracts";
import { Schema } from "effect";
import {
  decodeBase64Url,
  encodeBase64Url,
  generateSyncKey,
  openHostSecret,
  sealHostSecret,
  unwrapSyncKey,
  wrapSyncKey,
} from "./hostSecrets";

// Bind what the sender saw to the temporary request. No account sync key is used.
function requestBinding(request: SecretRequest) {
  return {
    hostId: JSON.stringify(["synara.secretRequest.v2", request.threadId, request.id]),
    ownerUserId: JSON.stringify([
      request.label,
      request.reason,
      request.expiresAt,
      request.target ?? "file",
    ]),
    version: 1,
  };
}

export async function sealSecretRequestValue(
  request: SecretRequest,
  value: string,
): Promise<SealedSecretRequestValue> {
  if (!request.recipientPublicJwk || !Schema.is(SecretRequestValue)(value))
    throw new Error("Cannot protect this secret.");
  const syncKey = await generateSyncKey();
  const key = await wrapSyncKey({ syncKey, recipientPublicJwk: request.recipientPublicJwk });
  // Bound JSON expansion even for an 8 KiB value made entirely of control characters.
  const secret = encodeBase64Url(new TextEncoder().encode(value));
  const envelope = await sealHostSecret({ syncKey, ...requestBinding(request), secret });
  return { threadId: request.threadId, key, envelope };
}

export async function openSecretRequestValue(
  request: SecretRequest,
  sealed: SealedSecretRequestValue,
  recipientPrivateKey: CryptoKey,
) {
  if (sealed.threadId !== request.threadId) throw new Error("Invalid request.");
  const syncKey = await unwrapSyncKey({ wrapped: sealed.key, recipientPrivateKey });
  const encoded = await openHostSecret({
    syncKey,
    ...requestBinding(request),
    envelope: sealed.envelope,
  });
  if (typeof encoded !== "string") throw new Error("Invalid secret.");
  const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    decodeBase64Url(encoded),
  );
  if (!Schema.is(SecretRequestValue)(value)) throw new Error("Invalid secret.");
  return value;
}
