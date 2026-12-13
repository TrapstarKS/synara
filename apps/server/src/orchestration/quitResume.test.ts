import { ProviderCommandReactor } from "./Services/ProviderCommandReactor.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId, TurnId, type OrchestrationCommand } from "@synara/contracts";
import { Deferred, Duration, Effect, FileSystem, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerConfig } from "../config";
import {
  buildQuitInterruptCommand,
  buildQuitResumeRecord,
  captureCrashResumeRecord,
  claimQuitResumeRecord,
  clearQuitResumeRecord,
  persistQuitResumeRecord,
  persistCrashResumeRecord,
  planQuitResumeTurns,
  planRestartContinuationTurns,
  prepareQuitResume,
  QUIT_RESUME_CLAIM_MAX_AGE_MS,
  readPendingQuitResumeRecord,
  readQuitResumeRecord,
  recordRestartContinuationAttempt,
  resumeQuitInterruptedChats,
  resumeRestartContinuations,
  type QuitResumeRecord,
  type QuitResumeThread,
} from "./quitResume.ts";
import {
  RESTART_CONTINUATION_CAPPED_ACTIVITY_KIND,
  UPDATE_RESUME_RECORD_ID_PREFIX,
} from "./startupTurnReconciliation.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionPendingInteractionRepository } from "../persistence/Services/ProjectionPendingInteractions.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";

const RECORD_ID = "record-1";
const RECORDED_AT = "2026-06-14T10:00:00.000Z";
const BEFORE_RECORD = "2026-06-14T09:59:00.000Z";
const AFTER_RECORD = "2026-06-14T10:00:30.000Z";
const NOW = "2026-06-14T10:05:00.000Z";
const PROMPT = "Synara was closed while this chat was still running. Continue where you left off.";

const threadId = (id: string) => ThreadId.makeUnsafe(id);
const turnId = (id: string) => TurnId.makeUnsafe(id);
const PROJECT = ProjectId.makeUnsafe("project-1");

const makeLatestTurn = (
  id: string,
  state: NonNullable<QuitResumeThread["latestTurn"]>["state"] = "interrupted",
  completedAt: string = AFTER_RECORD,
): NonNullable<QuitResumeThread["latestTurn"]> => ({
  turnId: turnId(id),
  state,
  requestedAt: "2026-06-14T09:00:00.000Z",
  startedAt: "2026-06-14T09:00:01.000Z",
  completedAt: state === "running" ? null : completedAt,
  assistantMessageId: null,
});

const makeSession = (
  id: string,
  overrides: Partial<NonNullable<QuitResumeThread["session"]>> = {},
): NonNullable<QuitResumeThread["session"]> => ({
  threadId: threadId(id),
  providerName: "codex",
  runtimeMode: "full-access",
  status: "running",
  activeTurnId: turnId(`${id}-turn`),
  lastError: null,
  updatedAt: "2026-06-14T09:00:01.000Z",
  ...overrides,
});

const makeThread = (id: string, overrides: Partial<QuitResumeThread> = {}): QuitResumeThread => ({
  id: threadId(id),
  projectId: PROJECT,
  deletedAt: null,
  archivedAt: null,
  latestTurn: makeLatestTurn(`${id}-turn`),
  session: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  ...overrides,
});

/** A thread whose latest turn is genuinely running right now. */
const makeRunningThread = (id: string, overrides: Partial<QuitResumeThread> = {}) =>
  makeThread(id, {
    latestTurn: makeLatestTurn(`${id}-turn`, "running"),
    session: makeSession(id),
    ...overrides,
  });

const makeRecord = (
  threads: ReadonlyArray<{ threadId: string; turnId: string | null }>,
): QuitResumeRecord => ({
  version: 1,
  recordId: RECORD_ID,
  recordedAt: RECORDED_AT,
  continuationPrompt: PROMPT,
  threads: threads.map((entry) => ({
    threadId: threadId(entry.threadId),
    turnId: entry.turnId === null ? null : turnId(entry.turnId),
  })),
});

/** A thread whose provider is still connecting: session starting, no turn yet. */
const makeConnectingThread = (id: string, overrides: Partial<QuitResumeThread> = {}) =>
  makeThread(id, {
    latestTurn: null,
    session: makeSession(id, { status: "starting", activeTurnId: null }),
    ...overrides,
  });

const liveProjects = [{ id: PROJECT, deletedAt: null }];

