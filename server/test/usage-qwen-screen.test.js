'use strict';
// The weekly limit of a Qwen Subscription, as the CLI's own /usage screen shows it: how the screen
// is read, the terminal it is opened in, and what becomes of a reading (docs/research/qwen-usage.md).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createQwenScreen, readUsageScreen, parseResetDate, probeTmux, SESSION } = require('../lib/usage-qwen-screen');
const { createQwenUsage } = require('../lib/usage-qwen');
const { qwenLimits } = require('../lib/usage-limits');
const { createUsage } = require('../lib/usage');
const { createModels } = require('../lib/models');
const { HOST_BACKEND, WIN } = require('./helpers/platform');

const NOW = Date.UTC(2026, 11, 30, 3, 4);
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const RESET = Date.UTC(2027, 0, 6, 1, 34, 17) / 1000;
const iso = (ms) => new Date(ms).toISOString();

// Captured from Qwen Code 0.34.0 on 2026-12-29 (the address replaced).
const screen = (rows, tabs = 'Session   Usage   Activity   Efficiency   (Tab to switch)') => ['  >_ Qwen Code (v0.34.0)', '  ┌──────────┐',
  `  │   ${tabs}        │`, '  │                 │', ...rows.map((r) => `  │   ${r}       │`), '  │   tab · esc     │', '  └──────────┘'].join('\n');
const USAGE = ['Account:                    ada@example.com', 'Subscription plan:          Qwen Plus', '', 'Remaining credits:          25%', 'Weekly reset:               1/6/2027, 1:34:17 AM'];
const change = (from, to) => USAGE.map((l) => (l.startsWith(from) ? to : l));

test('the Usage tab: percent left becomes percent used, the address is not kept', () => {
  const got = readUsageScreen(screen(USAGE), NOW);
  assert.deepStrictEqual(got, { at: 'usage', pct: 75, resetsAt: RESET, estimated: false, plan: 'Qwen Plus' });
  assert.ok(!JSON.stringify(got).includes('ada@'));
  const pending = readUsageScreen(screen(change('Weekly', 'Estimated weekly reset:     1/6/2027, 1:34:17 AM')), NOW);
  assert.deepStrictEqual([pending.estimated, pending.resetsAt], [true, RESET]);
  assert.strictEqual(readUsageScreen(screen(change('Remaining', 'Remaining credits:          Credits exhausted')), NOW).pct, 100);
  const mute = readUsageScreen(screen(change('Remaining', 'Remaining credits:          -')), NOW);
  assert.deepStrictEqual([mute.at, mute.pct], ['usage', null], 'the service did not answer: no number is made up');
  for (const odd of ['250%', 'about 25%', '25']) assert.strictEqual(readUsageScreen(screen(change('Remaining', `Remaining credits: ${odd}`)), NOW).pct, null, odd);
});

test('the other states of the screen', () => {
  assert.strictEqual(readUsageScreen('', NOW).at, 'none');
  assert.strictEqual(readUsageScreen('> Type your request, or /usage', NOW).at, 'none');
  assert.strictEqual(readUsageScreen(screen(['Session ID:   x']), NOW).at, 'other');
  assert.strictEqual(readUsageScreen(screen(['Loading...']), NOW).at, 'loading');
  assert.strictEqual(readUsageScreen(screen(['Session ID:   x'], 'Session   Activity   Efficiency   (Tab to switch)'), NOW).at, 'closed');
});

test('the reset date, in the orders a system may write it; one that is no weekly reset is none', () => {
  for (const t of ['1/6/2027, 1:34:17 AM', '6/1/2027, 01:34:17', '06.01.2027, 01:34:17', '2027-01-06 01:34:17']) assert.strictEqual(parseResetDate(t, NOW), RESET, t);
  assert.strictEqual(parseResetDate('1/6/2027, 12:05:00 AM', NOW), Date.UTC(2027, 0, 6, 0, 5) / 1000);
  for (const t of ['-', '', '1/6/2028, 1:34:17 AM', '13/13/2027, 1:00:00 AM', 'soon']) assert.strictEqual(parseResetDate(t, NOW), null, t);
});

// ---- the terminal, with a stand-in program ------------------------------------------------

