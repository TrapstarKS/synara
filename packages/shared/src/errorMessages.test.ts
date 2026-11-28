import { describe, expect, it } from "vitest";

import {
  APPROVAL_ALREADY_ANSWERED_INVARIANT_MARKER,
  collectErrorMessages,
  describeErrorMessage,
  PERMISSION_DENIED_ERROR_GUIDANCE,
  REQUEST_TOO_LARGE_ERROR_MESSAGE,
  sanitizeUserFacingErrorMessage,
  withProviderFailureGuidance,
} from "./errorMessages";

describe("errorMessages", () => {
  it("keeps the provider error reason without multiline or inline stack frames", () => {
    expect(
      sanitizeUserFacingErrorMessage(
        "Error: quota exceeded\n    at send (/app/send.ts:2:1)",
        "fallback",
      ),
    ).toBe("Error: quota exceeded");
    expect(
      sanitizeUserFacingErrorMessage("Connection refused at file:///app/send.ts:2:1", "fallback"),
    ).toBe("Connection refused");
    expect(
      sanitizeUserFacingErrorMessage("Request failed at send (/app/send.ts:2:1)", "fallback"),
    ).toBe("Request failed");
    expect(
      sanitizeUserFacingErrorMessage(
        "Request failed at async send (C:\\app\\send.ts:2:1)",
        "fallback",
      ),
    ).toBe("Request failed");
    expect(sanitizeUserFacingErrorMessage("Rate limit resets at noon", "fallback")).toBe(
      "Rate limit resets at noon",
    );
    expect(sanitizeUserFacingErrorMessage(" \n ", "fallback")).toBe("fallback");
  });
  it("names a 413 and a folder permission denial instead of the raw failure", () => {
    for (const message of [
      'API Error: 413 {"error":{"type":"request_too_large"}}',
      "HTTP 413",
      "unexpected status 413 Payload Too Large: <html>...</html>",
      "<html><head><title>413 Request Entity Too Large</title></head>",
    ]) {
      expect(sanitizeUserFacingErrorMessage(message, "fallback")).toBe(
        REQUEST_TOO_LARGE_ERROR_MESSAGE,
      );
    }
    // A 413 elsewhere in the text is not the request's status.
    expect(withProviderFailureGuidance("Processed 413 files")).toBe("Processed 413 files");

    const denied = "EPERM: operation not permitted, scandir '/Users/me/Documents/app'";
    expect(sanitizeUserFacingErrorMessage(`${denied}\n    at x (/a.js:1:1)`, "fallback")).toBe(
      `${denied} ${PERMISSION_DENIED_ERROR_GUIDANCE}`,
    );
    // Guidance is added once, however many layers sanitize the same text.
    expect(withProviderFailureGuidance(withProviderFailureGuidance(denied))).toBe(
      `${denied} ${PERMISSION_DENIED_ERROR_GUIDANCE}`,
    );
    expect(withProviderFailureGuidance("kill EPERM")).toBe("kill EPERM");
  });

  it("uses Error messages", () => {
    expect(describeErrorMessage(new Error("native binding missing"), "fallback")).toBe(
      "native binding missing",
    );
  });

  it("uses serialized RPC error messages", () => {
    expect(
      describeErrorMessage(
        { _tag: "WsRpcError", message: "Project directory does not exist" },
        "fallback",
      ),
    ).toBe("Project directory does not exist");
  });

  it("includes nested causes without duplicating messages", () => {
    expect(
      describeErrorMessage(
        {
          message: "Failed to load node-pty native module",
          cause: { message: "Cannot find module 'pty.node'" },
        },
        "fallback",
      ),
    ).toBe("Failed to load node-pty native module: Cannot find module 'pty.node'");
  });

  it("avoids cycles in cause chains", () => {
    const error: { message: string; cause?: unknown } = { message: "outer" };
    error.cause = error;

    expect(collectErrorMessages(error)).toEqual(["outer"]);
  });

  it("falls back when no useful message is present", () => {
    expect(describeErrorMessage({ ok: false }, "Failed to open terminal")).toBe(
      "Failed to open terminal",
    );
  });

  it("exposes the stable duplicate-approval invariant marker", () => {
    expect("Approval request 'approval-1' on thread 'thread-1' was already answered.").toContain(
      APPROVAL_ALREADY_ANSWERED_INVARIANT_MARKER,
    );
  });
});
