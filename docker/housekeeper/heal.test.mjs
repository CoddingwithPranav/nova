// node --test docker/housekeeper/heal.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COOLDOWN_MS,
  MAX_RESTARTS,
  MEMORY_TICKS,
  UNHEALTHY_TICKS,
  OVERLOAD_PER_CPU,
  WEDGED_TICKS,
  BUSY_CORES,
  decide,
  memoryRatio,
  observe,
} from './heal.mjs';

const MIN = 60_000;
const sick = { id: 'a', name: 'homelab-gateway-1', unhealthy: true, memory: 0.4 };
const fine = { id: 'a', name: 'homelab-gateway-1', unhealthy: false, memory: 0.4 };
const full = { id: 'a', name: 'homelab-gateway-1', unhealthy: false, memory: 0.97 };

function run(rounds, state = {}, start = 0) {
  return rounds.map((o, i) => decide([o], state, start + i * MIN).restart);
}

test('unhealthy on consecutive checks restarts once', () => {
  const out = run(Array(UNHEALTHY_TICKS).fill(sick));
  assert.equal(out.flat().length, 1);
  assert.equal(out.at(-1)[0].id, 'a');
});

test('a single healthy check resets the count', () => {
  const rounds = [...Array(UNHEALTHY_TICKS - 1).fill(sick), fine, ...Array(UNHEALTHY_TICKS - 1).fill(sick)];
  assert.equal(run(rounds).flat().length, 0);
});

test('pinned at the memory ceiling restarts', () => {
  assert.equal(run(Array(MEMORY_TICKS).fill(full)).flat().length, 1);
  assert.equal(run(Array(MEMORY_TICKS - 1).fill(full)).flat().length, 0);
});

test('never twice inside the cooldown', () => {
  const state = {};
  const minutes = COOLDOWN_MS / MIN;
  const out = run(Array(minutes).fill(sick), state);
  assert.equal(out.flat().length, 1);
});

test('a service restarts cannot fix is left for a person', () => {
  const state = {};
  let restarts = 0;
  let withheld = 0;
  // Unhealthy for five hours straight.
  for (let t = 0; t < 5 * 60; t++) {
    const r = decide([sick], state, t * MIN);
    restarts += r.restart.length;
    withheld += r.withheld.length;
  }
  assert.equal(restarts, MAX_RESTARTS);
  assert.ok(withheld > 0);
});

test('a container that disappeared is forgotten', () => {
  const state = {};
  decide([sick], state, 0);
  decide([], state, MIN);
  assert.deepEqual(state, {});
});

test('memory ratio leaves out reclaimable page cache', () => {
  assert.equal(memoryRatio({ memory_stats: { usage: 900, limit: 1000, stats: { inactive_file: 100 } } }), 0.8);
  assert.equal(memoryRatio({ memory_stats: {} }), null);
  assert.equal(memoryRatio(undefined), null);
});

test('observe reads the health out of the status line', () => {
  const o = observe({ Id: 'x', Names: ['/homelab-gateway-1'], Status: 'Up 2 hours (unhealthy)' }, null);
  assert.deepEqual(o, { id: 'x', name: 'homelab-gateway-1', unhealthy: true, memory: null, cpuNs: null });
  assert.equal(observe({ Id: 'x', Status: 'Up 2 hours (healthy)' }, null).unhealthy, false);
});

test('an overloaded host does not count a failed probe, but a full container is still restarted', () => {
  const starved = { load1: OVERLOAD_PER_CPU * 2 + 1, cpus: 2 };
  const state = {};
  for (let i = 0; i < UNHEALTHY_TICKS * 3; i += 1) assert.deepEqual(decide([sick], state, i * MIN, starved).restart, []);
  // Once the load falls, failed probes count again, from where they stood (none here).
  const calm = { load1: 1, cpus: 2 };
  const after = Array.from({ length: UNHEALTHY_TICKS }, (_, i) => decide([sick], state, (100 + i) * MIN, calm).restart);
  assert.equal(after.flat().length, 1);
  const memState = {};
  const out = Array.from({ length: MEMORY_TICKS }, (_, i) => decide([full], memState, i * MIN, starved).restart);
  assert.equal(out.flat().length, 1);
});

test('unhealthy at its memory ceiling is wedged, and restarted after three checks even on an overloaded host', () => {
  const starved = { load1: OVERLOAD_PER_CPU * 2 + 1, cpus: 2 };
  const wedged = { id: 'a', name: 'homelab-gateway-1', unhealthy: true, memory: 0.97 };
  const state = {};
  const out = Array.from({ length: WEDGED_TICKS }, (_, i) => decide([wedged], state, i * MIN, starved).restart);
  assert.equal(out.slice(0, -1).flat().length, 0);
  assert.match(out.at(-1)[0].reason, /^wedged/);
});

test('unhealthy but busy on the CPU is working, not hung — no restart', () => {
  // Kokoro reading a chapter answers no probe (nova, 2026-10-07).
  const perMinute = BUSY_CORES * 2 * MIN * 1e6;
  const rounds = Array.from({ length: UNHEALTHY_TICKS + 3 }, (_, i) => ({ ...sick, cpuNs: i * perMinute }));
  assert.equal(run(rounds).flat().length, 0);
});

test('unhealthy and idle on the CPU is hung — restarted', () => {
  const rounds = Array.from({ length: UNHEALTHY_TICKS + 1 }, () => ({ ...sick, cpuNs: 5e9 }));
  assert.equal(run(rounds).flat().length, 1);
});

test('observe reads cumulative CPU time', () => {
  const o = observe({ Id: 'x', Names: ['/k'], Status: 'Up (unhealthy)' }, { cpu_stats: { cpu_usage: { total_usage: 42 } } });
  assert.equal(o.cpuNs, 42);
});
