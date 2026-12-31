import test from 'node:test';
import assert from 'node:assert/strict';
import strings from '../strings.js';
import { actionText, actionsOf, chipOf, doingKey, gb, limitsPatch, line, mayForce, noticeOf, reasonsText, refusalText, size } from '../model.js';

const has = (key) => key in strings;
const x = { has, when: () => 'then', t: (key, vars = {}) => (strings[key] ? strings[key][0] : key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)) };
const GB = 1073741824;

test('every string has four languages and the same variables in each', () => {
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    const vars = row.map((s) => [...new Set(s.match(/\{\w+\}/g) || [])].sort().join());
    assert.equal(new Set(vars).size, 1, key);
    assert.ok(row.every((s) => s.trim()), key);
  }
});

test('the chip: nothing while all is well or the guard is off', () => {
  assert.equal(chipOf(null), null);
  assert.equal(chipOf({ mode: 'on', level: 'normal', frozen: 0 }), null);
  assert.equal(chipOf({ mode: 'off', level: 'contain', frozen: 0 }), null);
  assert.deepEqual(chipOf({ mode: 'on', level: 'normal', frozen: 2 }), { level: 'normal', frozen: 2, watch: false });
  assert.deepEqual(chipOf({ mode: 'watch', level: 'contain' }), { level: 'contain', frozen: 0, watch: true });
});

test('what the guard does has words at every level and mode', () => {
  for (const mode of ['on', 'watch', 'off']) for (const level of ['normal', 'warning', 'contain', 'emergency']) assert.ok(has(doingKey({ mode, level, frozen: 0 })), mode + level);
  assert.equal(doingKey({ mode: 'on', level: 'normal', frozen: 1 }), 'ma_doThawing');
});

test('reasons in words; one it does not know is left out', () => {
  assert.equal(reasonsText([{ code: 'memory', params: { available: 3.1, total: 16 } }, { code: 'new', params: {} }, { code: 'disk', params: { disk: 'state', free: 2 } }], x),
    '3.1 GB of memory available of 16 · 2 GB free on the disk of ghostdev’s own data');
});

test('a refusal of the guard, and when it may be forced', () => {
  const contain = { data: { code: 'machine.contain', params: { kind: 'browser', reasons: [{ code: 'load', params: { load: 49, cores: 20 } }] }, machine: { force: true } } };
  assert.match(refusalText(contain, x), /an agent’s browser is not started now.*load 49 on 20 cores\.$/);
  assert.equal(mayForce(contain), true);
  assert.equal(mayForce({ data: { code: 'machine.emergency', machine: { force: false } } }), false);
  assert.equal(mayForce({ data: { code: 'crew.limit.active' } }), false);
  assert.equal(refusalText({ data: { code: 'crew.paused' } }, x), null);
  assert.match(refusalText({ data: { code: 'machine.memory', params: { kind: 'other', needs: 0.6, available: 1 } } }, x), /for an agent: about 0\.6 GB needed, 1 GB available/);
});

test('notices, the unclean stop of the machine and of the server apart', () => {
  const p = { at: 5, available: 0.2, load: 49 };
  assert.match(noticeOf({ code: 'machine.unclean', params: { ...p, what: 'machine' } }, x).title, /^The machine went down/);
  const server = noticeOf({ code: 'machine.unclean', params: { ...p, what: 'server' } }, x);
  assert.match(server.title, /^ghostdev did not stop/);
  assert.match(server.body, /^Last seen then: 0\.2 GB of memory available, load 49/);
  assert.equal(noticeOf({ code: 'session.finished' }, x), null);
  for (const code of ['contain', 'emergency', 'recovered', 'closed']) { const n = noticeOf({ code: 'machine.' + code, params: { name: 'n' } }, x); assert.ok(!/\{|ma_/.test(n.title + n.body), code); }
});

test('actions of an incident in words', () => {
  assert.equal(actionText({ type: 'level', from: 'normal', to: 'contain' }, x), 'Normal → Under pressure');
  assert.equal(actionText({ type: 'freeze', by: 'user', session: 's' }, x), 'You froze s');
  assert.equal(actionText({ type: 'something new' }, x), null);
  for (const type of ['freeze', 'thaw', 'sleep', 'close', 'favour', 'unfavour', 'forced']) assert.ok(!/ma_/.test(actionText({ type, name: 'n' }, x)), type);
});

test('a line breaks where nothing was read, and stays in its box', () => {
  const p = (at, v) => ({ at, v });
  assert.equal(line([p(0, 0), p(50, 5), p(100, 20)], { w: 100, h: 10, max: 10 }), 'M0.0 10.0L50.0 5.0L100.0 0.0');
  assert.equal(line([p(0, 1), p(10, null), p(20, 1), p(30, 1)], { w: 30, h: 10, max: 1 }), 'M0.0 0.0M20.0 0.0L30.0 0.0');
  assert.equal(line([p(0, 1)], { w: 1, h: 1, max: 1 }), '');
});

test('small things in megabytes', () => {
  assert.deepEqual([size(40 * 1048576, x), size(2.5 * GB, x)], ['40 MB', '2.5 GB']);
});

test('sizes, settings and what may be done to a session', () => {
  assert.deepEqual([gb(3.14 * GB), gb(200 * GB), gb(null)], ['3.1', '200', '?']);
  assert.deepEqual(limitsPatch({ a: 1, b: 3 }, { a: 1, b: 2 }), { a: null, b: 3 });
  assert.deepEqual(actionsOf({ agent: null, freezable: false }), { freeze: false, thaw: false, close: false, expendable: false, pause: false });
  assert.deepEqual(actionsOf({ agent: 'claude', freezable: true, frozen: { by: 'guard' }, crewId: 'c' }), { freeze: false, thaw: true, close: true, expendable: true, pause: true });
});