describe("crash recovery", () => {
  it("captures orphaned running work before reconciliation and preserves human decision gates", async () => {
    const threads = [
      makeRunningThread("running"),
      makeRunningThread("resumed"),
      makeRunningThread("heartbeat"),
      makeRunningThread("agent-turn"),
      { ...makeRunningThread("delegated"), creationSource: "synara_mcp" },
      { ...makeRunningThread("external-delegated"), creationSource: "external_mcp" },
      makeRunningThread("unknown-prompt"),
      { ...makeRunningThread("approval"), hasPendingApprovals: true },
      { ...makeRunningThread("question"), hasPendingUserInput: true },
      makeRunningThread("durable-callback"),
      { ...makeRunningThread("child"), parentThreadId: threadId("running") },
      { ...makeRunningThread("goal"), goal: "finish" },
      { ...makeRunningThread("scheduled"), creationSource: "automation_run" },
      makeRunningThread("archived", { archivedAt: NOW }),
      makeThread("stopped"),
      makeConnectingThread("starting"),
    ];
    const record = await Effect.runPromise(
      captureCrashResumeRecord.pipe(
        Effect.provideService(ProviderCommandReactor, {
          withRestartOrphanedThread: (_threadId, effect) => effect.pipe(Effect.map(Option.some)),
        } as Pick<
          (typeof ProviderCommandReactor)["Service"],
          "withRestartOrphanedThread"
        > as never),
        Effect.provideService(OrchestrationEngineService, {
          getReadModel: () =>
            Effect.succeed({
              threads: threads.map((thread) => ({ ...thread, messages: [] })),
              projects: liveProjects,
            }),
        } as never),
        Effect.provideService(ProjectionPendingInteractionRepository, {
          listUnsettled: () => Effect.succeed([{ threadId: threadId("durable-callback") }]),
        } as never),
        Effect.provideService(ProjectionTurnRepository, {
          getByTurnId: () => Effect.succeed(Option.none()),
        } as never),
        Effect.provideService(ProjectionSnapshotQuery, {
          getThreadDetailSnapshotById: (id: string) =>
            Effect.succeed(
              Option.some({
                snapshotSequence: 0,
                historyRevisionSequence: 0,
                thread: {
                  ...threads.find((thread) => thread.id === id),
                  messages:
                    id === "resumed" || id === "heartbeat"
                      ? [
                          {
                            id:
                              id === "resumed"
                                ? "quit-resume:previous:resumed"
                                : "scheduled-message",
                            role: "user",
                            turnId: `${id}-turn`,
                            dispatchOrigin: "automation",
                          },
                        ]
                      : id === "unknown-prompt"
                        ? []
                        : [
                            {
                              id: `message:${id}`,
                              role: "user",
                              turnId: `${id}-turn`,
                              ...(id === "agent-turn" ? { dispatchOrigin: "agent" } : {}),
                            },
                          ],
                },
              }),
            ),
        } as never),
      ),
    );
    expect(record.kind).toBe("record");
    if (record.kind !== "record") throw new Error("missing recovery record");
    expect(record.record.threads).toEqual([
      { threadId: threadId("running"), turnId: turnId("running-turn") },
      { threadId: threadId("resumed"), turnId: turnId("resumed-turn") },
    ]);
    const plan = planQuitResumeTurns({
      record: record.record,
      threads: [makeThread("running")],
      projects: liveProjects,
    });
    expect(plan.commands).toHaveLength(1);
    expect(plan.commands[0]).toMatchObject({
      type: "thread.turn.resume",
      threadId: "running",
      resumePrecondition: { recordedTurnId: "running-turn" },
    });
  });
  it("does not guess that human callbacks are absent when their durable read fails", async () => {
    const captured = await Effect.runPromise(
      captureCrashResumeRecord.pipe(
        Effect.provideService(ProviderCommandReactor, {
          withRestartOrphanedThread: (_threadId, effect) => effect.pipe(Effect.map(Option.some)),
        } as Pick<
          (typeof ProviderCommandReactor)["Service"],
          "withRestartOrphanedThread"
        > as never),
        Effect.provideService(OrchestrationEngineService, {
          getReadModel: () => Effect.succeed({ threads: [makeRunningThread("running")] }),
        } as never),
        Effect.provideService(ProjectionPendingInteractionRepository, {
          listUnsettled: () => Effect.fail(new Error("unavailable")),
        } as never),
        Effect.provideService(ProjectionTurnRepository, {
          getByTurnId: () => Effect.succeed(Option.none()),
        } as never),
        Effect.provideService(ProjectionSnapshotQuery, {} as never),
      ),
    );
    expect(captured).toEqual({ kind: "absent" });
  });
});

describe("buildQuitResumeRecord", () => {
  it("does not remember active-looking work after a Stop was already accepted", () => {
    const record = buildQuitResumeRecord({
      request: {
        threadIds: [threadId("running"), threadId("starting")],
        continuationPrompt: PROMPT,
      },
      threads: [
        makeRunningThread("running", {
          usageLimitRecoveryCancelledTurnId: turnId("running-turn"),
          usageLimitRecoveryCancelledAt: BEFORE_RECORD,
        }),
        makeConnectingThread("starting", {
          usageLimitRecoveryCancelledTurnId: null,
          usageLimitRecoveryCancelledAt: BEFORE_RECORD,
        }),
      ],
      recordId: RECORD_ID,
      now: RECORDED_AT,
    });
    expect(record.threads).toEqual([]);
  });

  it("snapshots only threads that are in flight right now, dropping unknown, deleted, idle, and duplicate ids", () => {
    const record = buildQuitResumeRecord({
      request: {
        threadIds: [
          threadId("a"),
          threadId("finished"),
          threadId("a"),
          threadId("gone"),
          threadId("deleted"),
          threadId("connecting"),
          threadId("reconnecting"),
          threadId("b"),
        ],
        continuationPrompt: PROMPT,
      },
      threads: [
        makeRunningThread("a"),
        // Finished while the dialog was open: nothing to resume.
        makeThread("finished", { latestTurn: makeLatestTurn("finished-turn", "completed") }),
        makeRunningThread("deleted", { deletedAt: "2026-06-14T09:30:00.000Z" }),
        // Provider still starting: in flight, but no turn to name yet.
        makeConnectingThread("connecting"),
        makeConnectingThread("reconnecting", {
          latestTurn: makeLatestTurn("reconnecting-old", "completed", BEFORE_RECORD),
        }),
        makeRunningThread("b"),
      ],
      recordId: RECORD_ID,
      now: RECORDED_AT,
    });

    expect(record).toEqual({
      version: 1,
      recordId: RECORD_ID,
      recordedAt: RECORDED_AT,
      continuationPrompt: PROMPT,
      threads: [
        { threadId: threadId("a"), turnId: turnId("a-turn") },
        { threadId: threadId("connecting"), turnId: null },
        { threadId: threadId("reconnecting"), turnId: null },
        { threadId: threadId("b"), turnId: turnId("b-turn") },
      ],
    });
  });
});

