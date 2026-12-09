import { describe, expect, it } from "vitest";
import { Schema } from "effect";

import {
  ExternalChangesSinceInput,
  ExternalChangesSinceResult,
  ExternalInstructionFileInput,
  ExternalLibraryListInput,
  ExternalLibraryReadInput,
  ExternalMemoryRecallInput,
  ExternalThreadActivityInput,
  ExternalThreadActivityResult,
  ExternalThreadDigestInput,
  ExternalThreadDigestResult,
} from "./externalMcpRead";

const ok = (schema: Schema.Top, value: unknown) =>
  expect(() => Schema.decodeUnknownSync(schema as never)(value)).not.toThrow();
const bad = (schema: Schema.Top, value: unknown) =>
  expect(() => Schema.decodeUnknownSync(schema as never)(value)).toThrow();

const at = "2026-12-08T00:00:00.000Z";
const digest = {
  untrusted: true,
  threadId: "t1",
  projectId: "p1",
  title: "Fix login",
  state: "running",
  blocked: "approval",
  recentTurns: [{ role: "assistant", summary: "done" }],
  lastError: "x".repeat(300),
  originalRequest: "r".repeat(2_000),
  ownerInterventions: [{ kind: "stop", text: "Stop requested", createdAt: at }],
  pendingQuestion: { text: "q".repeat(500), options: ["yes", "no"] },
  updatedAt: at,
};
const activity = {
  untrusted: true,
  threadId: "t1",
  items: [{ kind: "tool", summary: "s".repeat(200), createdAt: at }],
  nextCursor: null,
};

describe("externalMcpRead", () => {
  it("thread digest: accepts valid, rejects over-cap lastError and missing untrusted", () => {
    ok(ExternalThreadDigestInput, { threadId: "t1" });
    ok(ExternalThreadDigestResult, digest);
    bad(ExternalThreadDigestResult, { ...digest, lastError: "x".repeat(301) });
    bad(ExternalThreadDigestResult, { ...digest, untrusted: false });
    bad(ExternalThreadDigestResult, { ...digest, originalRequest: "r".repeat(2_001) });
    bad(ExternalThreadDigestResult, {
      ...digest,
      ownerInterventions: Array.from({ length: 11 }, () => digest.ownerInterventions[0]),
    });
    bad(ExternalThreadDigestResult, {
      ...digest,
      pendingQuestion: { text: "q".repeat(501), options: [] },
    });
  });

  it("thread activity: summary ≤200, limit ≤100", () => {
    ok(ExternalThreadActivityInput, { threadId: "t1", limit: 100, cursor: "c" });
    bad(ExternalThreadActivityInput, { threadId: "t1", limit: 101 });
    bad(ExternalThreadActivityInput, { threadId: "t1", limit: 0 });
    ok(ExternalThreadActivityResult, activity);
    bad(ExternalThreadActivityResult, {
      ...activity,
      items: [{ kind: "tool", summary: "s".repeat(201), createdAt: at }],
    });
  });

  it("changes since: limit ≤200, known kinds, cursor result", () => {
    ok(ExternalChangesSinceInput, {});
    ok(ExternalChangesSinceInput, { cursor: "c", kinds: ["turn.terminal"], limit: 200 });
    bad(ExternalChangesSinceInput, { limit: 201 });
    bad(ExternalChangesSinceInput, { kinds: ["message.created"] });
    ok(ExternalChangesSinceResult, {
      changes: [
        { sequence: 1, kind: "thread.created", projectId: "p1", threadId: "t1", occurredAt: at },
      ],
      nextCursor: "c2",
      resetRequired: false,
    });
    bad(ExternalChangesSinceResult, { changes: [], resetRequired: true });
  });

  it("memory recall: query ≤200", () => {
    ok(ExternalMemoryRecallInput, { projectId: "p1" });
    ok(ExternalMemoryRecallInput, { projectId: "p1", query: "q".repeat(200) });
    bad(ExternalMemoryRecallInput, { projectId: "p1", query: "q".repeat(201) });
  });

  it("instruction file: allowlisted names only", () => {
    for (const name of ["AGENTS.md", "CLAUDE.md", "MEMORY.md"]) {
      ok(ExternalInstructionFileInput, { projectId: "p1", name });
    }
    for (const name of ["agents.md", "../AGENTS.md", ".env", "README.md"]) {
      bad(ExternalInstructionFileInput, { projectId: "p1", name });
    }
    ok(ExternalInstructionFileInput, { projectId: "p1", path: "UpdateLogs/2026.md" });
    bad(ExternalInstructionFileInput, { projectId: "p1" });
    bad(ExternalInstructionFileInput, { projectId: "p1", name: "AGENTS.md", path: "notes.md" });
    bad(ExternalInstructionFileInput, { projectId: "p1", path: "a".repeat(241) });
  });

  it("library list/read: paginated and capped", () => {
    ok(ExternalLibraryListInput, { projectId: "p1", cursor: "c", limit: 100 });
    bad(ExternalLibraryListInput, { projectId: "p1", limit: 101 });
    ok(ExternalLibraryReadInput, { projectId: "p1", logicalPath: "a.md", offsetChars: 0 });
    bad(ExternalLibraryReadInput, {
      projectId: "p1",
      logicalPath: "a.md",
      maxChars: 32 * 1024 + 1,
    });
    bad(ExternalLibraryReadInput, { projectId: "p1", logicalPath: "a.md", offsetChars: -1 });
  });
});
