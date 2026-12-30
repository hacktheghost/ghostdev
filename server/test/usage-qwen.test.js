'use strict';
// Qwen Code's usage: the quota windows its CLI records, the ledger counted here, the quota
// stop a session prints, and the poller that reads the files (docs/research/qwen-usage.md).
const test = require('node:test');
const assert = require('node:assert');
const P = require('path');
const { createQwenUsage, parseQuotaWindows, countLedger, parseQwenLimitHit, localDate, FREE_DAILY } = require('../lib/usage-qwen');
const { qwenLimits } = require('../lib/usage-limits');
const { createUsage } = require('../lib/usage');

const NOW = new Date(2026, 11, 29, 14, 0, 0).getTime(); // a Tuesday, 2 pm, local time
const HOUR = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const sec = (ms) => Math.floor(ms / 1000);

const window = (extra) => Object.assign({
  id: 'qwen-subscription||5h', provider: 'qwen-subscription', window: '5h', label: '5-hour',
  utilization: 0.62, status: 'normal', resetAt: iso(NOW + 2 * HOUR), observedAt: iso(NOW - 60000), source: 'ratelimit_headers'
}, extra);
const ledgerLine = (i, extra) => JSON.stringify(Object.assign({
  schemaVersion: 1, id: `r${i}`, timestamp: iso(NOW - (10 - i) * 60000), localDate: '2026-12-29', localMonth: '2026-12',
  sessionId: 's', executionId: `e${i}`, model: 'qwen4-max', authType: 'qwen-subscription', source: 'main',
  inputTokens: 1000, outputTokens: 100, cachedTokens: 800, thoughtsTokens: 10, totalTokens: 1110, apiDurationMs: 2000
}, extra));

test('localDate is the machine\'s local day, as the CLI files it', () => {
  assert.strictEqual(localDate(NOW), '2026-12-29');
});

test('quota windows: utilization becomes a percentage, resets and TTL are kept', () => {
  const raw = JSON.stringify({ schemaVersion: 1, windows: [
    window(),
    window({ id: 'qwen-subscription||7d', window: '7d', label: '7-day', utilization: 0.91, status: 'critical', resetAt: iso(NOW + 3 * 24 * HOUR) }),
    window({ id: 'gone', resetAt: iso(NOW - HOUR) }), // already reset
    window({ id: 'no-reset', resetAt: undefined, observedAt: iso(NOW - 25 * HOUR) }), // older than a day
    window({ id: 'no-reset-fresh', resetAt: undefined, observedAt: iso(NOW - HOUR) }),
    window({ id: 'counts', window: 'requests', label: 'Requests', utilization: undefined, remaining: 40, limit: 2000, unit: 'requests', status: 'normal' })
  ] });
  const out = parseQuotaWindows(raw, NOW);
  assert.deepStrictEqual(out.map((w) => w.id), ['qwen-subscription||5h', 'qwen-subscription||7d', 'no-reset-fresh', 'counts']);
  assert.strictEqual(out[0].pct, 62);
  assert.strictEqual(out[1].pct, 91);
  assert.strictEqual(out[1].status, 'critical');
  assert.strictEqual(out[2].resetsAt, null);
  assert.strictEqual(out[3].pct, 98, 'remaining of a limit is a percentage too');
  assert.strictEqual(out[3].unit, 'requests');
  assert.deepStrictEqual(parseQuotaWindows('not json', NOW), []);
  assert.deepStrictEqual(parseQuotaWindows(JSON.stringify({ schemaVersion: 2, windows: [window()] }), NOW), []);
  assert.deepStrictEqual(parseQuotaWindows(null, NOW), []);
});

test('the ledger counts today\'s requests and tokens, and the newest request\'s sign-in', () => {
  const text = [
    ledgerLine(1), ledgerLine(2), ledgerLine(3, { totalTokens: 5000 }),
    ledgerLine(4, { localDate: '2026-12-28' }), // yesterday
    ledgerLine(5, { timestamp: iso(NOW - 30000) }), // within the last minute
    'a line that is not json', '',
    ledgerLine(6, { authType: 'qwen-oauth', timestamp: iso(NOW - 10000) })
  ].join('\n');
  const c = countLedger(text, NOW);
  assert.strictEqual(c.requests, 5);
  assert.strictEqual(c.tokens, 1110 * 3 + 5000 + 1110);
  assert.strictEqual(c.lastMinute, 2);
  assert.strictEqual(c.authType, 'qwen-oauth', 'the newest record says how it is signed in');
  assert.strictEqual(c.quota, FREE_DAILY, 'the published free tier, as an estimate');
  assert.strictEqual(countLedger(text.replace(/qwen-oauth/, 'qwen-subscription'), NOW).quota, null, 'a subscription has no published daily number');
  assert.strictEqual(countLedger('', NOW).requests, 0);
  assert.strictEqual(countLedger(null, NOW).at, null);
});

