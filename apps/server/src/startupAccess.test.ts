import { describe, expect, it } from "vitest";

import {
  externalMcpLoopbackGateCode,
  formatHostForUrl,
  isLoopbackHost,
  isWildcardHost,
  resolveListeningPort,
} from "./startupAccess";

describe("startupAccess", () => {
  it("detects loopback hosts", () => {
    expect(isLoopbackHost(undefined)).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.50")).toBe(false);
  });

  it("names why loopback-only owner features are off without the URL", () => {
    expect(externalMcpLoopbackGateCode({ host: "127.0.0.1", publicUrl: undefined })).toBeNull();
    expect(externalMcpLoopbackGateCode({ host: undefined, publicUrl: undefined })).toBeNull();
    expect(
      externalMcpLoopbackGateCode({
        host: "127.0.0.1",
        publicUrl: new URL("https://synara.example"),
      }),
    ).toBe("external-mcp-public-url");
    expect(externalMcpLoopbackGateCode({ host: "0.0.0.0", publicUrl: undefined })).toBe(
      "external-mcp-non-loopback",
    );
  });

  it("formats IPv6 hosts for URLs", () => {
    expect(formatHostForUrl("::1")).toBe("[::1]");
    expect(formatHostForUrl("127.0.0.1")).toBe("127.0.0.1");
  });

  it("prefers the actual bound port when an HTTP server address is available", () => {
    expect(resolveListeningPort({ port: 4123 }, 3773)).toBe(4123);
    expect(resolveListeningPort("pipe", 3773)).toBe(3773);
    expect(resolveListeningPort(null, 3773)).toBe(3773);
  });

  it("detects wildcard hosts", () => {
    expect(isWildcardHost("0.0.0.0")).toBe(true);
    expect(isWildcardHost("::")).toBe(true);
    expect(isWildcardHost("127.0.0.1")).toBe(false);
  });
});
