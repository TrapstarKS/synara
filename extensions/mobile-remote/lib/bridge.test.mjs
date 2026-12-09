import test from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_DEADLINE_ENV,
  BRIDGE_DEADLINE_MS,
  bridgeBackoffDelay,
  bridgeDeadlineMs,
  superviseBridgeLink,
} from "./bridge.mjs";

test("bridge backoff grows exponentially with jitter up to its cap", () => {
  const floor = (attempt) => bridgeBackoffDelay(attempt, { random: () => 0 });
  const top = (attempt) => bridgeBackoffDelay(attempt, { random: () => 1 });
  assert.deepEqual([0, 1, 2, 3, 4].map(floor), [500, 1000, 2000, 4000, 8000]);
  assert.deepEqual([0, 1, 2, 3, 4].map(top), [1000, 2000, 4000, 8000, 16000]);
  assert.equal(floor(40), 30_000);
  assert.equal(top(40), 60_000);
  assert.equal(bridgeBackoffDelay(3, { random: () => 0.5 }), 6000);
});

test("bridge deadline comes from env only when sane", () => {
  assert.equal(bridgeDeadlineMs({}), BRIDGE_DEADLINE_MS);
  assert.equal(bridgeDeadlineMs({ [BRIDGE_DEADLINE_ENV]: "6000" }), 6000);
  for (const value of ["abc", "1000", "999999", "1.5e3", "-5"])
    assert.equal(bridgeDeadlineMs({ [BRIDGE_DEADLINE_ENV]: value }), BRIDGE_DEADLINE_MS, value);
});

/** A supervised link over a fake transport; the test drives each attempt by hand. */
function harness(t, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
  const attempts = [];
  const states = [];
  const link = superviseBridgeLink({
    deadlineMs: 6000,
    backoff: { random: () => 0 },
    ...options,
    connect(session) {
      const attempt = { session, at: Date.now(), pings: 0, terminated: false };
      attempts.push(attempt);
      return {
        ping: () => attempt.pings++,
        terminate: () => (attempt.terminated = true),
      };
    },
    onState: (event) => states.push(event),
  });
  t.after(() => link.stop());
  return { link, attempts, states, tick: (ms) => t.mock.timers.tick(ms) };
}

test("bridge heartbeat marks the link offline within its deadline", (t) => {
  const { link, attempts, states, tick } = harness(t);
  attempts[0].session.opened();
  assert.equal(link.state, "online");
  tick(2000);
  assert.equal(attempts[0].pings, 1);
  // Any frame or pong pushes the deadline back.
  tick(3000);
  attempts[0].session.heard();
  tick(5999);
  assert.equal(link.state, "online");
  assert.equal(attempts[0].terminated, false);
  tick(1);
  assert.equal(attempts[0].terminated, true);
  assert.equal(link.state, "offline");
  assert.equal(states.at(-1).at, 11_000);
  // The socket's own close after terminate is stale and changes nothing.
  attempts[0].session.closed();
  assert.equal(attempts.length, 1);
  tick(500);
  assert.equal(attempts.length, 2);
  assert.deepEqual(
    states.map(({ state }) => state),
    ["connecting", "online", "offline", "reconnecting"],
  );
  assert.equal(states.at(-1).attempt, 1);
  // Pings of the dead attempt stopped with it.
  const pings = attempts[0].pings;
  tick(10_000);
  assert.equal(attempts[0].pings, pings);
});

test("bridge backoff grows between failed attempts and resets once online", (t) => {
  const { attempts: fresh, tick: step } = harness(t);
  const gaps = [];
  for (let failures = 0; failures < 8; failures++) {
    const before = fresh.length;
    fresh.at(-1).session.closed();
    let waited = 0;
    while (fresh.length === before) {
      step(100);
      waited += 100;
    }
    gaps.push(waited);
  }
  assert.deepEqual(gaps, [500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  fresh.at(-1).session.opened();
  fresh.at(-1).session.closed();
  const before = fresh.length;
  step(500);
  assert.equal(fresh.length, before + 1);
});

test("bridge keeps retrying while unauthorized and stops once expired", (t) => {
  const { link, attempts, states, tick } = harness(t);
  attempts[0].session.closed({ unauthorized: true });
  assert.equal(link.state, "unauthorized");
  tick(500);
  assert.equal(attempts.length, 2);
  assert.equal(link.state, "unauthorized");
  attempts[1].session.closed({ unauthorized: true, expired: true });
  assert.equal(link.state, "expired");
  tick(3_600_000);
  assert.equal(attempts.length, 2);
  assert.deepEqual(
    states.map(({ state }) => state),
    ["connecting", "unauthorized", "expired"],
  );
});

test("stopping the bridge link cancels its retry, heartbeat and stale sessions", (t) => {
  const { link, attempts, states, tick } = harness(t);
  attempts[0].session.opened();
  link.stop();
  tick(3_600_000);
  assert.equal(attempts[0].pings, 0);
  assert.equal(attempts[0].terminated, false);
  attempts[0].session.closed();
  assert.equal(attempts.length, 1);
  assert.equal(states.at(-1).state, "online");
});

test("stopping the bridge link cancels a pending retry", (t) => {
  const { link, attempts, tick } = harness(t);
  attempts[0].session.closed();
  link.stop();
  tick(3_600_000);
  assert.equal(attempts.length, 1);
});
