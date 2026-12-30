import test from 'node:test';
import assert from 'node:assert/strict';
import { current, launchWarning, isStale, level, mostConstraining, pickServices, runsOutAt } from '../limits-model.js';

const HOUR = 3600000;
const NOW = Date.UTC(2026, 11, 29, 12);
const limit = (extra) => ({ id: 'x', label: 'x', scope: 'window', pct: 10, state: 'ok', resetsAt: NOW + HOUR, ...extra });
const FABLE = { id: 'model:fable', label: 'Fable limit', scope: 'model', model: 'Fable', pct: null, state: 'reached', resetsAt: NOW + 6 * 24 * HOUR };
const claude = (...limits) => pickServices({ services: [{ id: 'claude', name: 'Claude', active: true, limits }] });

test('the list of the server is taken as it is; anything malformed is left out', () => {
  const [s] = pickServices({ services: [{ id: 'claude', limits: [limit({ resetsAt: 1800000000 }), { id: 'bad' }, null, limit({ id: 'over', pct: 140 })] }, { id: 'empty', limits: [] }, null] });
  assert.equal(s.name, 'Claude');
  assert.deepEqual(s.limits.map((l) => [l.id, l.pct]), [['x', 10], ['over', 100]]);
  assert.equal(s.limits[0].resetsAt, 1800000000000, 'seconds become milliseconds');
  assert.deepEqual(pickServices(null), []);
});

test('a server without the list still fills both meters', () => {
  const list = pickServices({ fiveHour: { pct: 88, resetsAt: 1800000000 }, sevenDay: { pct: 41, resetsAt: 0 }, antigravity: { gemini: { fiveHour: { pct: 72 }, sevenDay: null }, other: null } });
  assert.deepEqual(list.map((s) => [s.id, s.limits.map((l) => `${l.id} ${l.pct} ${l.state}`)]), [['claude', ['5h 88 near', 'weekly 41 ok']], ['antigravity', ['gemini:5h 72 ok']]]);
});

test('the most constraining limit: reached first, then the fullest', () => {
  assert.equal(mostConstraining([limit({ id: 'a', pct: 20 }), limit({ id: 'b', pct: 61 })]).id, 'b');
  assert.equal(mostConstraining([limit({ pct: 97 }), FABLE]).id, 'model:fable', 'a model that is out beats a high percentage');
  assert.equal(mostConstraining([FABLE, limit({ id: 'wk', pct: 100, state: 'reached' })]).id, 'wk', 'what stops everything beats a model');
  assert.equal(mostConstraining([]), null);
  assert.deepEqual([level(limit({ pct: 64 })), level(limit({ pct: 65 })), level(limit({ pct: 85 })), level(FABLE)], ['ok', 'mid', 'high', 'high']);
});

test('a limit that reset meanwhile is not shown; a day counts to its end', () => {
  assert.equal(current([limit({ resetsAt: NOW - 1 })], NOW).length, 0);
  assert.equal(current([limit({ resetsAt: NOW - HOUR, resetsDay: true })], NOW).length, 1);
  assert.equal(current([limit({ resetsAt: 0 })], NOW).length, 1);
});

test('pace: warned only when it really runs out before the reset', () => {
  const five = (pct, left) => limit({ pct, windowMins: 300, resetsAt: NOW + left });
  // Two hours in, 80% used: 100% at two and a half hours.
  assert.equal(runsOutAt(five(80, 3 * HOUR), NOW, NOW), NOW + HOUR / 2);
  assert.equal(runsOutAt(five(30, 3 * HOUR), NOW, NOW), null, 'at this pace it lasts');
  assert.equal(runsOutAt(five(9, 4.9 * HOUR), NOW, NOW), null, 'too early to say');
  assert.equal(runsOutAt(five(100, HOUR), NOW, NOW), null);
  assert.equal(runsOutAt(limit({ pct: 80 }), NOW, NOW), null, 'the length of the window is not known');
  // The percentage is an hour old: the pace is that of an hour ago.
  assert.equal(runsOutAt(five(80, 3 * HOUR), NOW - HOUR, NOW), null, 'it would have run out by now, and nobody said so');
  assert.equal(runsOutAt(FABLE, NOW, NOW), null);
});

// What GET /agents/models sends along (server/test/models.test.js checks the two sides together).
const claudeModels = { service: 'claude', models: ['opus', 'sonnet', 'fable', 'haiku'].map((id) => ({ id, name: id, family: id })).concat({ id: 'opusplan', name: 'Opus to plan', family: 'opus' }),
  families: { fable: 'fable', opus: 'opus', sonnet: 'sonnet', haiku: 'haiku' } };
const agyModels = { service: 'antigravity', models: [], families: { gemini: 'gemini', other: 'claude|gpt|oss' } };

test('launch: the chosen model is out, and which others are not', () => {
  const list = claude(limit({ pct: 61 }), FABLE);
  assert.deepEqual([launchWarning(list, 'claude', 'fable', claudeModels, NOW).kind, launchWarning(list, 'claude', 'fable', claudeModels, NOW).suggestions], ['model', ['opus', 'sonnet', 'haiku']]);
  assert.equal(launchWarning(list, 'claude', 'claude-fable-5-2', claudeModels, NOW).kind, 'model');
  assert.equal(launchWarning(list, 'claude', 'opus', claudeModels, NOW), null);
  assert.equal(launchWarning(list, 'claude', '', claudeModels, NOW).kind, 'default');
  assert.equal(launchWarning(list, 'codex', 'fable', null, NOW), null, 'another service');
  assert.equal(launchWarning(list, 'claude', 'fable', claudeModels, NOW + 7 * 24 * HOUR), null, 'it reset');
});

