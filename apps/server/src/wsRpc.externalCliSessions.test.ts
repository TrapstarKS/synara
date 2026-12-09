import fs from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";

import { DEFAULT_SERVER_SETTINGS } from "@synara/contracts";
import { Effect, Stream } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { makeExternalCliSessionScanner } from "./provider/externalCliSessions/scanner";
import { CurrentWsSessionRole } from "./wsConnectionSessions";
import {
  type ExternalCliSessionsDeps,
  importExternalCliSession,
  listExternalCliSessions,
  streamExternalCliSessions,
} from "./wsOwnerOnly";
import { updateServerSettingsForSession } from "./wsRpc";

let tempRoot: string;
let claudeRoot: string;

beforeAll(async () => {
  tempRoot = await fs.mkdtemp(nodePath.join(os.tmpdir(), "ws-external-cli-"));
  claudeRoot = nodePath.join(tempRoot, "projects");
  const now = Date.now();
  const path = nodePath.join(claudeRoot, "-home-u-app", "live.jsonl");
  await fs.mkdir(nodePath.dirname(path), { recursive: true });
  await fs.writeFile(
    path,
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(now - 1_000).toISOString(),
      cwd: "/home/u/app",
      message: { content: [{ type: "tool_use" }] },
    }) + "\n",
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

function deps(enabled: boolean): ExternalCliSessionsDeps {
  return {
    isEnabled: Effect.succeed(enabled),
    ownedSessionIds: Effect.succeed(new Set<string>()),
    scanner: makeExternalCliSessionScanner([{ provider: "claudeAgent", path: claudeRoot }]),
  };
}

const as =
  (role: "owner" | "client") =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.runPromise(effect.pipe(Effect.provideService(CurrentWsSessionRole, role)));

function spyFs() {
  return [
    vi.spyOn(fs, "readdir"),
    vi.spyOn(fs, "stat"),
    vi.spyOn(fs, "open"),
    vi.spyOn(fs, "readFile"),
  ];
}

describe("external CLI sessions RPC", () => {
  it("client role refused", async () => {
    const spies = spyFs();
    await expect(as("client")(listExternalCliSessions(deps(true)))).rejects.toThrow(
      "Owner authorization is required",
    );
    await expect(
      as("client")(Stream.runCollect(Stream.take(streamExternalCliSessions(deps(true)), 1))),
    ).rejects.toThrow("Owner authorization is required");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("disabled performs no fs read", async () => {
    const spies = spyFs();
    await expect(as("owner")(listExternalCliSessions(deps(false)))).rejects.toThrow("turned off");
    await expect(
      as("owner")(Stream.runCollect(Stream.take(streamExternalCliSessions(deps(false)), 1))),
    ).rejects.toThrow("turned off");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("lists metadata for the owner when enabled and streams a snapshot first", async () => {
    const [readdir] = spyFs();
    const { sessions } = await as("owner")(listExternalCliSessions(deps(true)));
    // Proves the spies see the scanner's reads, so the refusals above are meaningful.
    expect(readdir).toHaveBeenCalled();
    expect(sessions).toEqual([
      expect.objectContaining({ provider: "claude", state: "working", projectLabel: "app" }),
    ]);
    const [first] = await as("owner")(
      Stream.runCollect(Stream.take(streamExternalCliSessions(deps(true)), 1)),
    );
    expect(first).toEqual({ type: "snapshot", sessions });
  });

  it("import refuses an invalid id and the client role, and resolves a listed id", async () => {
    const importSession = vi.fn(() =>
      Effect.succeed({ projectId: "p", threadId: "t", status: "imported" } as never),
    );
    const enabled = deps(true);
    await expect(
      as("owner")(importExternalCliSession(enabled, "f".repeat(64), importSession)),
    ).rejects.toThrow("no longer listed");
    await expect(
      as("owner")(importExternalCliSession(deps(false), "f".repeat(64), importSession)),
    ).rejects.toThrow("turned off");
    const { sessions } = await as("owner")(listExternalCliSessions(enabled));
    const id = sessions[0]!.id;
    await expect(
      as("client")(importExternalCliSession(enabled, id, importSession)),
    ).rejects.toThrow("Owner authorization is required");
    expect(importSession).not.toHaveBeenCalled();

    await as("owner")(importExternalCliSession(enabled, id, importSession));
    expect(importSession).toHaveBeenCalledWith({ provider: "claude", nativeId: "live" });
  });

  it("only the owner may turn the setting on", async () => {
    const settings = {
      updateSettingsView: vi.fn(() => Effect.succeed(DEFAULT_SERVER_SETTINGS)),
    };
    await expect(
      as("client")(updateServerSettingsForSession({ externalCliSessionsEnabled: true }, settings)),
    ).rejects.toThrow();
    expect(settings.updateSettingsView).not.toHaveBeenCalled();
  });
});
