// FILE: maintenanceAudit.test.ts
// Purpose: Verifies the target-side guard for relayed maintenance calls (UPD-06):
//          allowlist, confirmRestart, install cooldown, hourly budget and the audit line.
// Layer: server transport unit tests

import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

import { WS_METHODS } from "@synara/contracts";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MAINTENANCE_ACTIONS_PER_HOUR,
  MAINTENANCE_AUDIT_FILE,
  MAINTENANCE_INSTALL_COOLDOWN_MS,
  type MaintenanceAuditRecord,
  makeMaintenanceAuditFileSink,
  makeMaintenanceRelayGuard,
  PeerMaintenanceRelayGuard,
} from "./maintenanceAudit";

const install = { action: "install", confirmRestart: true, expectedVersion: "1.2.3" };

function makeHarness() {
  let clock = 1_000_000;
  const records: MaintenanceAuditRecord[] = [];
  const guard = makeMaintenanceRelayGuard({
    audit: (record) => Effect.sync(() => void records.push(record)),
    now: () => clock,
  });
  const call = (method: string, payload: unknown, peerId = "peer-1", result: unknown = "done") =>
    Effect.runPromiseExit(guard.guard(peerId, method, payload, Effect.succeed(result)));
  return {
    records,
    call,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const failureCode = (exit: Exit.Exit<unknown, unknown>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  return JSON.stringify(exit).match(/"code":"(maintenance_[a-z_]+)"/)?.[1];
};

describe("makeMaintenanceRelayGuard", () => {
  it("refuses a method outside the bridge allowlist", async () => {
    const { call, records } = makeHarness();
    expect(failureCode(await call(WS_METHODS.serverUpdateSettings, {}))).toBe(
      "maintenance_not_allowlisted",
    );
    expect(failureCode(await call("server.somethingNew", {}))).toBe("maintenance_not_allowlisted");
    expect(records).toEqual([]);
  });

  it("lets reads through without counting or auditing them", async () => {
    const { call, records } = makeHarness();
    for (let index = 0; index < MAINTENANCE_ACTIONS_PER_HOUR + 2; index += 1) {
      expect(await call(WS_METHODS.serverDesktopUpdateStatus, {})).toEqual(Exit.succeed("done"));
      expect(await call(WS_METHODS.serverGetMaintenanceInventory, {})).toEqual(
        Exit.succeed("done"),
      );
    }
    expect(records).toEqual([]);
  });

  it("requires confirmRestart on install", async () => {
    const { call, records } = makeHarness();
    const exit = await call(WS_METHODS.serverDesktopUpdate, {
      action: "install",
      expectedVersion: "1.2.3",
    });
    expect(failureCode(exit)).toBe("maintenance_confirm_required");
    expect(records.map((record) => record.result)).toEqual(["maintenance_confirm_required"]);
  });

  it("refuses a second install within two minutes, from any peer", async () => {
    const { call, advance } = makeHarness();
    expect(await call(WS_METHODS.serverDesktopUpdate, install)).toEqual(Exit.succeed("done"));
    advance(MAINTENANCE_INSTALL_COOLDOWN_MS - 1);
    const second = await call(WS_METHODS.serverDesktopUpdate, install, "peer-2");
    expect(failureCode(second)).toBe("maintenance_install_cooldown");
    expect(JSON.stringify(second)).toContain('"retryAfterMs":1');
    advance(1);
    expect(await call(WS_METHODS.serverDesktopUpdate, install, "peer-2")).toEqual(
      Exit.succeed("done"),
    );
  });

  it("lets the restartToken acknowledgement complete the admitted install", async () => {
    const { call } = makeHarness();
    expect(await call(WS_METHODS.serverDesktopUpdate, install)).toEqual(Exit.succeed("done"));
    expect(
      await call(WS_METHODS.serverDesktopUpdate, { ...install, restartToken: "token-1" }),
    ).toEqual(Exit.succeed("done"));
  });

  it("allows six maintenance actions per peer per hour", async () => {
    const { call, advance } = makeHarness();
    for (let index = 0; index < MAINTENANCE_ACTIONS_PER_HOUR; index += 1) {
      expect(await call(WS_METHODS.serverUpdateProvider, { provider: "codex" })).toEqual(
        Exit.succeed("done"),
      );
      advance(60_000);
    }
    expect(failureCode(await call(WS_METHODS.serverDesktopUpdate, { action: "check" }))).toBe(
      "maintenance_rate_limited",
    );
    // Another peer has its own budget.
    expect(await call(WS_METHODS.serverDesktopUpdate, { action: "check" }, "peer-2")).toEqual(
      Exit.succeed("done"),
    );
    // The window slides: the oldest action leaves it after an hour.
    advance(60 * 60_000 - MAINTENANCE_ACTIONS_PER_HOUR * 60_000);
    expect(await call(WS_METHODS.serverDesktopUpdate, { action: "check" })).toEqual(
      Exit.succeed("done"),
    );
  });

  it("audits the outcome with only the allowed fields", async () => {
    const { call, records } = makeHarness();
    await call(
      WS_METHODS.serverDesktopUpdate,
      { ...install, interruptRunning: true, note: "/Users/someone/secret-project" },
      "peer-1",
      { accepted: false },
    );
    await call(WS_METHODS.serverUpdateProvider, { provider: "codex", instanceId: "my-project" });
    await Effect.runPromiseExit(
      makeMaintenanceRelayGuard({
        audit: (record) => Effect.sync(() => void records.push(record)),
      }).guard(
        "peer-3",
        WS_METHODS.serverDesktopUpdate,
        { action: "check" },
        Effect.fail(new Error("/private/path failed")),
      ),
    );
    expect(records.map(({ ts: _ts, ...rest }) => rest)).toEqual([
      {
        callerKind: "peer",
        peerId: "peer-1",
        method: WS_METHODS.serverDesktopUpdate,
        action: "install",
        expectedVersion: "1.2.3",
        result: "not_accepted",
      },
      {
        callerKind: "peer",
        peerId: "peer-1",
        method: WS_METHODS.serverUpdateProvider,
        action: "codex",
        expectedVersion: null,
        result: "ok",
      },
      {
        callerKind: "peer",
        peerId: "peer-3",
        method: WS_METHODS.serverDesktopUpdate,
        action: "check",
        expectedVersion: null,
        result: "error",
      },
    ]);
    expect(JSON.stringify(records)).not.toMatch(/secret-project|my-project|private\/path/);
  });

  it("refuses every call by default when no guard is wired", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const guard = yield* PeerMaintenanceRelayGuard;
        return yield* guard.guard("peer-1", WS_METHODS.serverDesktopUpdateStatus, {}, Effect.void);
      }),
    );
    expect(failureCode(exit)).toBe("maintenance_not_allowlisted");
  });
});

describe("makeMaintenanceAuditFileSink", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await FS.mkdtemp(Path.join(OS.tmpdir(), "synara-maintenance-audit-"));
  });

  afterEach(async () => {
    await FS.rm(directory, { recursive: true, force: true });
  });

  it("appends one JSON line per record in the flavor's logs directory", async () => {
    const logsDir = Path.join(directory, "logs");
    const sink = makeMaintenanceAuditFileSink(logsDir);
    const record: MaintenanceAuditRecord = {
      ts: "2026-12-09T00:00:00.000Z",
      callerKind: "peer",
      peerId: "peer-1",
      method: WS_METHODS.serverDesktopUpdate,
      action: "install",
      expectedVersion: "1.2.3",
      result: "maintenance_install_cooldown",
    };
    await Effect.runPromise(sink(record));
    await Effect.runPromise(sink({ ...record, result: "ok" }));
    const lines = (await FS.readFile(Path.join(logsDir, MAINTENANCE_AUDIT_FILE), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines).toEqual([record, { ...record, result: "ok" }]);
    expect(Object.keys(lines[0]).toSorted()).toEqual(
      ["action", "callerKind", "expectedVersion", "method", "peerId", "result", "ts"].toSorted(),
    );
  });
});
