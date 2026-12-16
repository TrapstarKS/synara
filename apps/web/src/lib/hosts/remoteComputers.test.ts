import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchRemoteComputers,
  readRemoteComputerDirectory,
  remoteComputerUrl,
} from "./remoteComputers";

afterEach(() => vi.unstubAllGlobals());

describe("remote computer directory", () => {
  it("keeps only the selected identity and public computer metadata", () => {
    expect(
      readRemoteComputerDirectory({
        host: "mac",
        publicKey: "not-renderer-metadata",
        preferences: { token: "not-renderer-metadata" },
        hosts: [
          { id: "mac", name: "Work Mac", online: true, os: "macOS", token: "private" },
          { id: "pc", name: "Home PC", online: false },
        ],
      }),
    ).toEqual({
      host: "mac",
      hosts: [
        { id: "mac", name: "Work Mac", online: true, os: "macOS" },
        { id: "pc", name: "Home PC", online: false },
      ],
    });
  });

  it.each([
    null,
    { host: "mac", hosts: [{ id: "mac", name: "Mac", online: "yes" }] },
    { host: "mac", hosts: [{ id: "", name: "Mac", online: true }] },
    { host: "mac", hosts: [{ id: "mac", name: "Mac", online: true, os: 4 }] },
    {
      host: "mac",
      hosts: [
        { id: "mac", name: "Mac", online: true },
        { id: "mac", name: "Duplicate", online: true },
      ],
    },
  ])("rejects malformed metadata: %j", (status) => {
    expect(() => readRemoteComputerDirectory(status)).toThrow("Invalid computer directory.");
  });

  it("supports an unselected empty hub", () => {
    expect(readRemoteComputerDirectory({ host: null, hosts: [] })).toEqual({
      host: null,
      hosts: [],
    });
  });

  it("loads current metadata from the authenticated same origin without caching", async () => {
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ host: "local", hosts: [] }),
    });
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await expect(fetchRemoteComputers(signal)).resolves.toEqual({ host: "local", hosts: [] });
    expect(fetch).toHaveBeenCalledWith("/mobile/api/status", {
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
  });

  it("rejects an unauthenticated or failed status response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    await expect(fetchRemoteComputers()).rejects.toThrow("Could not load computers.");
  });

  it("opens only the chosen computer root without leaking the previous route", () => {
    expect(remoteComputerUrl("pc /?#")).toBe("/mobile/host/pc%20%2F%3F%23?to=/");
  });
  it("keeps a computer switch inside the installed Mates app", () => {
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector === 'link[rel="manifest"][href="/mates/manifest.webmanifest"]' ? {} : null,
    });
    expect(remoteComputerUrl("pc /?#")).toBe("/mates/host/pc%20%2F%3F%23?to=/mates");
  });
});
