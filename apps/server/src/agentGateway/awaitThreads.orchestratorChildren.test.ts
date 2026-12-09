import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";
import {
  EventId,
  MessageId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationThread,
} from "@synara/contracts";

import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import { ProviderRuntimeEventRepositoryLive } from "../persistence/Layers/ProviderRuntimeEvents.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import {
  PROVIDER_RUNTIME_INGESTION_CONSUMER,
  ProviderRuntimeEventRepository,
} from "../persistence/Services/ProviderRuntimeEvents.ts";
import { AUTO_ARM_DEFERRED_MARKER, makeAwaitThreads } from "./awaitThreads.ts";
import {
  AUTO_CHILD_UPDATES_PER_WINDOW,
  AUTO_CONTINUATIONS_PER_WINDOW,
  makeAutoContinuationBudget,
} from "./autoContinuationBudget.ts";
import { makeCompletionRepository } from "./completionRepository.ts";

/**
 * Regression for the hub coordinator that never heard about most of its children
 * (2026-12-09): every finished run of a child created through synara_create_threads
 * must reach its creator as exactly one "Synara child thread update", whether the
 * children finish together or apart, before or after the creator's own turn ends,
 * and whether or not the creator messaged them after creating them.
 */
const layer = it.layer(
  Layer.mergeAll(ProjectionTurnRepositoryLive, ProviderRuntimeEventRepositoryLive).pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
  ),
);

type TurnState = "running" | "completed" | "error" | "interrupted";

/** The unique final answer of one child run, so each delivery can be counted. */
const resultText = (id: ThreadId, run: number) => `RESULT ${id} RUN ${run}`;

/**
 * A creator with several turns and children with several runs, driven through the same
 * scan order as the gateway loop. A dispatched resume becomes a queued turn that
 * `processResumes` starts and completes, as the provider would.
 */
