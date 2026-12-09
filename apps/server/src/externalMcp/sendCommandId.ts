import { createHash } from "node:crypto";

/**
 * The digest behind a `synara_send_message` command's ids. It is derived from the
 * integration and its requestId so a lost-response retry maps to the same command,
 * and so the Bots screen (BOT-63) can map an audited send back to its thread receipt.
 */
export function externalSendDigest(integrationId: string, requestId: string): string {
  return createHash("sha256").update(`${integrationId}\0${requestId}`).digest("hex");
}

export function externalSendCommandId(integrationId: string, requestId: string): string {
  return `external:${externalSendDigest(integrationId, requestId)}:send`;
}
