// FEAT-10 (#144/#267): end-to-end leak audit. An agent asks for a secret, the
// owner fulfils it, and the provider echoes the value in its output. The value
// may exist only in the request's temporary file, which end of turn deletes.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_MODEL_BY_PROVIDER,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  WS_METHODS,
} from "@synara/contracts";
import { Effect, Layer, Logger, Option, ServiceMap, Stream } from "effect";

import { ServerConfig } from "../src/config.ts";
import { makeOwnerThreadDiagnosticReader } from "../src/diagnostics/ownerThreadDiagnostics.ts";
import type { TurnProcessingQuiescedReceipt } from "../src/orchestration/Services/RuntimeReceiptBus.ts";
import {
  SecretRequestService,
  SecretRequestServiceLive,
} from "../src/secrets/SecretRequestService.ts";
import { makeSecretValueRegistry, SECRET_REDACTION } from "../src/secrets/secretValueRegistry.ts";
import { provideWsConnectionSession } from "../src/wsConnectionSessions.ts";
import { makeSecretRequestRpcHandlers } from "../src/wsSecretRequestRpc.ts";
import { makeOrchestrationIntegrationHarness } from "./OrchestrationEngineHarness.integration.ts";

// Fake value only; never a real secret.
const FAKE_SECRET = "fake-leak-audit-value-7Q2xK9";
const PROJECT_ID = ProjectId.makeUnsafe("project-secret-leak");
const THREAD_ID = ThreadId.makeUnsafe("thread-secret-leak");
const TURN_ID = "turn-secret-leak";
const OWNER_SESSION = {
  role: "owner" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "owner" },
};

const runtimeBase = (eventId: string) => ({
  eventId: EventId.makeUnsafe(eventId),
  provider: "codex" as const,
  createdAt: new Date().toISOString(),
  threadId: THREAD_ID,
  turnId: TURN_ID,
});

// The test fiber (RPC, request service) and the harness runtime log here.
const logs: string[] = [];
const logger = Logger.make((options) => {
  logs.push(Logger.formatSimple.log(options));
});

/** Every file under `dir` whose bytes contain `needle`, except `allowed`. */
function filesContaining(dir: string, needle: string, allowed: string): string[] {
  const bytes = Buffer.from(needle, "utf8");
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => file !== allowed && fs.readFileSync(file).includes(bytes));
}

/** Every row of every SQLite table, as text (blobs decoded as UTF-8). */
function dumpTables(dbPath: string): Record<string, string> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name));
    return Object.fromEntries(
      tables.map((table) => [
        table,
        JSON.stringify(db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all(), (_, v) =>
          v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : v,
        ),
      ]),
    );
  } finally {
    db.close();
  }
}