describe("buildQuitInterruptCommand", () => {
  it("derives a deterministic command id and targets the recorded turn when there is one", () => {
    expect(
      buildQuitInterruptCommand({
        threadId: threadId("a"),
        turnId: turnId("a-turn"),
        recordId: RECORD_ID,
        recordedAt: RECORDED_AT,
      }),
    ).toEqual({
      type: "thread.turn.interrupt",
      commandId: `quit-resume-interrupt:${RECORD_ID}:a`,
      threadId: threadId("a"),
      turnId: turnId("a-turn"),
      createdAt: RECORDED_AT,
    });
    expect(
      buildQuitInterruptCommand({
        threadId: threadId("b"),
        turnId: null,
        recordId: RECORD_ID,
        recordedAt: RECORDED_AT,
      }),
    ).not.toHaveProperty("turnId");
  });
});

describe("planQuitResumeTurns", () => {
  it("skips explicitly stopped work, including a quit recorded before a turn was assigned", () => {
    const plan = planQuitResumeTurns({
      record: makeRecord([
        { threadId: "stopped", turnId: "stopped-turn" },
        { threadId: "stopped-before-start", turnId: null },
        { threadId: "stopped-during-reconnect", turnId: null },
        { threadId: "still-eligible", turnId: "still-eligible-turn" },
      ]),
      threads: [
        makeThread("stopped", {
          usageLimitRecoveryCancelledTurnId: turnId("stopped-turn"),
          usageLimitRecoveryCancelledAt: AFTER_RECORD,
        }),
        makeThread("stopped-before-start", {
          latestTurn: null,
          usageLimitRecoveryCancelledTurnId: null,
          usageLimitRecoveryCancelledAt: AFTER_RECORD,
        }),
        makeThread("stopped-during-reconnect", {
          usageLimitRecoveryCancelledTurnId: turnId("stopped-during-reconnect-turn"),
          usageLimitRecoveryCancelledAt: AFTER_RECORD,
        }),
        makeThread("still-eligible", {
          usageLimitRecoveryCancelledTurnId: turnId("older-turn"),
          usageLimitRecoveryCancelledAt: BEFORE_RECORD,
        }),
      ],
      projects: liveProjects,
    });

    expect(plan.commands.map((command) => command.threadId)).toEqual([threadId("still-eligible")]);
    expect(plan.skipped).toEqual([
      { threadId: threadId("stopped"), reason: "turn-stopped" },
      { threadId: threadId("stopped-before-start"), reason: "turn-stopped" },
      { threadId: threadId("stopped-during-reconnect"), reason: "turn-stopped" },
    ]);
  });

  it("plans a hidden continuation for each unchanged thread", () => {
    const plan = planQuitResumeTurns({
      record: makeRecord([{ threadId: "a", turnId: "a-turn" }]),
      threads: [makeThread("a", { runtimeMode: "approval-required", interactionMode: "plan" })],
      projects: liveProjects,
    });

    expect(plan.skipped).toEqual([]);
    expect(plan.commands).toEqual([
      {
        // A hidden continuation: the prompt reaches the provider, not the chat.
        type: "thread.turn.resume",
        commandId: `quit-resume:${RECORD_ID}:a`,
        threadId: threadId("a"),
        continuationPrompt: PROMPT,
        // Re-checked by the decider inside the serialized dispatch.
        resumePrecondition: { recordedTurnId: turnId("a-turn"), recordedAt: RECORDED_AT },
        createdAt: RECORDED_AT,
      },
    ]);
  });

  it("resumes turns that ended as interrupted or error, not ones that completed on their own", () => {
    const plan = planQuitResumeTurns({
      record: makeRecord([
        { threadId: "interrupted", turnId: "interrupted-turn" },
        { threadId: "errored", turnId: "errored-turn" },
        // A later turn interrupted by the quit still counts as "where you left off".
        { threadId: "superseded", turnId: "superseded-turn" },
        { threadId: "completed", turnId: "completed-turn" },
        { threadId: "completed-later", turnId: "completed-later-turn" },
      ]),
      threads: [
        makeThread("interrupted"),
        makeThread("errored", { latestTurn: makeLatestTurn("errored-turn", "error") }),
        makeThread("superseded", { latestTurn: makeLatestTurn("superseded-turn-2") }),
        makeThread("completed", { latestTurn: makeLatestTurn("completed-turn", "completed") }),
        makeThread("completed-later", {
          latestTurn: makeLatestTurn("completed-later-turn-2", "completed", AFTER_RECORD),
        }),
      ],
      projects: liveProjects,
    });

    expect(plan.commands.map((command) => command.threadId)).toEqual([
      threadId("interrupted"),
      threadId("errored"),
      threadId("superseded"),
    ]);
    expect(plan.skipped).toEqual([
      { threadId: threadId("completed"), reason: "turn-completed" },
      { threadId: threadId("completed-later"), reason: "turn-completed" },
    ]);
  });

  it("resumes chats that were still connecting at quit unless a turn completed since", () => {
    const plan = planQuitResumeTurns({
      record: makeRecord([
        { threadId: "fresh", turnId: null },
        { threadId: "follow-up", turnId: null },
        { threadId: "started-then-stopped", turnId: null },
        { threadId: "answered", turnId: null },
      ]),
      threads: [
        // Never reached the provider: still no turn after restart reconciliation.
        makeThread("fresh", { latestTurn: null }),
        // Previous turn had completed before the record; the new one never started.
        makeThread("follow-up", {
          latestTurn: makeLatestTurn("follow-up-old", "completed", BEFORE_RECORD),
        }),
        // The pending turn started after the record and was interrupted by the quit.
        makeThread("started-then-stopped", {
          latestTurn: { ...makeLatestTurn("started-turn"), startedAt: AFTER_RECORD },
        }),
        // A turn finished on its own after the record: nothing left to continue.
        makeThread("answered", {
          latestTurn: makeLatestTurn("answered-turn", "completed", AFTER_RECORD),
        }),
      ],
      projects: liveProjects,
    });

    expect(plan.commands.map((command) => command.threadId)).toEqual([
      threadId("fresh"),
      threadId("follow-up"),
      threadId("started-then-stopped"),
    ]);
    expect(plan.commands[0]?.resumePrecondition).toEqual({
      recordedTurnId: null,
      recordedAt: RECORDED_AT,
    });
    expect(plan.skipped).toEqual([{ threadId: threadId("answered"), reason: "turn-completed" }]);
  });

  it("skips threads that are missing, deleted, archived, project-less, or in flight", () => {
    const plan = planQuitResumeTurns({
      record: makeRecord([
        { threadId: "missing", turnId: "missing-turn" },
        { threadId: "deleted", turnId: "deleted-turn" },
        { threadId: "archived", turnId: "archived-turn" },
        { threadId: "orphan", turnId: "orphan-turn" },
        { threadId: "running", turnId: "running-turn" },
        { threadId: "connecting", turnId: "connecting-turn" },
        { threadId: "ok", turnId: "ok-turn" },
      ]),
      threads: [
        makeThread("deleted", { deletedAt: "2026-06-14T10:01:00.000Z" }),
        makeThread("archived", { archivedAt: "2026-06-14T10:01:00.000Z" }),
        makeThread("orphan", { projectId: ProjectId.makeUnsafe("project-gone") }),
        makeRunningThread("running"),
        makeConnectingThread("connecting"),
        makeThread("ok"),
      ],
      projects: [...liveProjects, { id: ProjectId.makeUnsafe("project-gone"), deletedAt: NOW }],
    });

    expect(plan.commands.map((command) => command.threadId)).toEqual([threadId("ok")]);
    expect(plan.skipped).toEqual([
      { threadId: threadId("missing"), reason: "thread-missing" },
      { threadId: threadId("deleted"), reason: "thread-deleted" },
      { threadId: threadId("archived"), reason: "thread-archived" },
      { threadId: threadId("orphan"), reason: "project-missing" },
      { threadId: threadId("running"), reason: "turn-in-flight" },
      { threadId: threadId("connecting"), reason: "turn-in-flight" },
    ]);
  });
});

