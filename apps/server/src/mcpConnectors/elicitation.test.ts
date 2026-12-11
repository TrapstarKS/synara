import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isElicitationResponse,
  McpElicitationBridge,
  McpElicitationStream,
  needsConnectorInput,
} from "./elicitation.ts";

afterEach(() => {
  vi.useRealTimers();
});

const decode = (chunk: Uint8Array) => new TextDecoder().decode(chunk);

describe("McpElicitationStream", () => {
  it("only lets the asking session answer, then ends after the result", async () => {
    const bridge = new McpElicitationBridge();
    const stream = new McpElicitationStream(bridge, "owner-a", () => "1");
    const chunks = stream.chunks();
    const answer = stream.elicit({ message: "Allow?", requestedSchema: {} });
    await stream.opened;
    expect(decode((await chunks.next()).value!)).toContain('"method":"elicitation/create"');

    expect(bridge.resolve("owner-b", { id: "synara-elicit-1", result: { action: "accept" } })).toBe(
      false,
    );
    expect(bridge.resolve("owner-a", { id: "synara-elicit-1", result: { action: "accept" } })).toBe(
      true,
    );
    await expect(answer).resolves.toEqual({ action: "accept" });

    stream.finish({ status: 200, sessionId: null, body: { kind: "json", value: { id: 5 } } });
    expect(decode((await chunks.next()).value!)).toBe('data: {"id":5}\n\n');
    expect((await chunks.next()).done).toBe(true);
    expect(bridge.size).toBe(0);
  });

  it("cancels unanswered questions when the client goes away or time runs out", async () => {
    vi.useFakeTimers();
    const bridge = new McpElicitationBridge();
    const closed = new McpElicitationStream(bridge, "owner", () => "a");
    const pending = closed.elicit({ message: "m", requestedSchema: {} });
    closed.close();
    await expect(pending).resolves.toEqual({ action: "cancel" });

    const timed = new McpElicitationStream(bridge, "owner", () => "b", 1_000);
    const late = timed.elicit({ message: "m", requestedSchema: {} });
    vi.advanceTimersByTime(1_000);
    await expect(late).resolves.toEqual({ action: "cancel" });
    timed.close();
    expect(bridge.size).toBe(0);
  });
});

describe("connector input detection", () => {
  it("recognises the missing-capability error and Synara's own response ids", () => {
    expect(
      needsConnectorInput({
        status: 400,
        sessionId: null,
        body: {
          kind: "json",
          value: { error: { code: -32021, data: { requiredCapabilities: { elicitation: {} } } } },
        },
      }),
    ).toBe(true);
    expect(
      needsConnectorInput({
        status: 400,
        sessionId: null,
        body: { kind: "json", value: { error: { code: -32021 } } },
      }),
    ).toBe(false);
    expect(isElicitationResponse({ jsonrpc: "2.0", id: "synara-elicit-x", result: {} })).toBe(true);
    expect(isElicitationResponse({ jsonrpc: "2.0", id: 3, result: {} })).toBe(false);
    expect(isElicitationResponse({ id: "synara-elicit-x", method: "ping" })).toBe(false);
  });
});
