import test from 'node:test';
import assert from 'node:assert/strict';

import { createConnectionWatchdog, watchdogOptionsFromEnv } from '../src/connection-watchdog.js';

function harness({ connected = true, reconnects = false, sessionDead = false, graceMs = 180_000 } = {}) {
  let time = 1_000_000;
  const state = { connected, connectCalls: 0, exits: [], logs: [] };
  const client = {
    get connected() { return state.connected; },
    async connect() {
      state.connectCalls += 1;
      if (reconnects) state.connected = true;
    },
  };
  const watchdog = createConnectionWatchdog({
    getClient: () => client,
    isSessionDead: () => sessionDead,
    graceMs,
    reconnectTimeoutMs: 50,
    exit: (code) => state.exits.push(code),
    log: (message) => state.logs.push(message),
    now: () => time,
  });
  return { state, watchdog, advance: (ms) => { time += ms; } };
}

test('a healthy connection is left alone', async () => {
  const { state, watchdog } = harness({ connected: true });
  await watchdog.tick();
  assert.equal(state.connectCalls, 0);
  assert.deepEqual(state.exits, []);
});

test('a dropped connection is re-established in place without restarting', async () => {
  const { state, watchdog } = harness({ connected: false, reconnects: true });
  await watchdog.tick();
  assert.equal(state.connectCalls, 1);
  assert.equal(state.connected, true);
  assert.deepEqual(state.exits, []);
});

test('a connection that stays down past the grace period exits for the supervisor', async () => {
  const { state, watchdog, advance } = harness({ connected: false, reconnects: false, graceMs: 180_000 });

  await watchdog.tick();
  assert.deepEqual(state.exits, [], 'not yet: still inside the grace period');

  advance(120_000);
  await watchdog.tick();
  assert.deepEqual(state.exits, []);

  advance(61_000);
  await watchdog.tick();
  assert.deepEqual(state.exits, [1]);
  assert.ok(state.logs.some((line) => /exiting so the supervisor restarts/.test(line)));
});

test('the grace timer restarts after a successful recovery', async () => {
  const { state, watchdog, advance } = harness({ connected: false, graceMs: 100_000 });
  await watchdog.tick();
  advance(90_000);

  state.connected = true;
  await watchdog.tick();

  state.connected = false;
  advance(90_000);
  await watchdog.tick();
  assert.deepEqual(state.exits, [], 'the earlier outage must not count against the new one');
});

test('an invalid session is not treated as a connection problem', async () => {
  const { state, watchdog, advance } = harness({ connected: false, sessionDead: true, graceMs: 1_000 });
  await watchdog.tick();
  advance(10_000);
  await watchdog.tick();
  assert.equal(state.connectCalls, 0);
  assert.deepEqual(state.exits, []);
});

test('a reconnect attempt that hangs is cut off instead of blocking the watchdog', async () => {
  let time = 0;
  const exits = [];
  const watchdog = createConnectionWatchdog({
    getClient: () => ({ connected: false, connect: () => new Promise(() => {}) }),
    graceMs: 100,
    reconnectTimeoutMs: 20,
    exit: (code) => exits.push(code),
    log: () => {},
    now: () => time,
  });
  await watchdog.tick();
  time += 500;
  await watchdog.tick();
  assert.deepEqual(exits, [1]);
});

test('environment options: defaults, custom values and the off switch', () => {
  assert.deepEqual(watchdogOptionsFromEnv({}), { enabled: true, intervalMs: 30_000, graceMs: 180_000 });
  assert.deepEqual(
    watchdogOptionsFromEnv({ TG_WATCHDOG_INTERVAL_SECONDS: '10', TG_WATCHDOG_GRACE_SECONDS: '60' }),
    { enabled: true, intervalMs: 10_000, graceMs: 60_000 },
  );
  assert.equal(watchdogOptionsFromEnv({ TG_WATCHDOG_GRACE_SECONDS: '0' }).enabled, false);
  assert.equal(watchdogOptionsFromEnv({ TG_WATCHDOG_INTERVAL_SECONDS: 'abc' }).intervalMs, 30_000);
});