test('the quota stop is recognised by its sentences, with the reset it prints', () => {
  const read = (t) => parseQwenLimitHit(t, NOW);
  assert.deepStrictEqual(read('Quota exhausted: weekly quota resets at 2027-01-02T00:00:00Z'), { kind: 'quota', window: 'weekly', resetsAt: sec(Date.parse('2027-01-02T00:00:00Z')), resetsDay: false });
  assert.strictEqual(read('Quota exhausted: 5-hour quota resets 12-29 18:00 UTC').resetsAt, sec(Date.UTC(2026, 11, 29, 18)));
  assert.strictEqual(read('Free allocated quota exceeded, please increase your quota limit').kind, 'quota');
  assert.strictEqual(read('Allocated quota exceeded (Throttling.AllocationQuota)').window, null);
  assert.strictEqual(read('Qwen OAuth free tier has been discontinued as of 2026-04-15.').kind, 'quota');
  assert.strictEqual(read('Requests rate limit exceeded, resets 12-30 00:00 UTC').kind, 'rate');
  assert.strictEqual(read('429 Too many requests').kind, 'rate');
  assert.strictEqual(read('API Error: rate limit reached').kind, 'rate');
  for (const t of ['Signed in.', 'The model answered well.', 'quota', '', null, 42]) assert.strictEqual(read(t), null, String(t));
  // "12-30" said late in the year is next year's when it is far behind.
  const newYear = new Date(2026, 11, 31, 23, 0).getTime();
  assert.strictEqual(parseQwenLimitHit('Quota exhausted: resets 01-01 00:00 UTC', newYear).resetsAt, sec(Date.UTC(2027, 0, 1)));
});

test("Qwen's list: reported windows, the counted day, and a stop without a percentage", () => {
  const windows = parseQuotaWindows(JSON.stringify({ schemaVersion: 1, windows: [window()] }), NOW);
  const counted = Object.assign(countLedger([ledgerLine(1), ledgerLine(2)].join('\n'), NOW), { midnight: sec(NOW + 10 * HOUR) });
  const list = qwenLimits({ windows, counted, hits: [] });
  assert.deepStrictEqual(list.map((l) => [l.id, l.pct, l.state, l.source]), [
    ['qwen:5h', 62, 'ok', 'qwen-quota-windows'],
    ['qwen:today', null, 'ok', 'qwen-counted'],
    ['qwen:tokens', null, 'ok', 'qwen-counted']]);
  assert.strictEqual(list[1].count, 2);
  assert.strictEqual(list[1].unit, 'requests');
  assert.strictEqual(list[2].count, 2220);
  assert.strictEqual(list[1].resetsAt, sec(NOW + 10 * HOUR));
  // A reported daily window replaces the counted estimate of the same day.
  const daily = parseQuotaWindows(JSON.stringify({ schemaVersion: 1, windows: [window({ id: 'q||daily', window: 'daily', utilization: 0.4 })] }), NOW);
  assert.deepStrictEqual(qwenLimits({ windows: daily, counted, hits: [] }).map((l) => l.id), ['qwen:daily', 'qwen:tokens']);
  // A stop marks the quota reached; a reported exhausted window already says it.
  const hit = { kind: 'quota', window: null, resetsAt: sec(NOW + 5 * HOUR), resetsDay: false, at: NOW - HOUR };
  const withHit = qwenLimits({ windows: [], counted: null, hits: [hit] });
  assert.deepStrictEqual(withHit.map((l) => [l.id, l.state, l.source, l.seenAt]), [['qwen:hit:quota', 'reached', 'qwen-error', NOW - HOUR]]);
  const exhausted = parseQuotaWindows(JSON.stringify({ schemaVersion: 1, windows: [window({ status: 'exhausted', utilization: 1 })] }), NOW);
  assert.deepStrictEqual(qwenLimits({ windows: exhausted, counted: null, hits: [{ kind: 'quota', window: '5h', at: NOW }] }).map((l) => l.id), ['qwen:5h']);
  // The free-tier estimate: a counted day against the published allowance.
  const free = Object.assign(countLedger(ledgerLine(1, { authType: 'qwen-oauth' }), NOW), { midnight: sec(NOW + 10 * HOUR) });
  const freeList = qwenLimits({ windows: [], counted: free, hits: [] });
  assert.strictEqual(freeList[0].quota, FREE_DAILY);
  assert.strictEqual(freeList[0].pct, 0);
});

// ---- the poller, with stand-in files ----------------------------------------------------

