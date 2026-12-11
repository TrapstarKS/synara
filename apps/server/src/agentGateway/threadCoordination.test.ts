import { it } from "@effect/vitest";
import {
  ThreadId,
  ThreadCoordinationListResult,
  type CoordinatorQuestion,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
} from "@synara/contracts";
import { Effect, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { makeNoticeRepository } from "./noticeRepository.ts";
import { makeThreadCoordination } from "./threadCoordination.ts";

const now = "2026-10-01T10:00:00.000Z";
const layer = it.layer(SqlitePersistenceMemory);

const harness = (prefix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const caller = ThreadId.makeUnsafe(`${prefix}:caller`);
    const child = ThreadId.makeUnsafe(`${prefix}:child`);
    const waitId = `${prefix}:wait`;
    const scopes: { threadId: string; waitId: string }[] = [];
    const dispatched: OrchestrationCommand[] = [];
    let shellReads = 0;
    let questions: readonly CoordinatorQuestion[] = [];
    const childShell = {
      id: child,
      title: "Executor review",
      modelSelection: { provider: "codex", model: "fixture" },
      session: { activeTurnId: `${prefix}:other-run`, providerName: "codex" },
      latestTurn: { turnId: `${prefix}:other-run` },
      hasPendingApprovals: true,
    } as unknown as OrchestrationThreadShell;
    yield* sql`INSERT INTO projection_threads
    (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
    VALUES (${caller}, 'project', 'Coordinator', '{"provider":"codex","model":"fixture"}', 'approval-required', 'default', ${now}, ${now})`;
    yield* sql`INSERT INTO agent_gateway_waits
    (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at)
    VALUES (${waitId}, ${caller}, ${`${prefix}:source`}, ${JSON.stringify({ threadIds: [child] })},
      ${JSON.stringify([{ pin: { threadId: child, runId: null, messageId: `${prefix}:request` }, result: null }])}, 0, ${now})`;
    const service = yield* makeThreadCoordination({
      snapshotQuery: {
        getThreadShellsByIds: () =>
          Effect.sync(() => {
            shellReads++;
            return [childShell];
          }),
      },
      orchestrationEngine: {
        dispatch: (command: OrchestrationCommand) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: 0 };
          }),
      },
      questions: {
        list: () => Effect.sync(() => questions),
        answerHuman: () => Effect.succeed({ accepted: true }),
        cancelForWait: (scope) =>
          Effect.sync(() => {
            scopes.push(scope);
          }),
      },
    });
    return {
      sql,
      caller,
      child,
      waitId,
      service,
      scopes,
      dispatched,
      childShell,
      shellReads: () => shellReads,
      setQuestions: (value: readonly CoordinatorQuestion[]) => {
        questions = value;
      },
    };
  });

const unfinished = (threadId: string, messageId: string) => ({
  pin: { threadId, runId: null, messageId },
  result: null,
});