const simulator = (prefix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectionTurns = yield* ProjectionTurnRepository;
    const runtime = yield* ProviderRuntimeEventRepository;
    const completionRepository = yield* makeCompletionRepository;
    let clock = Date.parse("2026-12-09T16:00:00.000Z");
    const tick = () => {
      clock += 1_000;
      return new Date(clock).toISOString();
    };
    const threads = new Map<string, OrchestrationThread>();
    const caller = ThreadId.makeUnsafe(`${prefix}:coordinator`);

    const insertThread = (id: ThreadId, child: boolean) =>
      Effect.gen(function* () {
        const at = tick();
        yield* sql`INSERT INTO projection_threads
          (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
          VALUES (${id}, 'project', ${id}, ${JSON.stringify({ provider: "codex", model: "test-model" })},
            'approval-required', 'default', ${at}, ${at})`;
        yield* sql`INSERT INTO projection_thread_sessions
          (thread_id, status, provider_name, runtime_mode, active_turn_id, updated_at)
          VALUES (${id}, 'ready', 'codex', 'approval-required', NULL, ${at})`;
        threads.set(id, {
          id,
          title: `Title ${id}`,
          modelSelection: { provider: "codex", model: "test-model" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          parentThreadId: null,
          sidechatSourceThreadId: null,
          archivedAt: null,
          deletedAt: null,
          createdAt: at,
          session: { status: "ready" },
          messages: [],
          latestTurn: null,
          ...(child ? { creationSource: "synara_mcp", sourceThreadId: caller } : {}),
        } as unknown as OrchestrationThread);
      });

    const startTurn = (threadId: ThreadId, turnId: TurnId, messageId: string) =>
      Effect.gen(function* () {
        const at = tick();
        const queued = yield* sql<{ rowId: number }>`SELECT row_id AS "rowId" FROM projection_turns
          WHERE thread_id = ${threadId} AND pending_message_id = ${messageId} AND turn_id IS NULL`;
        if (queued[0]) {
          yield* sql`UPDATE projection_turns SET turn_id = ${turnId}, state = 'running', started_at = ${at}
            WHERE row_id = ${queued[0].rowId}`;
        } else {
          yield* sql`INSERT INTO projection_turns
            (thread_id, turn_id, pending_message_id, state, requested_at, started_at, checkpoint_files_json)
            VALUES (${threadId}, ${turnId}, ${messageId}, 'running', ${at}, ${at}, '[]')`;
        }
        yield* sql`UPDATE projection_threads SET latest_turn_id = ${turnId} WHERE thread_id = ${threadId}`;
        yield* sql`UPDATE projection_thread_sessions SET status = 'running', active_turn_id = ${turnId}
          WHERE thread_id = ${threadId}`;
        const thread = threads.get(threadId)!;
        threads.set(threadId, {
          ...thread,
          session: { status: "running" },
          latestTurn: {
            turnId,
            state: "running",
            requestedAt: at,
            startedAt: at,
            completedAt: null,
            assistantMessageId: null,
          },
        } as unknown as OrchestrationThread);
      });

    const finishTurn = (
      threadId: ThreadId,
      text: string | null,
      state: Exclude<TurnState, "running"> = "completed",
    ) =>
      Effect.gen(function* () {
        const at = tick();
        const thread = threads.get(threadId)!;
        const turnId = thread.latestTurn!.turnId;
        yield* sql`UPDATE projection_turns SET state = ${state}, completed_at = ${at}
          WHERE thread_id = ${threadId} AND turn_id = ${turnId}`;
        yield* sql`UPDATE projection_thread_sessions SET status = 'ready', active_turn_id = NULL
          WHERE thread_id = ${threadId}`;
        threads.set(threadId, {
          ...thread,
          session: { status: "ready" },
          latestTurn: { ...thread.latestTurn!, state, completedAt: at },
          messages: [
            ...thread.messages,
            ...(text === null
              ? []
              : [
                  {
                    id: MessageId.makeUnsafe(`${turnId}:answer`),
                    role: "assistant",
                    text,
                    turnId,
                    streaming: false,
                    source: "native",
                    createdAt: at,
                    updatedAt: at,
                  },
                ]),
          ],
        } as unknown as OrchestrationThread);
        yield* runtime.append({
          type: "turn.completed",
          eventId: EventId.makeUnsafe(`${turnId}:finished`),
          provider: "codex",
          threadId,
          turnId,
          createdAt: at,
          payload: { state: state === "completed" ? "completed" : "failed" },
        });
        yield* runtime.advanceConsumerCursorThrough({
          consumerName: PROVIDER_RUNTIME_INGESTION_CONSUMER,
          throughSequence: yield* runtime.getHighWaterSequence,
          updatedAt: at,
        });
      });

    const dispatched: OrchestrationCommand[] = [];
    const engine = {
      getReadModel: () => Effect.sync(() => ({ threads: [...threads.values()] })),
      getEventHighWaterSequence: sql<{
        sequence: number;
      }>`SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events`.pipe(
        Effect.map((rows) => rows[0]!.sequence),
      ),
      dispatch: (command: OrchestrationCommand) =>
        Effect.gen(function* () {
          dispatched.push(command);
          if (command.type !== "thread.turn.start") return { sequence: 0 };
          yield* sql`INSERT OR IGNORE INTO orchestration_command_receipts
            (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error)
            VALUES (${command.commandId}, 'thread', ${command.threadId}, ${command.createdAt}, 1, 'accepted', NULL)`;
          // An accepted queued start is a pending turn until the provider starts it.
          yield* sql`INSERT INTO projection_turns
            (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
            VALUES (${command.threadId}, NULL, ${command.message.messageId}, 'pending', ${tick()}, '[]')`;
          return { sequence: 1 };
        }),
    } as unknown as OrchestrationEngineShape;
    const snapshotQuery = {
      getThreadShellById: (id: ThreadId) =>
        Effect.sync(() => Option.fromNullishOr(threads.get(id))),
      getThreadDetailById: (id: ThreadId) =>
        Effect.sync(() => Option.fromNullishOr(threads.get(id))),
    } as unknown as ProjectionSnapshotQueryShape;
    const service = yield* makeAwaitThreads({
      snapshotQuery,
      projectionTurns,
      completionRepository,
      orchestrationEngine: engine,
    });

    /** One gateway pass, in the gateway loop's order. */
    const scan = Effect.gen(function* () {
      yield* service.armOrchestratorWaits();
      yield* service.armUntilAnyContinuations();
      yield* service.deliverPending();
    });

    const starts = () =>
      dispatched.filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
          command.type === "thread.turn.start" && command.threadId === caller,
      );
    let processed = 0;
    let callerTurns = 0;
    const callerTurn = (messageId: string) => {
      callerTurns += 1;
      return startTurn(caller, TurnId.makeUnsafe(`${caller}:turn:${callerTurns}`), messageId);
    };
    /** The creator reads every queued update in its own turn and ends it. */
    const processResumes = Effect.gen(function* () {
      while (processed < starts().length) {
        const command = starts()[processed]!;
        processed += 1;
        yield* callerTurn(command.message.messageId);
        yield* scan;
        yield* finishTurn(caller, "noted");
      }
    });
    /** Scans and lets the creator handle updates until nothing new is sent. */
    const settle = Effect.gen(function* () {
      for (let round = 0; round < 20; round += 1) {
        yield* scan;
        const before = starts().length;
        yield* processResumes;
        yield* scan;
        if (starts().length === before && processed === before) return;
      }
      throw new Error("the simulation did not settle");
    });

    const childRuns = new Map<string, number>();
    const createChild = (index: number) =>
      Effect.gen(function* () {
        const id = ThreadId.makeUnsafe(`${prefix}:child:${index}`);
        yield* insertThread(id, true);
        yield* startChildRun(id);
        return id;
      });
    const startChildRun = (id: ThreadId) =>
      Effect.gen(function* () {
        const run = (childRuns.get(id) ?? 0) + 1;
        childRuns.set(id, run);
        yield* startTurn(id, TurnId.makeUnsafe(`${id}:run:${run}`), `${id}:message:${run}`);
      });
    const finishChild = (id: ThreadId) => finishTurn(id, resultText(id, childRuns.get(id)!));

    /** How many creator updates carried each finished child run. */
    const deliveries = () => {
      const counts = new Map<string, number>();
      for (const [id, runs] of childRuns) {
        for (let run = 1; run <= runs; run += 1) {
          const text = resultText(ThreadId.makeUnsafe(id), run);
          counts.set(
            text,
            starts().filter((command) => command.message.text.includes(text)).length,
          );
        }
      }
      return counts;
    };

    yield* insertThread(caller, false);
    return {
      caller,
      service,
      scan,
      settle,
      starts,
      callerTurn,
      finishCaller: (state: Exclude<TurnState, "running"> = "completed") =>
        finishTurn(caller, "coordinating", state),
      createChild,
      startChildRun,
      finishChild,
      resultText,
      deliveries,
    };
  });

