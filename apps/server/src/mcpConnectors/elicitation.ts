// FILE: elicitation.ts
// Purpose: Lets a connector ask the user for input mid tool call. Stateless servers
//   (Google Workspace) answer `tools/call` with an MRTR `input_required` result; Synara
//   relays each form request to the provider session as a standard
//   `elicitation/create` over SSE, then retries upstream with the answers.
// Layer: Connectors runtime (promise-based, no Effect)
// Exports: needsConnectorInput, inputRequiredOf, nativeToolCallParams, McpElicitationBridge,
//   McpElicitationStream, constants

import type { McpConnectorProxyResult } from "./proxy.ts";

/** MRTR (multi round-trip requests) is only spoken in stateless protocol mode. */
export const MCP_STATELESS_PROTOCOL_VERSION = "2026-07-28";
export const MCP_ELICITATION_ID_PREFIX = "synara-elicit-";
/** A confirmation card can sit unanswered for a while; give up after this. */
export const MCP_ELICITATION_TIMEOUT_MS = 15 * 60_000;
/** Each round must make progress; a server asking forever is cut off. */
export const MCP_MAX_INPUT_ROUNDS = 4;
/** Keeps idle proxies and the client's fetch from closing a waiting stream. */
export const MCP_ELICITATION_KEEPALIVE_MS = 15_000;
// JSON-RPC code stateless Google servers use for "declare elicitation first".
const MISSING_CLIENT_CAPABILITY = -32021;

export interface McpElicitResult {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: Record<string, unknown>;
}
export type McpElicit = (params: Record<string, unknown>) => Promise<McpElicitResult>;

export interface McpInputRequired {
  readonly inputRequests: Record<string, unknown>;
  readonly requestState: string | undefined;
  /** Display hint some servers send, e.g. `{ title: "Use this data?" }`. */
  readonly title: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonBody(result: McpConnectorProxyResult): Record<string, unknown> | undefined {
  return result.body.kind === "json" && isRecord(result.body.value) ? result.body.value : undefined;
}

/** True when the upstream wants user input the client could provide. */
export function needsConnectorInput(result: McpConnectorProxyResult): boolean {
  const body = jsonBody(result);
  if (!body) return false;
  const error = body.error;
  if (isRecord(error) && error.code === MISSING_CLIENT_CAPABILITY) {
    const required = isRecord(error.data) ? error.data.requiredCapabilities : undefined;
    return isRecord(required) && "elicitation" in required;
  }
  return inputRequiredOf(result) !== null;
}

export function inputRequiredOf(result: McpConnectorProxyResult): McpInputRequired | null {
  const body = jsonBody(result);
  const value = body?.result;
  if (!isRecord(value) || value.resultType !== "input_required") return null;
  const meta = isRecord(value._meta) ? value._meta : {};
  return {
    inputRequests: isRecord(value.inputRequests) ? value.inputRequests : {},
    requestState: typeof value.requestState === "string" ? value.requestState : undefined,
    title: typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : undefined,
  };
}

/**
 * Form elicitations only; anything else (sampling, roots, URL mode) is unsupported.
 * The display hint names the connector on the provider's confirmation card.
 */
export function formElicitationParams(
  request: unknown,
  display: { readonly displayName: string; readonly title?: string | undefined },
): Record<string, unknown> | null {
  if (!isRecord(request) || request.method !== "elicitation/create") return null;
  const params = request.params;
  if (!isRecord(params) || !isRecord(params.requestedSchema)) return null;
  if (params.mode !== undefined && params.mode !== "form") return null;
  const meta = isRecord(params._meta) ? params._meta : {};
  return {
    ...params,
    mode: "form",
    _meta: {
      ...meta,
      "anthropic/permissionDisplay": {
        displayName: display.displayName,
        ...(display.title ? { title: display.title } : {}),
      },
    },
  };
}

/** Stateless requests carry the client's identity and capabilities in `_meta`. */
export function nativeToolCallParams(
  params: Record<string, unknown>,
  clientVersion: string,
  round?: {
    readonly inputResponses: Record<string, McpElicitResult>;
    readonly requestState?: string;
  },
): Record<string, unknown> {
  const { inputResponses: _inputs, requestState: _state, ...rest } = params;
  const meta = isRecord(params._meta) ? params._meta : {};
  return {
    ...rest,
    _meta: {
      ...meta,
      "io.modelcontextprotocol/protocolVersion": MCP_STATELESS_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "Synara", version: clientVersion },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    },
    ...(round ? { inputResponses: round.inputResponses } : {}),
    ...(round?.requestState !== undefined ? { requestState: round.requestState } : {}),
  };
}