layer("thread coordination views", (it) => {
  it.effect("reads exact pending targets without borrowing a later run's approval or success", () =>
    Effect.gen(function* () {
      const h = yield* harness("exact-view");
      let view = yield* h.service.list({ threadId: h.caller });
      expect(view.waits[0]?.targets[0]?.state).toBe("queued");
      yield* h.sql`INSERT INTO projection_turns
      (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
      VALUES (${h.child}, 'expected-run', 'exact-view:request', 'completed', ${now}, '[]')`;
      view = yield* h.service.list({ threadId: h.caller });
      expect(view.waits[0]?.targets[0]).toMatchObject({ runId: "expected-run", state: "pending" });
      expect(h.shellReads()).toBe(2);
      expect(Schema.decodeUnknownSync(ThreadCoordinationListResult)(view)).toEqual(view);
    }),
  );

  it.effect("shows a re-delegated thread once and keeps overlapping waits to one live card", () =>
    Effect.gen(function* () {
      const h = yield* harness("dedupe-view");
      const pin = (messageId: string) => ({
        pin: { threadId: h.child, runId: null, messageId },
        result: null,
      });
      // Three follow-ups to the same worker landed in one wait as separate pins.
      yield* h.sql`UPDATE agent_gateway_waits SET targets_json = ${JSON.stringify([
        pin("dedupe-view:request"),
        pin("dedupe-view:follow-up-1"),
        pin("dedupe-view:follow-up-2"),
      ])} WHERE wait_id = ${h.waitId}`;
      // An older, already frozen continuation still lists the same thread as unfinished.
      yield* h.sql`INSERT INTO agent_gateway_waits
        (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence,
          created_at, state, dispatch_json)
        VALUES ('dedupe-view:resume', ${h.caller}, 'dedupe-view:older-turn', '{"threadIds":[]}',
          ${JSON.stringify([pin("dedupe-view:old-request"), pin("dedupe-view:old-follow-up")])}, 0,
          '2026-10-01T09:00:00.000Z', 'dispatching', '{"message":{"messageId":"dedupe-view:wake"}}')`;
      const view = yield* h.service.list({ threadId: h.caller });
      expect(view.waits.map((wait) => [wait.waitId, wait.targets.length])).toEqual([[h.waitId, 1]]);
      expect(view.waits[0]!.targets[0]).toMatchObject({
        threadId: h.child,
        messageId: "dedupe-view:follow-up-2",
      });
    }),
  );

  it.effect("keeps internal answer waits private and allows only the exact caller to cancel", () =>
    Effect.gen(function* () {
      const h = yield* harness("scoped-view");
      yield* h.sql`INSERT INTO agent_gateway_waits
      (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at)
      VALUES ('internal-answer-view', ${h.caller}, 'internal-turn', '{"kind":"coordinator-answer"}', '[]', 0, ${now})`;
      expect((yield* h.service.list({})).waits.map((wait) => wait.waitId)).toContain(h.waitId);
      expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(1);
      expect(yield* h.service.cancelWait({ threadId: h.child, waitId: h.waitId })).toEqual({
        accepted: false,
      });
      expect(h.scopes).toHaveLength(0);
      expect(yield* h.service.cancelWait({ threadId: h.caller, waitId: h.waitId })).toEqual({
        accepted: true,
      });
      expect(h.scopes).toEqual([{ threadId: h.caller, waitId: h.waitId }]);
      expect(yield* h.service.cancelWait({ threadId: h.caller, waitId: h.waitId })).toEqual({
        accepted: false,
      });
      expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(0);
    }),
  );

  it.effect("cancelling a card also cancels older waits hidden behind it, and only those", () =>
    Effect.gen(function* () {
      const h = yield* harness("hidden-cancel");
      const older = "2026-10-01T09:00:00.000Z";
      // An older wait for the same worker: the panel hides it behind the newer card.
      yield* h.sql`INSERT INTO agent_gateway_waits
        (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at)
        VALUES ('hidden-cancel:older', ${h.caller}, 'hidden-cancel:older-turn', '{}',
          ${JSON.stringify([unfinished(h.child, "hidden-cancel:old-request")])}, 0, ${older})`;
      // An older wait that also covers another thread stays visible and stays armed.
      yield* h.sql`INSERT INTO agent_gateway_waits
        (wait_id, caller_thread_id, caller_turn_id, request_json, targets_json, registered_sequence, created_at)
        VALUES ('hidden-cancel:other', ${h.caller}, 'hidden-cancel:other-turn', '{}',
          ${JSON.stringify([
            unfinished(h.child, "hidden-cancel:other-request"),
            unfinished("hidden-cancel:other-child", "hidden-cancel:other-child-request"),
          ])}, 0, ${older})`;
      expect((yield* h.service.list({ threadId: h.caller })).waits.map((w) => w.waitId)).toEqual([
        h.waitId,
        "hidden-cancel:other",
      ]);

      expect(yield* h.service.cancelWait({ threadId: h.caller, waitId: h.waitId })).toEqual({
        accepted: true,
      });
      const states = yield* h.sql<{ waitId: string; state: string }>`
        SELECT wait_id AS "waitId", state FROM agent_gateway_waits
        WHERE caller_thread_id = ${h.caller} ORDER BY wait_id`;
      expect(states).toEqual([
        { waitId: "hidden-cancel:older", state: "cancelled" },
        { waitId: "hidden-cancel:other", state: "waiting" },
        { waitId: h.waitId, state: "cancelled" },
      ]);
      expect((yield* h.service.list({ threadId: h.caller })).waits.map((w) => w.waitId)).toEqual([
        "hidden-cancel:other",
      ]);
      const notices = yield* makeNoticeRepository;
      expect(
        (yield* notices.listPending(h.caller)).map((notice) => notice.dedupeKey).toSorted(),
      ).toEqual([`wait:hidden-cancel:older:cancelled`, `wait:${h.waitId}:cancelled`]);
    }),
  );

  it.effect("a panel-cancelled wait leaves one notice", () =>
    Effect.gen(function* () {
      const h = yield* harness("panel-notice");
      const notices = yield* makeNoticeRepository;
      expect(yield* h.service.cancelWait({ threadId: h.caller, waitId: h.waitId })).toEqual({
        accepted: true,
      });
      expect(yield* h.service.cancelWait({ threadId: h.caller, waitId: h.waitId })).toEqual({
        accepted: false,
      });
      const pending = yield* notices.listPending(h.caller);
      expect(pending.map((notice) => notice.dedupeKey)).toEqual([`wait:${h.waitId}:cancelled`]);
      expect(JSON.parse(pending[0]!.payloadJson)).toEqual({
        waitId: h.waitId,
        reason: "the user cancelled the wait from the coordination panel",
      });
      const activities = h.dispatched.flatMap((command) =>
        command.type === "thread.activity.append" ? [command.activity] : [],
      );
      expect(activities.map(({ summary, payload }) => ({ summary, payload }))).toEqual([
        {
          summary: "Thread wait cancelled: no automatic continuation",
          payload: {
            waitId: h.waitId,
            detail:
              "The wait was cancelled from the coordination panel. This thread will not continue automatically; send a message to continue it. Delegated threads keep working.",
          },
        },
      ]);
    }),
  );

  it.effect(
    "removes the wait card once its exact continuation starts and refuses stale cancellation",
    () =>
      Effect.gen(function* () {
        const h = yield* harness("started-view");
        yield* h.sql`UPDATE agent_gateway_waits SET state = 'dispatched',
      dispatch_json = '{"message":{"messageId":"started-wake"}}' WHERE wait_id = ${h.waitId}`;
        expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(1);
        yield* h.sql`INSERT INTO projection_turns
      (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
      VALUES (${h.caller}, 'started-native-run', 'started-wake', 'running', ${now}, '[]')`;
        expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(0);
        expect(yield* h.service.cancelWait({ threadId: h.caller, waitId: h.waitId })).toEqual({
          accepted: false,
        });
        expect(h.scopes).toHaveLength(0);
      }),
  );

  it.effect("removes a delivered card once the continuation was steered into a live turn", () =>
    Effect.gen(function* () {
      const h = yield* harness("steered-view");
      yield* h.sql`UPDATE agent_gateway_waits SET state = 'dispatched', settled_at = ${now},
      dispatch_json = '{"message":{"messageId":"steered-wake"}}' WHERE wait_id = ${h.waitId}`;
      expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(1);
      yield* h.sql`INSERT INTO projection_thread_messages
      (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, starts_new_turn)
      VALUES ('steered-wake', ${h.caller}, 'live-run', 'user', 'results', 0, ${now}, ${now}, 0)`;
      expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(0);
    }),
  );

  it.effect("removes a delivered card once the caller moved on, but not while it is queued", () =>
    Effect.gen(function* () {
      const h = yield* harness("moved-on-view");
      const later = "2026-10-01T10:05:00.000Z";
      yield* h.sql`UPDATE agent_gateway_waits SET state = 'dispatched', settled_at = ${now},
      dispatch_json = '{"message":{"messageId":"moved-on-wake"}}' WHERE wait_id = ${h.waitId}`;
      // The continuation waits in the queue behind newer work: the card stays.
      yield* h.sql`INSERT INTO orchestration_events
        (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, actor_kind, payload_json, metadata_json)
        VALUES (9001, 'moved-on-queued', 'thread', ${h.caller}, 1, 'thread.turn-queued', ${now},
          'moved-on-queued', 'server', '{}', '{}')`;
      yield* h.sql`INSERT INTO queued_turn_promotions
        (queued_event_sequence, thread_id, message_id, dispatch_mode, state, created_at, updated_at)
        VALUES (9001, ${h.caller}, 'moved-on-wake', 'queue', 'queued', ${now}, ${now})`;
      yield* h.sql`INSERT INTO projection_turns
      (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
      VALUES (${h.caller}, 'moved-on-newer', 'user-message', 'completed', ${later}, '[]')`;
      expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(1);
      // Nothing holds it any more and the caller has newer turns: no continuation turn is coming.
      yield* h.sql`UPDATE queued_turn_promotions SET state = 'cancelled' WHERE queued_event_sequence = 9001`;
      expect((yield* h.service.list({ threadId: h.caller })).waits).toHaveLength(0);
    }),
  );

  it.effect("does not count a followed restart-cut run as interrupted while the wait waits", () =>
    Effect.gen(function* () {
      const h = yield* harness("cut-view");
      yield* h.sql`INSERT INTO projection_turns
      (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
      VALUES (${h.child}, 'cut-run', 'cut-view:request', 'interrupted', ${now}, '[]')`;
      let view = yield* h.service.list({ threadId: h.caller });
      expect(view.waits[0]?.targets[0]).toMatchObject({ runId: "cut-run", state: "pending" });
      (h.childShell as { session: { status?: string } }).session.status = "running";
      view = yield* h.service.list({ threadId: h.caller });
      expect(view.waits[0]?.targets[0]?.state).toBe("running");
    }),
  );
});