/** Every finished child run reached the creator exactly once. */
const expectExactlyOnce = (counts: Map<string, number>, finishedRuns: ReadonlyArray<string>) => {
  for (const text of finishedRuns)
    expect({ text, count: counts.get(text) }).toEqual({ text, count: 1 });
};

layer("orchestrator child completion updates", (it) => {
  it.effect("N children finishing while the creator is idle each notify exactly once", () =>
    Effect.gen(function* () {
      const s = yield* simulator("idle");
      yield* s.callerTurn("idle:user:1");
      const children = [];
      for (let index = 0; index < 5; index += 1) children.push(yield* s.createChild(index));
      yield* s.scan;
      yield* s.finishCaller();
      yield* s.settle;
      expect(s.starts()).toHaveLength(0);

      // Two finish together, then the rest one by one while the creator is idle.
      yield* s.finishChild(children[0]!);
      yield* s.finishChild(children[1]!);
      yield* s.settle;
      for (const child of children.slice(2)) {
        yield* s.finishChild(child);
        yield* s.settle;
      }
      expectExactlyOnce(
        s.deliveries(),
        children.map((child) => s.resultText(child, 1)),
      );
      expect(s.starts()[0]!.message.text).toContain("Synara child thread update");
    }),
  );

  it.effect(
    "children created after the turn already armed a wait still notify (with and without a message)",
    () =>
      Effect.gen(function* () {
        const s = yield* simulator("joined");
        yield* s.callerTurn("joined:user:1");
        const first = yield* s.createChild(0);
        // The first child is armed before its siblings exist (the evidence's 'Integrador (alt)').
        yield* s.scan;
        const siblings = [];
        for (let index = 1; index < 6; index += 1) siblings.push(yield* s.createChild(index));
        yield* s.finishCaller();
        yield* s.scan;
        // A later user turn moves the creator on before any child finishes.
        yield* s.callerTurn("joined:user:2");
        yield* s.scan;
        yield* s.finishCaller();
        yield* s.settle;
        expect(s.starts()).toHaveLength(0);

        yield* s.finishChild(first);
        yield* s.settle;
        // The creator messages the first child again (synara_send_message) in its own turn.
        yield* s.callerTurn("joined:user:3");
        yield* s.startChildRun(first);
        yield* s.scan;
        yield* s.finishCaller();
        yield* s.settle;

        // The siblings finish together while the creator is idle.
        for (const sibling of siblings) yield* s.finishChild(sibling);
        yield* s.settle;
        yield* s.finishChild(first);
        yield* s.settle;

        expectExactlyOnce(s.deliveries(), [
          s.resultText(first, 1),
          s.resultText(first, 2),
          ...siblings.map((sibling) => s.resultText(sibling, 1)),
        ]);
      }),
  );

  it.effect("children that finish while the creator's turn runs notify once after it ends", () =>
    Effect.gen(function* () {
      const s = yield* simulator("busy");
      yield* s.callerTurn("busy:user:1");
      const children = [];
      for (let index = 0; index < 3; index += 1) children.push(yield* s.createChild(index));
      yield* s.scan;
      yield* s.finishChild(children[0]!);
      yield* s.finishChild(children[1]!);
      yield* s.scan;
      expect(s.starts()).toHaveLength(0);
      yield* s.finishCaller();
      yield* s.settle;
      expect(s.starts()).toHaveLength(1);
      // The last child finishes while the update's own turn is running.
      yield* s.callerTurn("busy:user:2");
      yield* s.scan;
      yield* s.finishChild(children[2]!);
      yield* s.scan;
      yield* s.finishCaller();
      yield* s.settle;
      expectExactlyOnce(
        s.deliveries(),
        children.map((child) => s.resultText(child, 1)),
      );
    }),
  );

  it.effect(
    "a child created and finished before the next scan, after the turn moved on, still notifies",
    () =>
      Effect.gen(function* () {
        const s = yield* simulator("unseen");
        yield* s.callerTurn("unseen:user:1");
        const armed = yield* s.createChild(0);
        yield* s.scan;
        // Created at the end of the turn and finished before any scan saw it.
        const fast = yield* s.createChild(1);
        yield* s.finishCaller();
        yield* s.finishChild(fast);
        yield* s.callerTurn("unseen:user:2");
        yield* s.scan;
        yield* s.finishCaller();
        yield* s.settle;
        yield* s.finishChild(armed);
        yield* s.settle;
        expectExactlyOnce(s.deliveries(), [s.resultText(armed, 1), s.resultText(fast, 1)]);
      }),
  );

  it.effect(
    "a child created while the creator's wait is dispatching is armed by the resume turn",
    () =>
      Effect.gen(function* () {
        const s = yield* simulator("deferred");
        yield* s.callerTurn("deferred:user:1");
        const first = yield* s.createChild(0);
        yield* s.scan;
        yield* s.finishCaller();
        yield* s.finishChild(first);
        yield* s.scan;
        expect(s.starts()).toHaveLength(1);
        // Thread creation can land after the turn that requested it has ended.
        const late = yield* s.createChild(1);
        yield* s.scan;
        const sql = yield* SqlClient.SqlClient;
        const markers = yield* sql<{ kind: string; consumed: string | null }>`
        SELECT kind, consumed_turn_id AS consumed FROM agent_gateway_notices
        WHERE thread_id = ${s.caller}`;
        expect(markers).toEqual([{ kind: AUTO_ARM_DEFERRED_MARKER, consumed: expect.any(String) }]);
        yield* s.finishChild(late);
        yield* s.settle;
        expectExactlyOnce(s.deliveries(), [s.resultText(first, 1), s.resultText(late, 1)]);
      }),
  );

  it.effect("child updates and other continuations have separate hourly caps", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const budget = yield* makeAutoContinuationBudget;
      const caller = "budget:coordinator";
      const recent = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const insert = (index: number, auto: boolean) =>
        sql`INSERT INTO agent_gateway_waits
          (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at, state, settled_at)
          VALUES (${`budget:${auto ? "auto" : "explicit"}:${index}`}, ${caller}, ${`budget:turn:${auto ? "a" : "e"}:${index}`},
            ${auto ? '{"auto":true,"threadIds":[],"until":"any"}' : "{}"}, '[]', 0, ${recent}, 'dispatched', ${recent})`;
      const admit = (childUpdate: boolean) =>
        budget
          .admit({ threadId: caller, continuationId: "budget:next", childUpdate })
          .pipe(Effect.map((verdict) => verdict.allowed));
      for (let index = 0; index < AUTO_CONTINUATIONS_PER_WINDOW; index += 1)
        yield* insert(index, true);
      // Child updates never use up the cap of explicit continuations.
      expect(yield* admit(false)).toBe(true);
      for (let index = 0; index < AUTO_CONTINUATIONS_PER_WINDOW; index += 1)
        yield* insert(index, false);
      expect(yield* admit(false)).toBe(false);
      expect(yield* admit(true)).toBe(true);
      for (
        let index = AUTO_CONTINUATIONS_PER_WINDOW;
        index < AUTO_CHILD_UPDATES_PER_WINDOW;
        index += 1
      )
        yield* insert(index, true);
      // A creator/child ping-pong still stops at the child-update cap.
      expect(yield* admit(true)).toBe(false);
    }),
  );
});
