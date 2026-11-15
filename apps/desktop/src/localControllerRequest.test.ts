import { describe, expect, it, vi } from "vitest";
import { createLocalControllerRequest } from "./localControllerRequest";

const origin = "http://127.0.0.1:47511";
const bootstrapCredential = "test-bootstrap";
const expiresAt = "2099-01-01T00:00:00.000Z";

describe("local controller requests", () => {
  it("exchanges the bootstrap secret once and uses only the session bearer for API requests", async () => {
    const controller = { origin, bootstrapCredential, identity: {} };
    let issued = 0;
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/bootstrap/bearer") {
        expect(init?.headers).toEqual({ "Content-Type": "application/json" });
        expect(JSON.parse(String(init?.body))).toEqual({ credential: bootstrapCredential });
        issued++;
        return Response.json({ role: "owner", sessionToken: "session-1", expiresAt });
      }
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer session-1");
      return Response.json({ ok: true });
    });
    const request = createLocalControllerRequest({ controller: () => controller, fetch: fetcher });
    await Promise.all([
      request("/api/mcp/external/integrations"),
      request("/api/mcp/external/integrations"),
    ]);
    await request("/api/mcp/external/pair", { credential: "test-scoped-integration" });
    expect(issued).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("refreshes a rejected session once and retries the same request body", async () => {
    const controller = { origin, bootstrapCredential, identity: {} };
    let issued = 0;
    const bodies: unknown[] = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/auth/bootstrap/bearer")
        return Response.json({ role: "owner", sessionToken: `session-${++issued}`, expiresAt });
      bodies.push(JSON.parse(String(init?.body)));
      return new Headers(init?.headers).get("Authorization") === "Bearer session-1"
        ? new Response(null, { status: 401 })
        : Response.json({ ok: true });
    });
    const request = createLocalControllerRequest({ controller: () => controller, fetch: fetcher });
    await expect(request("/api/mcp/external/pair", { value: 1 })).resolves.toEqual({ ok: true });
    expect(issued).toBe(2);
    expect(bodies).toEqual([{ value: 1 }, { value: 1 }]);
  });

  it("does not keep retrying a rejected session", async () => {
    const controller = { origin, bootstrapCredential, identity: {} };
    const fetcher = vi.fn(async (input: string | URL | Request) =>
      new URL(String(input)).pathname === "/api/auth/bootstrap/bearer"
        ? Response.json({ role: "owner", sessionToken: "rejected", expiresAt })
        : new Response(null, { status: 401 }),
    );
    const request = createLocalControllerRequest({ controller: () => controller, fetch: fetcher });
    await expect(request("/api/mcp/external/integrations")).rejects.toThrow("(401)");
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("does not carry an owner session across a backend restart", async () => {
    let controller = { origin, bootstrapCredential, identity: {} };
    let issued = 0;
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/auth/bootstrap/bearer")
        return Response.json({ role: "owner", sessionToken: `session-${++issued}`, expiresAt });
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer session-${issued}`);
      return Response.json({ ok: true });
    });
    const request = createLocalControllerRequest({ controller: () => controller, fetch: fetcher });
    await request("/api/mcp/external/integrations");
    controller = { ...controller, identity: {} };
    await request("/api/mcp/external/integrations");
    expect(issued).toBe(2);
  });

  it("discards an in-flight exchange from an old backend", async () => {
    let controller = { origin, bootstrapCredential, identity: {} };
    let finish!: (response: Response) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const request = createLocalControllerRequest({ controller: () => controller, fetch: fetcher });
    const pending = request("/api/mcp/external/integrations");
    controller = { ...controller, identity: {} };
    finish(Response.json({ role: "owner", sessionToken: "old-session", expiresAt }));
    await expect(pending).rejects.toThrow("restarted");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects non-owner and malformed bootstrap responses", async () => {
    const controller = { origin, bootstrapCredential, identity: {} };
    for (const value of [
      { role: "client", sessionToken: "session", expiresAt },
      { role: "owner", expiresAt },
      { role: "owner", sessionToken: "session", expiresAt: "invalid" },
    ]) {
      const fetcher = vi.fn(async () => Response.json(value));
      const request = createLocalControllerRequest({
        controller: () => controller,
        fetch: fetcher,
      });
      await expect(request("/api/mcp/external/integrations")).rejects.toThrow(
        "owner authentication",
      );
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
});