test('opened in a terminal of its own, read and closed', { skip: (WIN || HOST_BACKEND) && 'on tmux; the session host has the same contract (terminal-contract.js)' }, async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdqs-')));
  const home = P.join(tmp, 'home');
  fs.mkdirSync(P.join(home, '.qwen'), { recursive: true });
  fs.mkdirSync(P.join(tmp, 't'));
  const make = (extra = {}, located = P.join(__dirname, 'helpers', 'fake-qwen.js')) => {
    const cfg = { env: Object.assign({}, process.env, { HOME: home, TMUX_TMPDIR: P.join(tmp, 't') }), stateDir: P.join(tmp, 'state'), canLaunch: true, tmuxSocket: 'gd-test' };
    delete cfg.env.QWEN_HOME;
    delete cfg.env.TMUX;
    const terminal = probeTmux(cfg);
    let started = 0;
    const counting = Object.assign({}, terminal, { newSession: (...a) => { started++; return terminal.newSession(...a); } });
    return { terminal, started: () => started, read: createQwenScreen(Object.assign({ cfg, terminal: counting, agents: { locate: async () => located }, resolvePath: async () => process.env.PATH, homeEnv: () => extra, stepMs: 60 })).read };
  };
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Not signed in to a plan, or not installed: the CLI is not even started.
  const out = make();
  assert.strictEqual(await out.read(), null);
  fs.writeFileSync(P.join(home, '.qwen', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'openai' } } }));
  assert.strictEqual(await out.read(), null);
  assert.strictEqual(await make({}, null).read(), null);
  assert.strictEqual(out.started(), 0);

  fs.writeFileSync(P.join(home, '.qwen', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'qwen-subscription' } } }));
  fs.writeFileSync(P.join(home, '.qwen', 'subscription_credentials.json'), 'never opened');
  const real = make();
  const got = await real.read();
  assert.deepStrictEqual([got.pct, got.plan, got.estimated], [75, 'Qwen Plus', false]);
  assert.ok(Math.abs(got.resetsAt * 1000 - (Date.now() + 6 * DAY + 23 * HOUR)) < MIN);
  assert.strictEqual(await real.terminal.has(SESSION), false, 'nothing is left open');
  await assert.rejects(make({ FAKE_QWEN_LEFT: '-' }).read(), /could not get the plan usage/);
  await assert.rejects(make({}, '/bin/false').read(), /ended before its usage screen/);
  assert.strictEqual(await make({ FAKE_QWEN_TABS: 'none' }).read(), null);
  assert.strictEqual(await real.terminal.has(SESSION), false);
});

// ---- what becomes of a reading -------------------------------------------------------------

const READING = { pct: 75, resetsAt: RESET, estimated: false, plan: 'Qwen Plus' };
const line = (at) => {
  const d = new Date(at);
  const localDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return JSON.stringify({ timestamp: iso(at), localDate, totalTokens: 10, authType: 'qwen-subscription' });
};
function setup({ answers = [READING], mode = '', saved = {} } = {}) {
  const t = { clock: NOW, account: 'default', asked: 0, changes: 0, ledger: null, state: Object.assign({}, saved), logged: [], paths: [], home: {} };
  t.qwen = createQwenUsage({
    cfg: { env: { GHOSTDEV_QWEN_USAGE: mode } }, home: () => '/home/test', now: () => t.clock, account: () => t.account, homeEnv: () => t.home, log: (m) => t.logged.push(m),
    store: { get: (k) => t.state[k], set: (k, v) => { t.state[k] = v; } }, onChange: () => { t.changes++; },
    read: async (path) => { t.paths.push(path); return path.endsWith('.jsonl') ? t.ledger : null; },
    readPlan: async () => { const a = answers[Math.min(t.asked++, answers.length - 1)]; if (a instanceof Error) throw a; return typeof a === 'function' ? a() : a; }
  });
  t.poll = async (ms = 0) => { t.clock += ms; await t.qwen.poll(); await t.qwen.settled(); };
  t.limits = () => qwenLimits(t.qwen.get());
  return t;
}

test('present: the weekly limit comes first, counted rows after it', async () => {
  const t = setup();
  t.ledger = line(NOW - MIN);
  await t.poll();
  const [week, ...rest] = t.limits();
  assert.deepStrictEqual(week, { id: 'qwen:plan', label: 'Weekly limit', scope: 'weekly', pct: 75, resetsAt: RESET, state: 'ok', source: 'qwen-usage-screen', windowMins: 10080, checkedAt: NOW });
  assert.deepStrictEqual(rest.map((l) => [l.id, l.source]), [['qwen:today', 'qwen-counted'], ['qwen:tokens', 'qwen-counted']]);
  // The service, and the quota() every list of models and the crews ask.
  const usage = createUsage({ store: { get: () => null, set: () => {} }, events: { emit: () => {} }, launches: { get: () => null, patch: () => {} }, qwen: t.qwen, now: () => t.clock });
  assert.strictEqual(usage.get().services.find((s) => s.id === 'qwen').limits[0].pct, 75);
  const def = { id: 'qwen' };
  const agents = { get: () => def, locate: async () => null, traits: { family: () => def, trait: () => null } };
  const models = createModels({ cfg: { env: {} }, agents, resolvePath: async () => '', usage, now: () => t.clock });
  assert.deepStrictEqual(models.quota('qwen', 'qwen4-max'), { pct: 75, resetsAt: RESET, exhausted: false });
  t.qwen.stop();
});

