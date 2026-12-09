/**
 * The one gate for external inbound traffic (BOT-07, BOT-49): the `/mcp/external` route and
 * the push pipeline both run only on a loopback-only server without a `publicUrl`.
 */
import type { ServerConfigShape } from "../config.ts";
import { isLoopbackHost } from "../startupAccess.ts";

export const isExternalInboundEnabled = (
  config: Pick<ServerConfigShape, "host" | "publicUrl">,
): boolean => isLoopbackHost(config.host) && config.publicUrl === undefined;
