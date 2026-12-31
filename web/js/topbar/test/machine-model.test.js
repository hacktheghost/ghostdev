import test from 'node:test';
import assert from 'node:assert/strict';
import { level, machineOf, metrics, percent, troubleOf, worstOf, worstTrouble } from '../machine-model.js';

const vm = { cpu: 12, mem: { used: 1, total: 2 }, disk: { used: 1, total: 4 }, label: 'devbox', uptime: 100 };
const node = { cpu: 90, mem: { used: 1, total: 8 }, disk: { used: 1, total: 8 }, node: 'pve', at: 123 };

test('the same thresholds as the limits: 65 mid, 85 high', () => {
  assert.deepEqual([level(0), level(64), level(65), level(84), level(85), level(100)], ['', '', 'mid', 'mid', 'high', 'high']);
  assert.equal(percent({ used: 1, total: 2 }), 50);
  assert.equal(percent({ used: 0, total: 0 }), 0);
  assert.equal(percent(null), 0);
  assert.deepEqual(metrics(vm), [['cpu', 12], ['mem', 50], ['disk', 25]]);
});

test('the unified model is taken as sent; the old fields still fill it', () => {
  const sent = { machine: { vm, node, constraint: { scope: 'node', metric: 'cpu', pct: 90 }, at: 1000 } };
  assert.equal(machineOf(sent), sent.machine);
  const old = { label: 'devbox', ct: vm, host: node, ts: 1000 };
  const m = machineOf(old);
  assert.equal(m.vm.label, 'devbox');
  assert.equal(m.node.node, 'pve');
  assert.equal(m.at, 1000);
  // An errored host is no node; nothing at all is null.
  assert.equal(machineOf({ ct: vm, host: { error: true } }).node, null);
  assert.equal(machineOf(null), null);
});

test('a phone shows only what is in trouble, of the VM and the node', () => {
  assert.deepEqual(troubleOf({ vm, node: null }), [], 'a calm VM shows nothing');
  assert.deepEqual(troubleOf({ vm, node }), [['cpu', 90]], 'the node CPU is in trouble');
  const hot = { vm: Object.assign({}, vm, { cpu: 88 }), node };
  assert.deepEqual(troubleOf(hot), [['cpu', 88], ['cpu', 90]]);
  assert.equal(worstOf(hot), 90);
  assert.equal(worstOf({ vm, node: null }), 50);
});

test('the chip says the worst trouble and whose it is', () => {
  assert.equal(worstTrouble({ vm, node: null }), null);
  assert.deepEqual(worstTrouble({ vm, node }), { key: 'cpu', pct: 90, scope: 'node' });
  const hot = { ...vm, cpu: 95 };
  assert.deepEqual(worstTrouble({ vm: hot, node }), { key: 'cpu', pct: 95, scope: 'vm' });
  assert.deepEqual(worstTrouble({ vm: hot, node }, 'node'), { key: 'cpu', pct: 90, scope: 'node' }, 'its own meters already say the rest');
});

test('a stale node is still shown (greyed) but a missing one is not', () => {
  const m = machineOf({ machine: { vm, node: Object.assign({}, node, { stale: true, error: true }), constraint: null, at: 1 } });
  assert.equal(m.node.stale, true);
  assert.deepEqual(troubleOf(m), [['cpu', 90]], 'the last good numbers still tell what is in trouble');
});