it.live("keeps a fulfilled secret out of events, SQLite, logs, memory and diagnostics", () =>
  Effect.gen(function* () {
    const { registry, clear } = makeSecretValueRegistry();
    yield* Effect.addFinalizer(() => Effect.sync(clear));
    const harness = yield* Effect.acquireRelease(
      makeOrchestrationIntegrationHarness({ secretValues: registry, logger }),
      (h) => h.dispose,
    );
    const secretRequests = ServiceMap.get(
      yield* Layer.build(
        SecretRequestServiceLive.pipe(
          Layer.provide(ServerConfig.layerTest(harness.workspaceDir, harness.rootDir)),
        ),
      ),
      SecretRequestService,
    );

    // Project and thread.
    const modelSelection = { provider: "codex" as const, model: DEFAULT_MODEL_BY_PROVIDER.codex };
    const createdAt = new Date().toISOString();
    yield* harness.engine.dispatch({
      type: "project.create",
      commandId: CommandId.makeUnsafe("cmd-secret-project"),
      projectId: PROJECT_ID,
      title: "Secret leak audit",
      workspaceRoot: harness.workspaceDir,
      defaultModelSelection: modelSelection,
      createdAt,
    });
    yield* harness.engine.dispatch({
      type: "thread.create",
      commandId: CommandId.makeUnsafe("cmd-secret-thread"),
      threadId: THREAD_ID,
      projectId: PROJECT_ID,
      title: "Secret leak audit",
      modelSelection,
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: null,
      worktreePath: harness.workspaceDir,
      createdAt,
    });

    // 1. The tool asks; the owner answers over the owner-only RPC.
    const request = yield* secretRequests.create({
      threadId: THREAD_ID,
      label: "Deploy token",
      reason: "deploy",
    });
    const handlers = makeSecretRequestRpcHandlers({ secretRequests, secretValues: registry });
    yield* provideWsConnectionSession(
      handlers[WS_METHODS.secretRequestFulfill]({
        id: request.id,
        delivery: "file",
        value: FAKE_SECRET,
      }),
      OWNER_SESSION,
    );
    const secretFile = secretRequests.filePathOf(request.id)!;
    assert.equal(fs.readFileSync(secretFile, "utf8"), FAKE_SECRET);

    // The provider echoes the value: split across deltas, in tool output, in a warning.
    yield* harness.adapterHarness!.queueTurnResponseForNextSession({
      events: [
        { type: "turn.started", ...runtimeBase("evt-leak-started") },
        {
          type: "content.delta",
          ...runtimeBase("evt-leak-delta-1"),
          itemId: "item-leak-message",
          payload: { streamKind: "assistant_text", delta: "Using fake-leak-audit" },
        },
        {
          type: "content.delta",
          ...runtimeBase("evt-leak-delta-2"),
          itemId: "item-leak-message",
          payload: { streamKind: "assistant_text", delta: "-value-7Q2xK9 to deploy." },
        },
        {
          type: "item.completed",
          ...runtimeBase("evt-leak-command"),
          itemId: "item-leak-command",
          payload: {
            itemType: "command_execution",
            status: "completed",
            title: "Run deploy",
            detail: `$ cat secret\n${FAKE_SECRET}\n`,
            data: { command: `deploy --token ${FAKE_SECRET}` },
          },
        },
        {
          type: "runtime.warning",
          ...runtimeBase("evt-leak-warning"),
          payload: { message: `token ${FAKE_SECRET} expires soon` },
        },
        {
          type: "turn.completed",
          ...runtimeBase("evt-leak-completed"),
          payload: { state: "completed" },
        },
      ],
    });
    yield* harness.engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.makeUnsafe("cmd-secret-turn"),
      threadId: THREAD_ID,
      message: {
        messageId: MessageId.makeUnsafe("msg-secret-user"),
        role: "user",
        text: "Deploy with the token you requested.",
        attachments: [],
      },
      modelSelection,
      interactionMode: "default",
      runtimeMode: "full-access",
      createdAt: new Date().toISOString(),
    });
    yield* harness.waitForReceipt(
      (receipt): receipt is TurnProcessingQuiescedReceipt =>
        receipt.type === "turn.processing.quiesced" && receipt.threadId === THREAD_ID,
    );
    const thread = yield* harness.waitForThread(THREAD_ID, (entry) =>
      entry.messages.some((message) => message.role === "assistant" && message.streaming === false),
    );
    // The echo arrived, masked.
    assert.include(
      thread.messages.find((message) => message.role === "assistant")?.text ?? "",
      `Using ${SECRET_REDACTION} to deploy.`,
    );

    // 2. Sweep every sink.
    const recordedEvents = JSON.stringify(
      Array.from(yield* Stream.runCollect(harness.engine.readEvents(0))),
    );
    const snapshot = JSON.stringify(yield* harness.snapshotQuery.getSnapshot());
    const readDiagnostics = makeOwnerThreadDiagnosticReader({
      eventStore: harness.eventStore,
      providerRuntimeEvents: harness.providerRuntimeEvents,
      requireThreadShell: (threadId) =>
        harness.snapshotQuery
          .getThreadShellById(ThreadId.makeUnsafe(threadId))
          .pipe(
            Effect.flatMap(
              Option.match({ onNone: () => Effect.die("missing"), onSome: Effect.succeed }),
            ),
          ),
    });
    const diagnostics = JSON.stringify([
      yield* readDiagnostics({ source: "events", threadId: THREAD_ID, payloadMode: "full" }),
      yield* readDiagnostics({ source: "runtime", threadId: THREAD_ID, includeDetails: true }),
    ]);
    // The harness holds SQLite exclusively; close it (idempotent) to read every table.
    yield* harness.dispose;
    const tables = dumpTables(harness.dbPath);

    assert.notInclude(recordedEvents, FAKE_SECRET);
    assert.notInclude(snapshot, FAKE_SECRET);
    assert.notInclude(diagnostics, FAKE_SECRET);
    assert.notInclude(logs.join("\n"), FAKE_SECRET);
    assert.deepEqual(
      Object.keys(tables).filter((table) => tables[table]!.includes(FAKE_SECRET)),
      [],
    );
    // Project memory (Mind) lives in these tables; the sweep must have reached them.
    assert.isTrue(Object.keys(tables).some((table) => table.startsWith("mind_")));
    // Non-vacuous: the masked echo was journaled and is visible to the sweep.
    assert.isTrue(Object.values(tables).some((rows) => rows.includes(SECRET_REDACTION)));
    assert.include(diagnostics, SECRET_REDACTION);
    // Raw bytes too: database, WAL, logs and any other state file.
    assert.deepEqual(filesContaining(harness.rootDir, FAKE_SECRET, secretFile), []);

    // 3. Files survive a normal turn. Explicit revocation removes the only copy.
    yield* secretRequests.endTurn(THREAD_ID);
    assert.isTrue(fs.existsSync(secretFile));
    yield* secretRequests.cancel(request.id);
    assert.isFalse(fs.existsSync(secretFile));
    assert.deepEqual(filesContaining(harness.rootDir, FAKE_SECRET, ""), []);
  }).pipe(
    Effect.scoped,
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    Effect.provide(NodeServices.layer),
  ),
);