/** The final MRTR result is a plain tool result; drop the stateless-only marker. */
export function withoutResultType(result: McpConnectorProxyResult): McpConnectorProxyResult {
  const body = jsonBody(result);
  if (!body || !isRecord(body.result) || !("resultType" in body.result)) return result;
  const { resultType: _resultType, ...rest } = body.result;
  return { ...result, body: { kind: "json", value: { ...body, result: rest } } };
}

/** JSON-RPC response (not a request) whose id Synara issued. */
export function isElicitationResponse(
  body: unknown,
): body is { readonly id: string; readonly result?: unknown; readonly error?: unknown } {
  return (
    isRecord(body) &&
    !("method" in body) &&
    typeof body.id === "string" &&
    body.id.startsWith(MCP_ELICITATION_ID_PREFIX) &&
    ("result" in body || "error" in body)
  );
}

function elicitResultOf(message: { readonly result?: unknown }): McpElicitResult {
  const result = message.result;
  if (!isRecord(result)) return { action: "cancel" };
  const action = result.action;
  if (action !== "accept" && action !== "decline" && action !== "cancel") {
    return { action: "cancel" };
  }
  return action === "accept" && isRecord(result.content)
    ? { action, content: result.content }
    : { action };
}

interface PendingAnswer {
  readonly owner: string;
  readonly settle: (answer: McpElicitResult) => void;
}

/** Answers arrive as separate POSTs; only the session that was asked may answer. */
export class McpElicitationBridge {
  private readonly pending = new Map<string, PendingAnswer>();

  register(id: string, entry: PendingAnswer): void {
    this.pending.set(id, entry);
  }

  forget(id: string): void {
    this.pending.delete(id);
  }

  /** False when the id is unknown or belongs to another session. */
  resolve(owner: string, message: { readonly id: string; readonly result?: unknown }): boolean {
    const entry = this.pending.get(message.id);
    if (!entry || entry.owner !== owner) return false;
    this.pending.delete(message.id);
    entry.settle(elicitResultOf(message));
    return true;
  }

  get size(): number {
    return this.pending.size;
  }
}

const encoder = new TextEncoder();
const sseFrame = (message: unknown) => encoder.encode(`data: ${JSON.stringify(message)}\n\n`);

/**
 * One tool call's answer channel. It stays a plain JSON exchange until the
 * first elicitation, then becomes an SSE stream: elicitation requests first,
 * the tool result last.
 */
export class McpElicitationStream {
  private readonly frames: Uint8Array[] = [];
  private wake: (() => void) | undefined;
  private done = false;
  private readonly asked = new Set<string>();
  private markOpened!: () => void;
  private keepalive: ReturnType<typeof setInterval> | undefined;
  /** Settles when the first elicitation is sent, i.e. the response must stream. */
  readonly opened = new Promise<void>((resolve) => {
    this.markOpened = resolve;
  });

  constructor(
    private readonly bridge: McpElicitationBridge,
    private readonly owner: string,
    private readonly newId: () => string,
    private readonly timeoutMs = MCP_ELICITATION_TIMEOUT_MS,
  ) {}

  readonly elicit: McpElicit = (params) => {
    if (this.done) return Promise.resolve({ action: "cancel" });
    const id = `${MCP_ELICITATION_ID_PREFIX}${this.newId()}`;
    return new Promise<McpElicitResult>((resolve) => {
      const timer = setTimeout(() => {
        this.bridge.forget(id);
        this.asked.delete(id);
        resolve({ action: "cancel" });
      }, this.timeoutMs);
      this.asked.add(id);
      this.bridge.register(id, {
        owner: this.owner,
        settle: (answer) => {
          clearTimeout(timer);
          this.asked.delete(id);
          resolve(answer);
        },
      });
      this.push(sseFrame({ jsonrpc: "2.0", id, method: "elicitation/create", params }));
      this.markOpened();
      this.keepalive ??= setInterval(
        () => this.push(encoder.encode(": keepalive\n\n")),
        MCP_ELICITATION_KEEPALIVE_MS,
      );
    });
  };

  /** Sends the tool result (or error) and ends the stream. */
  finish(result: McpConnectorProxyResult): void {
    if (this.done) return;
    if (result.body.kind === "json") this.push(sseFrame(result.body.value));
    this.close();
  }

  /** Client gone or result sent: cancel unanswered questions and end iteration. */
  close(): void {
    if (this.done) return;
    this.done = true;
    if (this.keepalive) clearInterval(this.keepalive);
    for (const id of this.asked) {
      this.bridge.resolve(this.owner, { id, result: { action: "cancel" } });
    }
    this.wake?.();
  }

  async *chunks(): AsyncGenerator<Uint8Array> {
    try {
      while (true) {
        const next = this.frames.shift();
        if (next) {
          yield next;
          continue;
        }
        if (this.done) return;
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = undefined;
      }
    } finally {
      this.close();
    }
  }

  private push(frame: Uint8Array): void {
    if (this.done) return;
    this.frames.push(frame);
    this.wake?.();
  }
}
