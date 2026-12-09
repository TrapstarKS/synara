// Small fetch helpers shared by the paid decision adapters (Jev, OpenAI). The
// body of a resolver response is untrusted: it is read with a byte cap and is
// never logged, audited or returned verbatim.

export type DecisionFetch = (url: string, init: RequestInit) => Promise<Response>;

export class ResponseTooLargeError extends Error {
  constructor() {
    super("Resolver response is too large.");
  }
}

/** Reads the body as UTF-8, refusing anything over `maxBytes`. */
export const readCappedText = async (response: Response, maxBytes: number): Promise<string> => {
  const declared = Number(response.headers.get("content-length"));
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError();
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
};

/** Parses JSON, or returns undefined for anything that is not JSON. */
export const parseJsonOrUndefined = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** One signal for the adapter deadline and the caller's cancellation. */
export const deadlineSignal = (timeoutMs: number, signal: AbortSignal | undefined): AbortSignal =>
  signal
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
    : AbortSignal.timeout(timeoutMs);

/** `Retry-After` as milliseconds (seconds or an HTTP date); undefined when absent or bad. */
export const retryAfterMs = (response: Response, now: number): number | undefined => {
  const header = response.headers.get("retry-after");
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(at - now, 0) : undefined;
};

/** USD per million tokens to nano-USD, rounded up so a cost is never under-recorded. */
export const tokensCostNanoUsd = (tokens: number, usdPerMillionTokens: number): number =>
  Math.ceil(tokens * usdPerMillionTokens * 1_000);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const nonNegativeInt = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