describe("quit resume record file", () => {
  const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "synara-quit-resume-",
  }).pipe(Layer.provide(NodeServices.layer));
  const testLayer = Layer.merge(NodeServices.layer, serverConfigLayer);
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(effect.pipe(Effect.provide(testLayer)) as Effect.Effect<A, E, never>);

  // Claims expire by wall-clock age; pin the clock to the fixtures' quit time.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops a claim that has outlived QUIT_RESUME_CLAIM_MAX_AGE_MS instead of replaying it", async () => {
    const record = makeRecord([{ threadId: "a", turnId: "a-turn" }]);
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const path = config.quitResumeStatePath;
        yield* persistQuitResumeRecord({ path, record });
        const claimed = yield* claimQuitResumeRecord(path);
        vi.setSystemTime(Date.parse(RECORDED_AT) + QUIT_RESUME_CLAIM_MAX_AGE_MS + 1);
        const pending = yield* readPendingQuitResumeRecord(path);
        const reclaimed = yield* claimQuitResumeRecord(path);
        const claimFile = yield* readQuitResumeRecord(`${path}.claimed`);
        return { path, claimed, pending, reclaimed, claimFile };
      }),
    );
    expect(result.claimed).toEqual({ kind: "record", record, claimPath: `${result.path}.claimed` });
    expect(result.pending).toEqual({ kind: "absent" });
    expect(result.reclaimed).toEqual({ kind: "absent" });
    expect(result.claimFile).toEqual({ kind: "absent" });
  });

  it("retains a continuation in memory when the atomic recovery write cannot succeed", async () => {
    const record = makeRecord([{ threadId: "a", turnId: "a-turn" }]);
    const fallback = await run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "crash-resume-unwritable-" });
        const blocker = `${root}/blocked`;
        yield* fs.writeFileString(blocker, "a file, not a writable parent directory");
        return yield* persistCrashResumeRecord({ path: `${blocker}/resume.json`, record });
      }).pipe(Effect.scoped),
    );
    expect(fallback).toEqual({ kind: "record", record });
    if (fallback.kind !== "record") throw new Error("lost crash recovery intent");
    const plan = planQuitResumeTurns({
      record: fallback.record,
      threads: [makeThread("a")],
      projects: liveProjects,
    });
    expect(plan.commands).toHaveLength(1);
    expect(plan.commands[0]?.threadId).toBe("a");
  });

  it("persists, reads, and clears the record; missing reads as absent, corrupt as invalid", async () => {
    const record = makeRecord([{ threadId: "a", turnId: "a-turn" }]);
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const path = config.quitResumeStatePath;
        const missing = yield* readQuitResumeRecord(path);
        yield* persistQuitResumeRecord({ path, record });
        const persisted = yield* readQuitResumeRecord(path);
        yield* clearQuitResumeRecord(path);
        const cleared = yield* readQuitResumeRecord(path);
        // Clearing twice is fine (force remove).
        yield* clearQuitResumeRecord(path);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(path, "{ not json");
        const corrupt = yield* readQuitResumeRecord(path);
        yield* fs.writeFileString(path, "   \n");
        const empty = yield* readQuitResumeRecord(path);
        yield* clearQuitResumeRecord(path);
        return { missing, persisted, cleared, corrupt, empty };
      }),
    );

    expect(result.missing).toEqual({ kind: "absent" });
    expect(result.persisted).toEqual({ kind: "record", record });
    expect(result.cleared).toEqual({ kind: "absent" });
    expect(result.corrupt).toEqual({ kind: "invalid" });
    expect(result.empty).toEqual({ kind: "invalid" });
  });

  it("retains a claimed record when a startup cannot read it and recovers it later", async () => {
    const record = makeRecord([{ threadId: "a", turnId: "a-turn" }]);
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = config.quitResumeStatePath;
        const claimPath = `${path}.claimed`;
        yield* persistQuitResumeRecord({ path, record });
        // Simulate the previous process dying immediately after the atomic rename.
        yield* fs.rename(path, claimPath);

        const unavailable = yield* claimQuitResumeRecord(path).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: () => Effect.fail(new Error("transient read failure")),
          } as never),
        );
        const retained = yield* fs.exists(claimPath);
        const recovered = yield* claimQuitResumeRecord(path);
        if (recovered.kind === "record" && recovered.claimPath !== undefined) {
          yield* clearQuitResumeRecord(recovered.claimPath);
        }
        return { claimPath, unavailable, retained, recovered };
      }),
    );

    expect(result.unavailable).toEqual({ kind: "unavailable", claimPath: result.claimPath });
    expect(result.retained).toBe(true);
    expect(result.recovered).toEqual({ kind: "record", record, claimPath: result.claimPath });
  });

  it("claims durably, survives a startup crash, and leaves a newer quit record alone", async () => {
    const first = makeRecord([{ threadId: "a", turnId: "a-turn" }]);
    const second = { ...first, recordId: "record-2" };
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const path = config.quitResumeStatePath;
        const nothing = yield* claimQuitResumeRecord(path);
        yield* persistQuitResumeRecord({ path, record: first });
        const claimed = yield* claimQuitResumeRecord(path);
        const afterClaim = yield* readQuitResumeRecord(path);
        const pendingAfterCrash = yield* readPendingQuitResumeRecord(path);
        const reclaimedAfterCrash = yield* claimQuitResumeRecord(path);
        // A quit prepared while startup is still dispatching must keep its own record.
        yield* persistQuitResumeRecord({ path, record: second });
        const newerWhileClaimed = yield* readQuitResumeRecord(path);
        if (claimed.kind === "record" && claimed.claimPath !== undefined) {
          yield* clearQuitResumeRecord(claimed.claimPath);
        }
        const next = yield* claimQuitResumeRecord(path);
        if (next.kind === "record" && next.claimPath !== undefined) {
          yield* clearQuitResumeRecord(next.claimPath);
        }
        yield* persistQuitResumeRecord({ path, record: first });
        const concurrent = yield* Effect.all(
          [claimQuitResumeRecord(path), claimQuitResumeRecord(path)],
          { concurrency: "unbounded" },
        );
        return {
          path,
          nothing,
          claimed,
          afterClaim,
          pendingAfterCrash,
          reclaimedAfterCrash,
          newerWhileClaimed,
          next,
          concurrent,
        };
      }),
    );

    const claimPath = `${result.path}.claimed`;
    expect(result.nothing).toEqual({ kind: "absent" });
    expect(result.claimed).toEqual({ kind: "record", record: first, claimPath });
    expect(result.afterClaim).toEqual({ kind: "absent" });
    expect(result.pendingAfterCrash).toEqual({ kind: "record", record: first });
    expect(result.reclaimedAfterCrash).toEqual({ kind: "record", record: first, claimPath });
    expect(result.newerWhileClaimed).toEqual({ kind: "record", record: second });
    expect(result.next).toEqual({ kind: "record", record: second, claimPath });
    expect(result.concurrent.filter((entry) => entry.kind === "record")).toHaveLength(1);
    expect(result.concurrent.some((entry) => entry.kind !== "record")).toBe(true);
  });

  it("supersedes a stale resume claim with a newer quit-without-resume record", async () => {
    const older = makeRecord([{ threadId: "a", turnId: "a-turn" }]);
    const newer = { ...older, recordId: "newer-stop", threads: [] };
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const path = config.quitResumeStatePath;
        yield* persistQuitResumeRecord({ path, record: older });
        yield* claimQuitResumeRecord(path);
        yield* persistQuitResumeRecord({ path, record: newer });
        const pending = yield* readPendingQuitResumeRecord(path);
        const claimed = yield* claimQuitResumeRecord(path);
        const remaining = yield* readQuitResumeRecord(path);
        return { path, pending, claimed, remaining };
      }),
    );
    expect(result.pending).toEqual({ kind: "record", record: newer });
    expect(result.claimed).toEqual({
      kind: "record",
      record: newer,
      claimPath: `${result.path}.claimed`,
    });
    expect(result.remaining).toEqual({ kind: "absent" });
  });

  it("retains a claimed record after partial dispatch and clears it only after an idempotent retry", async () => {
    const record = makeRecord([
      { threadId: "a", turnId: "a-turn" },
      { threadId: "b", turnId: "b-turn" },
    ]);
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const path = config.quitResumeStatePath;
        yield* persistQuitResumeRecord({ path, record });
        const claimed = yield* claimQuitResumeRecord(path);
        if (claimed.kind !== "record" || claimed.claimPath === undefined) {
          throw new Error("record was not durably claimed");
        }

        const firstAttempts: OrchestrationCommand[] = [];
        yield* resumeQuitInterruptedChats(claimed, "boot-1").pipe(
          Effect.provideService(OrchestrationEngineService, {
            getReadModel: () =>
              Effect.succeed({
                threads: [makeThread("a"), makeThread("b")],
                projects: liveProjects,
              }),
            dispatch: (command: OrchestrationCommand) =>
              Effect.sync(() => firstAttempts.push(command)).pipe(
                Effect.andThen(
                  command.type === "thread.turn.resume" && command.threadId === threadId("b")
                    ? Effect.fail(new Error("process exited during dispatch"))
                    : Effect.void,
                ),
              ),
          } as never),
        );
        const retained = yield* readQuitResumeRecord(claimed.claimPath);

        const reclaimed = yield* claimQuitResumeRecord(path);
        const retryAttempts: OrchestrationCommand[] = [];
        yield* resumeQuitInterruptedChats(reclaimed, "boot-1").pipe(
          Effect.provideService(OrchestrationEngineService, {
            getReadModel: () =>
              Effect.succeed({
                threads: [makeThread("a"), makeThread("b")],
                projects: liveProjects,
              }),
            dispatch: (command: OrchestrationCommand) =>
              Effect.sync(() => {
                retryAttempts.push(command);
              }),
          } as never),
        );
        const cleared = yield* readQuitResumeRecord(claimed.claimPath);
        return { claimed, reclaimed, retained, cleared, firstAttempts, retryAttempts };
      }),
    );

    expect(result.retained).toEqual({ kind: "record", record });
    expect(result.reclaimed).toEqual(result.claimed);
    expect(result.cleared).toEqual({ kind: "absent" });
    expect(result.firstAttempts.map((command) => command.commandId)).toEqual([
      `quit-resume:${RECORD_ID}:a`,
      `quit-resume:${RECORD_ID}:b`,
    ]);
    // Receipt identity includes the entire command, not just its ID.
    expect(result.retryAttempts).toEqual(result.firstAttempts);
    expect(
      result.retryAttempts.every(
        (command) => command.type === "thread.turn.resume" && command.createdAt === RECORDED_AT,
      ),
    ).toBe(true);
  });

  it("records quit without resume before stopping the active turn", async () => {
    const dispatched: OrchestrationCommand[] = [];
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const prepared = yield* prepareQuitResume({
          request: { threadIds: [threadId("a")], continuationPrompt: PROMPT, resume: false },
          recordPath: config.quitResumeStatePath,
          getReadModel: () => Effect.succeed({ threads: [makeRunningThread("a")] }),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }),
        });
        const pending = yield* readPendingQuitResumeRecord(config.quitResumeStatePath);
        return { prepared, pending };
      }),
    );
    expect(result.prepared.recordedThreadIds).toEqual([]);
    expect(result.pending).toMatchObject({ kind: "record", record: { threads: [] } });
    expect(dispatched).toMatchObject([
      { type: "thread.turn.interrupt", threadId: threadId("a"), requestedBy: "user" },
    ]);
  });

  it("prepareQuitResume records in-flight threads, interrupts them, and drops the record if the quit never happens", async () => {
    const dispatched: OrchestrationCommand[] = [];
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const path = config.quitResumeStatePath;
        const prepared = yield* prepareQuitResume({
          request: {
            threadIds: [threadId("a"), threadId("connecting"), threadId("finished")],
            continuationPrompt: PROMPT,
          },
          recordPath: path,
          getReadModel: () =>
            Effect.succeed({
              threads: [
                makeRunningThread("a"),
                makeConnectingThread("connecting"),
                makeThread("finished", {
                  latestTurn: makeLatestTurn("finished-turn", "completed"),
                }),
              ],
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
            }),
          abandonAfter: Duration.millis(50),
        });
        const persisted = yield* readQuitResumeRecord(path);
        // Still alive well after the abandon delay → the quit was cancelled.
        const abandoned = yield* Effect.sleep(Duration.millis(400)).pipe(
          Effect.andThen(readQuitResumeRecord(path)),
        );
        return { prepared, persisted, abandoned };
      }),
    );

    expect(result.prepared.recordedThreadIds).toEqual([threadId("a"), threadId("connecting")]);
    expect(result.persisted.kind).toBe("record");
    if (result.persisted.kind === "record") {
      expect(result.persisted.record.threads).toEqual([
        { threadId: threadId("a"), turnId: turnId("a-turn") },
        { threadId: threadId("connecting"), turnId: null },
      ]);
      expect(result.persisted.record.recordedAt).toBe(result.prepared.recordedAt);
    }
    expect(dispatched).toEqual([
      expect.objectContaining({
        type: "thread.turn.interrupt",
        threadId: threadId("a"),
        turnId: turnId("a-turn"),
      }),
      expect.objectContaining({ type: "thread.turn.interrupt", threadId: threadId("connecting") }),
    ]);
    expect(dispatched[1]).not.toHaveProperty("turnId");
    expect(result.abandoned).toEqual({ kind: "absent" });
  });

  it("acknowledges the durable record without waiting for best-effort interrupts", async () => {
    const result = await run(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const interruptStarted = yield* Deferred.make<void>();
        const releaseInterrupt = yield* Deferred.make<void>();
        const interruptFinished = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          const prepared = yield* prepareQuitResume({
            request: {
              threadIds: [threadId("a")],
              continuationPrompt: PROMPT,
            },
            recordPath: config.quitResumeStatePath,
            getReadModel: () => Effect.succeed({ threads: [makeRunningThread("a")] }),
            dispatch: () =>
              Deferred.succeed(interruptStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseInterrupt)),
                Effect.andThen(Deferred.succeed(interruptFinished, undefined)),
              ),
            abandonAfter: Duration.hours(1),
          });
          yield* Deferred.await(interruptStarted);
          const persisted = yield* readQuitResumeRecord(config.quitResumeStatePath);
          // The acknowledgement and durable record must exist while dispatch is still blocked.
          const interruptPending = !(yield* Deferred.isDone(interruptFinished));
          yield* Deferred.succeed(releaseInterrupt, undefined);
          yield* Deferred.await(interruptFinished);
          yield* clearQuitResumeRecord(config.quitResumeStatePath);
          return { prepared, persisted, interruptPending };
        }).pipe(Effect.ensuring(Deferred.succeed(releaseInterrupt, undefined)));
      }),
    );

    expect(result.prepared.recordedThreadIds).toEqual([threadId("a")]);
    expect(result.persisted.kind).toBe("record");
    if (result.persisted.kind === "record") {
      expect(result.persisted.record.threads).toEqual([
        { threadId: threadId("a"), turnId: turnId("a-turn") },
      ]);
      expect(result.persisted.record.continuationPrompt).toBe(PROMPT);
      expect(result.persisted.record.recordedAt).toBe(result.prepared.recordedAt);
    }
    expect(result.interruptPending).toBe(true);
  });
});