function setup({ files = {}, saved = {} } = {}) {
  let clock = NOW;
  const state = Object.assign({}, saved);
  const reads = [];
  const changes = [];
  const home = '/home/test';
  const dir = P.join(home, '.qwen', 'usage');
  const qwen = createQwenUsage({
    cfg: { env: {} }, home: () => home, now: () => clock, changes,
    store: { get: (k) => state[k], set: (k, v) => { state[k] = v; } },
    onChange: () => changes.push(1),
    intervalMs: 60000, idleMs: 180000,
    read: async (path) => { reads.push(path); return path in files ? files[path] : null; }
  });
  return { qwen, state, reads, changes, files, dir, wait: (ms) => { clock += ms; }, clock: () => clock };
}

test('the poller reads both records once per interval while somebody looks', async () => {
  const t = setup({ files: {} });
  t.files[P.join(t.dir, 'quota-windows.json')] = JSON.stringify({ schemaVersion: 1, windows: [window()] });
  t.files[P.join(t.dir, 'token-usage-2026-12.jsonl')] = [ledgerLine(1), ledgerLine(2)].join('\n');
  assert.deepStrictEqual(t.qwen.get(), { plan: null, windows: [], counted: null, hits: [] });
  t.qwen.touch();
  await t.qwen.poll();
  const got = t.qwen.get();
  assert.strictEqual(got.windows.length, 1);
  assert.strictEqual(got.counted.requests, 2);
  assert.strictEqual(t.qwen.checkedAt(), NOW);
  assert.strictEqual(t.changes.length, 1);
  const before = t.reads.length;
  t.wait(5000);
  t.qwen.touch();
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(t.reads.length, before, 'inside the interval the files are not read again');
  t.qwen.stop();
});

test('no records: nothing is shown, and it is not an error', async () => {
  const t = setup();
  await t.qwen.poll();
  assert.deepStrictEqual(t.qwen.get(), { plan: null, windows: [], counted: null, hits: [] });
  assert.strictEqual(t.qwen.checkedAt(), null);
  assert.strictEqual(t.changes.length, 0);
  t.qwen.stop();
});

test('a quota stop is reached until its reset, and a later request lifts it', async () => {
  const t = setup();
  t.qwen.hit('Quota exhausted: weekly quota resets at 2027-01-02T00:00:00Z');
  assert.strictEqual(t.qwen.get().hits.length, 1);
  assert.deepStrictEqual(t.state.usageQwenHits.map((h) => h.window), ['weekly'], 'the mark survives a restart');
  // A request recorded after the stop: the quota answered again.
  t.files[P.join(t.dir, 'token-usage-2026-12.jsonl')] = ledgerLine(1, { timestamp: iso(NOW + 60000) });
  t.wait(60000);
  await t.qwen.poll();
  assert.strictEqual(t.qwen.get().hits.length, 0);
  // Without a later request it holds until its reset.
  const t2 = setup({ saved: { usageQwenHits: [{ kind: 'quota', window: null, resetsAt: sec(NOW + HOUR), resetsDay: false, at: NOW - 60000 }] } });
  assert.strictEqual(t2.qwen.get().hits.length, 1);
  t2.wait(2 * HOUR);
  assert.strictEqual(t2.qwen.get().hits.length, 0);
  // A stop without a reset is not believed longer than a day.
  const t3 = setup({ saved: { usageQwenHits: [{ kind: 'quota', window: null, resetsAt: null, resetsDay: false, at: NOW - 25 * HOUR }] } });
  assert.strictEqual(t3.qwen.get().hits.length, 0);
  t.qwen.stop(); t2.qwen.stop(); t3.qwen.stop();
});

test('GHOSTDEV_QWEN_USAGE=off reads nothing', async () => {
  let clock = NOW;
  const reads = [];
  const qwen = createQwenUsage({ cfg: { env: { GHOSTDEV_QWEN_USAGE: 'off' } }, now: () => clock, read: async (p) => { reads.push(p); return null; } });
  qwen.touch();
  await qwen.poll();
  assert.strictEqual(reads.length, 0);
  assert.deepStrictEqual(qwen.get(), { plan: null, windows: [], counted: null, hits: [] });
  qwen.stop();
});

test('the usage list carries Qwen as a service, counted rows labelled', () => {
  const qwen = { get: () => ({ windows: parseQuotaWindows(JSON.stringify({ schemaVersion: 1, windows: [window()] }), NOW), counted: Object.assign(countLedger(ledgerLine(1), NOW), { midnight: sec(NOW + 10 * HOUR) }), hits: [] }), checkedAt: () => NOW, touch: () => {}, stop: () => {} };
  const usage = createUsage({ store: { get: () => null, set: () => {} }, events: { emit: () => {} }, launches: { get: () => null, patch: () => {} }, qwen, now: () => NOW });
  const services = usage.get().services;
  const q = services.find((s) => s.id === 'qwen');
  assert.strictEqual(q.name, 'Qwen Code');
  assert.strictEqual(q.checkedAt, NOW);
  assert.deepStrictEqual(q.limits.map((l) => l.id), ['qwen:5h', 'qwen:today', 'qwen:tokens']);
  assert.strictEqual(usage.get().qwen.counted.requests, 1);
});