test('absent: no plan leaves the counted rows alone, and is asked for less and less', async () => {
  const t = setup({ answers: [null] });
  t.ledger = line(NOW - MIN);
  await t.poll();
  assert.deepStrictEqual(t.limits().map((l) => l.id), ['qwen:today', 'qwen:tokens']);
  await t.poll(9 * MIN);
  assert.strictEqual(t.asked, 1);
  await t.poll(MIN);
  assert.strictEqual(t.asked, 2);
  await t.poll(10 * MIN);
  assert.strictEqual(t.asked, 2, 'the second time it waits twice as long');
  for (const mode of ['off', 'log']) {
    const quiet = setup({ mode });
    await quiet.poll();
    assert.strictEqual(quiet.asked, 0, `${mode} never starts the CLI`);
    quiet.qwen.stop();
  }
  t.qwen.stop();
});

test('stale: a failed reading keeps the last one with its age, also over a restart, until its reset', async () => {
  const t = setup({ answers: [READING, new Error('did not open')] });
  await t.poll();
  await t.poll(29 * MIN);
  assert.strictEqual(t.asked, 1, 'nothing was requested since: every half hour');
  await t.poll(MIN);
  await t.poll(20 * MIN);
  assert.strictEqual(t.asked, 3);
  assert.strictEqual(t.limits()[0].checkedAt, NOW, 'it says when it was read');
  assert.strictEqual(t.logged.length, 1, 'said once');
  const again = setup({ saved: t.state });
  assert.strictEqual(again.limits()[0].pct, 75);
  again.clock = RESET * 1000 + 1;
  assert.deepStrictEqual(again.limits(), [], 'the week is over');
  t.qwen.stop(); again.qwen.stop();
  // While requests are made it is read three times as often.
  const busy = setup();
  await busy.poll();
  busy.ledger = line(NOW + 5 * MIN);
  await busy.poll(9 * MIN);
  await busy.poll(MIN);
  assert.strictEqual(busy.asked, 2);
  busy.qwen.stop();
});

test('reached: by the plan or by a stop; a later request lifts the first, a later reading the second', async () => {
  const t = setup({ answers: [Object.assign({}, READING, { pct: 100 })] });
  await t.poll();
  assert.strictEqual(t.limits()[0].state, 'reached');
  t.ledger = line(NOW + MIN);
  await t.poll(2 * MIN);
  assert.ok(!t.limits().some((l) => l.state === 'reached'), 'the service answered again');
  t.qwen.stop();

  const s = setup();
  await s.poll();
  s.clock += MIN;
  s.qwen.hit('Quota exhausted: weekly quota resets at 2027-01-06T01:34:17Z');
  const stopped = s.limits();
  assert.deepStrictEqual(stopped.map((l) => [l.id, l.state, l.seenAt]), [['qwen:plan', 'reached', NOW + MIN]], 'one row, not two');
  await s.poll(MIN);
  assert.strictEqual(s.asked, 2, 'a stop asks for the plan again at once');
  assert.deepStrictEqual(s.limits().map((l) => [l.id, l.state]), [['qwen:plan', 'ok']], 'a reset was used, say');
  s.qwen.stop();
});

test('the plan replaces a recorded weekly window; a 5-hour one stays', () => {
  const window = (w) => ({ window: w, model: null, pct: 10, status: 'normal', resetsAt: RESET, label: null });
  const plan = Object.assign({ at: NOW }, READING);
  assert.deepStrictEqual(qwenLimits({ plan, windows: [window('7d'), window('5h')] }).map((l) => l.id), ['qwen:plan', 'qwen:5h']);
  assert.strictEqual(qwenLimits({ plan: Object.assign({}, plan, { estimated: true }) })[0].resetEstimated, true);
});

test('another account: what was known is forgotten, and a reading under way does not count', async () => {
  let finish;
  const t = setup({ answers: [READING, () => new Promise((r) => { finish = r; }), Object.assign({}, READING, { pct: 5 })] });
  t.ledger = line(NOW - MIN);
  await t.poll();
  assert.ok(t.paths.every((p) => p.startsWith(P.join('/home/test', '.qwen'))));
  t.clock += 31 * MIN;
  await t.qwen.poll();
  Object.assign(t, { account: 'work1234', home: { QWEN_HOME: '/accounts/work1234' }, ledger: null });
  t.qwen.reset();
  assert.deepStrictEqual(t.limits(), []);
  finish(READING);
  await t.qwen.settled();
  assert.deepStrictEqual(t.limits(), []);
  await t.poll(MIN);
  await t.qwen.settled();
  assert.strictEqual(t.limits()[0].pct, 5);
  assert.ok(t.paths.at(-1).startsWith(P.join('/accounts/work1234', 'usage')));
  t.qwen.stop();
});