describe("restart continuation", () => {
  it("a turn cut by restart continues once", async () => {
    const dispatched: OrchestrationCommand[] = [];
    // The restart reconciliation left the cut turn interrupted.
    let thread = makeThread("cut", { latestTurn: makeLatestTurn("cut-turn", "interrupted") });
    const engine = {
      getReadModel: () => Effect.sync(() => ({ threads: [thread], projects: liveProjects })),
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          dispatched.push(command);
          // The continuation is now in flight on the same thread.
          thread = makeRunningThread("cut");
          return { sequence: dispatched.length };
        }),
    };
    const continuations = [{ threadId: threadId("cut"), turnId: turnId("cut-turn") }];
    const run = resumeRestartContinuations({
      continuations: [...continuations, ...continuations],
      quitResumeRecords: [{ kind: "absent" }],
      continueThreadsAfterRestart: true,
      bootId: "boot-1",
      recordedAt: RECORDED_AT,
    });
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        // A repeated pass in the same boot must neither dispatch nor count again.
        yield* run;
        yield* run;
        const recordAttempt = (bootId: string) =>
          recordRestartContinuationAttempt({ ...continuations[0]!, bootId, now: NOW });
        expect(yield* recordAttempt("boot-1")).toBe(1);
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{
          thread_id: string;
          turn_id: string;
          attempts: number;
          last_boot_id: string;
        }>`SELECT thread_id, turn_id, attempts, last_boot_id FROM thread_restart_continuations`;
      }).pipe(
        Effect.provideService(OrchestrationEngineService, engine as never),
        Effect.provide(SqlitePersistenceMemory),
      ),
    );
    expect(dispatched).toEqual([
      {
        type: "thread.turn.resume",
        commandId: "restart-continuation:boot-1:cut",
        threadId: "cut",
        continuationPrompt: expect.any(String),
        resumePrecondition: { recordedTurnId: "cut-turn", recordedAt: RECORDED_AT },
        createdAt: expect.any(String),
      },
    ]);
    expect(rows).toEqual([
      { thread_id: "cut", turn_id: "cut-turn", attempts: 1, last_boot_id: "boot-1" },
    ]);
  });

  it("counts one attempt per boot", async () => {
    const attempts = await Effect.runPromise(
      Effect.gen(function* () {
        const entry = { threadId: threadId("cut"), turnId: turnId("cut-turn"), now: NOW };
        for (const bootId of ["boot-1", "boot-1", "boot-2", "boot-3", "boot-3"]) {
          yield* recordRestartContinuationAttempt({ ...entry, bootId });
        }
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{
          attempts: number;
          last_boot_id: string;
        }>`SELECT attempts, last_boot_id FROM thread_restart_continuations`;
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
    );
    expect(attempts).toEqual([{ attempts: 3, last_boot_id: "boot-3" }]);
  });

  it("crash cap stops repeated continuation", async () => {
    const dispatched: OrchestrationCommand[] = [];
    // Every boot finds the thread's newest continuation cut again.
    let thread = makeThread("loop", { latestTurn: makeLatestTurn("cut-1", "interrupted") });
    const engine = {
      getReadModel: () => Effect.sync(() => ({ threads: [thread], projects: liveProjects })),
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length };
        }),
    };
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        for (const boot of [1, 2, 3, 4, 5]) {
          thread = makeThread("loop", {
            latestTurn: makeLatestTurn(`cut-${boot}`, "interrupted"),
          });
          yield* resumeRestartContinuations({
            continuations: [{ threadId: threadId("loop"), turnId: turnId(`cut-${boot}`) }],
            quitResumeRecords: [{ kind: "absent" }],
            continueThreadsAfterRestart: true,
            bootId: `boot-${boot}`,
            recordedAt: RECORDED_AT,
          });
        }
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{
          turn_id: string;
          attempts: number;
        }>`SELECT turn_id, attempts FROM thread_restart_continuations ORDER BY attempts`;
      }).pipe(
        Effect.provideService(OrchestrationEngineService, engine as never),
        Effect.provide(SqlitePersistenceMemory),
      ),
    );
    expect(dispatched.map((command) => [command.type, command.commandId])).toEqual([
      ["thread.turn.resume", "restart-continuation:boot-1:loop"],
      ["thread.turn.resume", "restart-continuation:boot-2:loop"],
      ["thread.turn.resume", "restart-continuation:boot-3:loop"],
      ["thread.activity.append", "restart-continuation-capped:boot-4:loop"],
      ["thread.activity.append", "restart-continuation-capped:boot-5:loop"],
    ]);
    expect(dispatched[3]).toMatchObject({
      activity: {
        kind: RESTART_CONTINUATION_CAPPED_ACTIVITY_KIND,
        summary: "Waiting for your message",
        turnId: "cut-4",
        payload: { attempts: 4 },
      },
    });
    expect(rows.map((row) => [row.turn_id, row.attempts])).toEqual([
      ["cut-1", 1],
      ["cut-2", 2],
      ["cut-3", 3],
      ["cut-4", 4],
      ["cut-5", 5],
    ]);
  });

  it("update resumes count toward the crash cap", async () => {
    const dispatched: OrchestrationCommand[] = [];
    let thread = makeThread("loop");
    const engine = {
      getReadModel: () => Effect.sync(() => ({ threads: [thread], projects: liveProjects })),
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length };
        }),
    };
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        // Each update install fails and restarts while the resumed turn runs.
        for (const boot of [1, 2, 3, 4, 5]) {
          thread = makeThread("loop", { latestTurn: makeLatestTurn(`cut-${boot}`) });
          const record = {
            ...makeRecord([{ threadId: "loop", turnId: `cut-${boot}` }]),
            recordId: `${UPDATE_RESUME_RECORD_ID_PREFIX}u${boot}`,
          };
          yield* resumeQuitInterruptedChats({ kind: "record", record }, `boot-${boot}`);
        }
        // A plain quit record is the user's own action and never counts.
        thread = makeThread("quit");
        yield* resumeQuitInterruptedChats(
          { kind: "record", record: makeRecord([{ threadId: "quit", turnId: "quit-turn" }]) },
          "boot-6",
        );
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{
          thread_id: string;
          attempts: number;
        }>`SELECT thread_id, attempts FROM thread_restart_continuations ORDER BY attempts`;
      }).pipe(
        Effect.provideService(OrchestrationEngineService, engine as never),
        Effect.provide(SqlitePersistenceMemory),
        Effect.provide(NodeServices.layer),
      ),
    );
    expect(dispatched.map((command) => [command.type, command.commandId])).toEqual([
      ["thread.turn.resume", "quit-resume:update:u1:loop"],
      ["thread.turn.resume", "quit-resume:update:u2:loop"],
      ["thread.turn.resume", "quit-resume:update:u3:loop"],
      ["thread.activity.append", "restart-continuation-capped:boot-4:loop"],
      ["thread.activity.append", "restart-continuation-capped:boot-5:loop"],
      ["thread.turn.resume", `quit-resume:${RECORD_ID}:quit`],
    ]);
    expect(dispatched[3]).toMatchObject({
      activity: {
        kind: RESTART_CONTINUATION_CAPPED_ACTIVITY_KIND,
        turnId: "cut-4",
        payload: { attempts: 4 },
      },
    });
    expect(rows.map((row) => [row.thread_id, row.attempts])).toEqual([
      ["loop", 1],
      ["loop", 2],
      ["loop", 3],
      ["loop", 4],
      ["loop", 5],
    ]);
  });

  it("resets the cap after a stable turn", async () => {
    const counts = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const attempt = (turn: string, bootId: string, now: string) =>
          recordRestartContinuationAttempt({
            threadId: threadId("loop"),
            turnId: turnId(turn),
            bootId,
            now,
          });
        const counts: Array<number | null> = [];
        counts.push(yield* attempt("cut-1", "boot-1", "2026-06-14T10:01:00.000Z"));
        counts.push(yield* attempt("cut-2", "boot-2", "2026-06-14T10:02:00.000Z"));
        counts.push(yield* attempt("cut-3", "boot-3", "2026-06-14T10:03:00.000Z"));
        // The continuation of cut-3 completed: the chain proved stable.
        yield* sql`
          INSERT INTO projection_turns (thread_id, turn_id, state, requested_at, completed_at, checkpoint_files_json)
          VALUES ('loop', 'stable', 'completed', '2026-06-14T10:03:10.000Z', '2026-06-14T10:04:00.000Z', '[]')
        `;
        counts.push(yield* attempt("cut-4", "boot-4", "2026-06-14T10:05:00.000Z"));
        counts.push(yield* attempt("cut-5", "boot-5", "2026-06-14T10:06:00.000Z"));
        // A user message also starts a fresh chain; the hidden resume request does not.
        yield* sql`
          INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
          VALUES
            ('turn-resume:evt-1', 'loop', 'user', '', 0, '2026-06-14T10:06:30.000Z', '2026-06-14T10:06:30.000Z'),
            ('user-1', 'loop', 'user', 'go on', 0, '2026-06-14T10:07:00.000Z', '2026-06-14T10:07:00.000Z')
        `;
        counts.push(yield* attempt("cut-6", "boot-6", "2026-06-14T10:08:00.000Z"));
        return counts;
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
    );
    expect(counts).toEqual([1, 2, 3, 1, 2, 1]);
  });

  it("does not continue when the setting is off or nothing was cut", async () => {
    const dispatch = () => Effect.die("must not dispatch");
    for (const input of [
      {
        continuations: [{ threadId: threadId("cut"), turnId: turnId("cut-turn") }],
        continueThreadsAfterRestart: false,
      },
      { continuations: [], continueThreadsAfterRestart: true },
    ]) {
      await Effect.runPromise(
        resumeRestartContinuations({
          ...input,
          quitResumeRecords: [],
          bootId: "boot-1",
          recordedAt: RECORDED_AT,
        }).pipe(
          Effect.provideService(OrchestrationEngineService, {
            getReadModel: () => Effect.die("must not read"),
            dispatch,
          } as never),
          Effect.provideService(SqlClient.SqlClient, {} as never),
        ),
      );
    }
  });

  it("quit-resume and restart continuation never double-resume", () => {
    const plan = planRestartContinuationTurns({
      continuations: [
        { threadId: threadId("quit"), turnId: turnId("quit-turn") },
        { threadId: threadId("cut"), turnId: turnId("cut-turn") },
        { threadId: threadId("cut"), turnId: turnId("cut-turn") },
      ],
      quitResumeThreadIds: new Set([threadId("quit")]),
      bootId: "boot-1",
      recordedAt: RECORDED_AT,
      threads: [makeThread("quit"), makeThread("cut")],
      projects: liveProjects,
      now: NOW,
    });
    expect(plan.skipped).toEqual([]);
    expect(plan.commands.map((command) => [command.threadId, command.commandId])).toEqual([
      ["cut", "restart-continuation:boot-1:cut"],
    ]);
  });
});