test('launch: a limit of every model, and the buckets of Antigravity', () => {
  const all = launchWarning(claude(limit({ pct: 100, state: 'reached' }), FABLE), 'claude', 'opus', claudeModels, NOW);
  assert.deepEqual([all.kind, all.suggestions], ['all', []]);
  const agy = (other) => pickServices({ services: [{ id: 'antigravity', limits: [limit({ id: 'g', bucket: 'Gemini models', family: 'gemini', pct: 100, state: 'reached' }), limit({ id: 'o', bucket: 'Claude and GPT models', family: 'other', ...other })] }] });
  assert.equal(launchWarning(agy(), 'antigravity', 'gemini-3-pro', agyModels, NOW).kind, 'model');
  assert.equal(launchWarning(agy(), 'antigravity', 'claude-opus', agyModels, NOW), null);
  assert.equal(launchWarning(agy(), 'antigravity', '', agyModels, NOW).kind, 'default');
  assert.equal(launchWarning(agy({ pct: 100, state: 'reached' }), 'antigravity', '', agyModels, NOW).kind, 'all');
});

test('launch: a custom agent draws on the limits of the CLI it runs; before its list is here only names tell', () => {
  const list = claude(FABLE);
  assert.equal(launchWarning(list, 'my-claude', 'opusplan', claudeModels, NOW), null);
  assert.equal(launchWarning(list, 'my-claude', 'fable', claudeModels, NOW).kind, 'model');
  assert.equal(launchWarning(list, 'my-claude', 'fable', null, NOW), null);
  assert.deepEqual([launchWarning(list, 'claude', 'fable', null, NOW).kind, launchWarning(list, 'claude', 'fable', null, NOW).suggestions], ['model', []]);
});

test('only the account in use counts', () => {
  const list = pickServices({ services: [{ id: 'claude', active: false, limits: [FABLE] }, { id: 'claude', active: true, account: { id: 'w', name: 'Work' }, limits: [limit({})] }] });
  assert.equal(launchWarning(list, 'claude', 'fable', claudeModels, NOW), null);
});

test('Qwen: a counted row is kept without a percentage, and stands last', () => {
  const counted = { id: 'qwen:today', label: 'Requests today', scope: 'window', pct: null, state: 'ok', count: 14, unit: 'requests', quota: null, resetsAt: NOW + 10 * HOUR, source: 'qwen-counted' };
  const [s] = pickServices({ services: [{ id: 'qwen', limits: [counted, limit({ id: 'qwen:5h', pct: 62 })] }] });
  assert.equal(s.name, 'Qwen Code');
  assert.deepEqual(s.limits.map((l) => [l.id, l.pct, l.count]), [['qwen:today', null, 14], ['qwen:5h', 62, null]]);
  assert.equal(mostConstraining(s.limits).id, 'qwen:5h', 'a reported percentage beats a count');
  assert.equal(mostConstraining([counted]).id, 'qwen:today', 'alone, the count is what there is');
  assert.equal(level(counted), 'ok');
  assert.equal(runsOutAt(counted, NOW, NOW), null);
  // A row with neither a percentage, a count nor a reached mark is nothing.
  assert.deepEqual(pickServices({ services: [{ id: 'qwen', limits: [{ id: 'x', pct: null, state: 'ok' }] }] }), []);
});

test("Qwen's weekly limit: reported, with its own age; it leads the counted rows and warns when reached", () => {
  const plan = { id: 'qwen:plan', label: 'Weekly limit', scope: 'weekly', windowMins: 10080, pct: 75, state: 'ok', source: 'qwen-usage-screen', resetsAt: NOW + 160 * HOUR, checkedAt: NOW - 20 * 60000, resetEstimated: true };
  const counted = { id: 'qwen:today', scope: 'window', pct: null, state: 'ok', count: 14, unit: 'requests', source: 'qwen-counted' };
  const read = (extra) => pickServices({ services: [{ id: 'qwen', checkedAt: NOW, limits: [counted, { ...plan, ...extra }] }] });
  const [s] = read();
  const top = mostConstraining(s.limits);
  assert.deepEqual([top.id, top.pct, top.checkedAt, top.resetEstimated], ['qwen:plan', 75, NOW - 20 * 60000, true]);
  assert.equal(isStale(top, NOW), false);
  assert.equal(isStale(top, NOW + HOUR), true);
  assert.equal(isStale(s.limits[0], NOW + HOUR), false, 'a row without an age of its own is as old as its service');
  assert.equal(launchWarning(read(), 'qwen', '', null, NOW), null);
  assert.equal(launchWarning(read({ pct: 100, state: 'reached' }), 'qwen', 'qwen4-max', null, NOW).kind, 'all');
  assert.equal(launchWarning(read({ pct: 100, state: 'reached' }), 'qwen', '', null, NOW + 161 * HOUR), null, 'the week is over');
});

test('Qwen: a quota stop warns before starting any model', () => {
  const hit = { id: 'qwen:hit:quota', label: 'Quota', scope: 'window', pct: null, state: 'reached', resetsAt: NOW + 5 * HOUR, source: 'qwen-error' };
  const list = pickServices({ services: [{ id: 'qwen', limits: [hit, limit({ id: 'qwen:today', pct: null, count: 14 })] }] });
  const warn = launchWarning(list, 'qwen', 'qwen4-max', null, NOW);
  assert.equal(warn.kind, 'all');
  assert.deepEqual(warn.suggestions, []);
  assert.equal(launchWarning(list, 'qwen', '', null, NOW + 6 * HOUR), null, 'it reset');
});
