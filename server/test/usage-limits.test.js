'use strict';
// The list of limits per service, and what is read from "You've hit your ... limit".
const test = require('node:test');
const assert = require('node:assert');
const { parseReset, parseLimitHit, claudeLimits, antigravityLimits, codexLimits } = require('../lib/usage-limits');
const { createUsage } = require('../lib/usage');

const NOW = new Date(2026, 11, 29, 14, 0, 0).getTime(); // a Tuesday, 2 pm, local time
const at = (...parts) => Math.floor(new Date(...parts).getTime() / 1000);

test('the reset is read in every form Claude Code prints', () => {
  const read = (text) => parseReset(text, NOW);
  assert.deepStrictEqual(read('resets 3:45pm'), { resetsAt: at(2026, 11, 29, 15, 45), resetsDay: false });
  assert.deepStrictEqual(read('resets 9am'), { resetsAt: at(2026, 11, 30, 9), resetsDay: false }, 'already past today: tomorrow');
  assert.deepStrictEqual(read('resets Mon 12:00am'), { resetsAt: at(2027, 0, 4), resetsDay: false });
  assert.deepStrictEqual(read('resets Tue 1pm'), { resetsAt: at(2027, 0, 5, 13), resetsDay: false }, 'an hour ago: next week');
  assert.deepStrictEqual(read('resets Jan 4'), { resetsAt: at(2027, 0, 4), resetsDay: true }, 'next year, and only the day is known');
  assert.deepStrictEqual(read('resets Jan 4, 5pm'), { resetsAt: at(2027, 0, 4, 17), resetsDay: false });
  assert.deepStrictEqual(read('resets Dec 31 at 12:30am'), { resetsAt: at(2026, 11, 31, 0, 30), resetsDay: false });
  assert.deepStrictEqual(read('resets soon'), { resetsAt: null, resetsDay: false });
  assert.deepStrictEqual(parseReset('resets 5pm (Asia/Tokyo)', NOW, 'Europe/Paris'), { resetsAt: null, resetsDay: false }, 'another zone is not guessed');
  assert.strictEqual(parseReset('resets 5pm (Europe/Paris)', NOW, 'Europe/Paris').resetsAt, at(2026, 11, 29, 17));
});

test('a limit is recognised by its documented sentence only', () => {
  assert.deepStrictEqual(parseLimitHit("You've hit your Fable limit \u00b7 resets Jan 4", NOW), { kind: 'model', model: 'Fable', resetsAt: at(2027, 0, 4), resetsDay: true });
  assert.strictEqual(parseLimitHit("API Error: You\u2019ve hit your Opus limit \u00b7 resets 3:45pm", NOW).model, 'Opus');
  assert.strictEqual(parseLimitHit("You've hit your session limit \u00b7 resets 3:45pm", NOW).kind, 'session');
  assert.strictEqual(parseLimitHit("You've hit your weekly limit \u00b7 resets Mon 12:00am", NOW).kind, 'weekly');
  for (const text of ["You've hit your monthly spend limit \u00b7 raise it", "You've hit your org's monthly spend limit", 'API Error: Rate limit reached',
    'Server is temporarily limiting requests (not your usage limit)', '', null, undefined, 42]) assert.strictEqual(parseLimitHit(text, NOW), null, String(text));
});

test("Claude's list: reported windows with a percentage, a reached model without one", () => {
  const list = claudeLimits({ fiveHour: { pct: 12, resetsAt: 5 }, sevenDay: { pct: 90, resetsAt: 6 } }, [{ kind: 'model', model: 'Fable', resetsAt: 7, resetsDay: true }]);
  assert.deepStrictEqual(list.map((l) => [l.id, l.scope, l.pct, l.state, l.source]), [
    ['five_hour', 'window', 12, 'ok', 'claude-statusline'], ['seven_day', 'weekly', 90, 'near', 'claude-statusline'], ['model:fable', 'model', null, 'reached', 'claude-error']]);
  assert.strictEqual(list[2].resetsDay, true);
  // A window known only from the sentence, and one the status line reported before it filled.
  assert.deepStrictEqual(claudeLimits({}, [{ kind: 'session', resetsAt: 9 }]).map((l) => [l.id, l.pct, l.state, l.resetsAt]), [['five_hour', null, 'reached', 9]]);
  assert.deepStrictEqual(claudeLimits({ sevenDay: { pct: 97, resetsAt: 8 } }, [{ kind: 'weekly', resetsAt: 9 }]).map((l) => [l.pct, l.state, l.resetsAt]), [[97, 'reached', 8]]);
});

test('Antigravity: two buckets with two windows each; Codex: whatever buckets it names', () => {
  const agy = antigravityLimits({ gemini: { fiveHour: { pct: 1, resetsAt: 1 }, sevenDay: { pct: 77, resetsAt: 2 } }, other: { fiveHour: { pct: 0, resetsAt: null }, sevenDay: { pct: 100, resetsAt: 3 } } });
  assert.deepStrictEqual(agy.map((l) => [l.id, l.bucket, l.scope, l.state]), [['gemini:5h', 'Gemini models', 'window', 'ok'], ['gemini:weekly', 'Gemini models', 'weekly', 'ok'],
    ['other:5h', 'Claude and GPT models', 'window', 'ok'], ['other:weekly', 'Claude and GPT models', 'weekly', 'reached']]);
  assert.deepStrictEqual(antigravityLimits(null), []);
  const codex = codexLimits([{ id: 'codex', name: null, reached: true, windows: [{ slot: 'primary', pct: 99, minutes: 300, resetsAt: 1 }, { slot: 'secondary', pct: 40, minutes: 10080, resetsAt: 2 }] }]);
  assert.deepStrictEqual(codex.map((l) => [l.id, l.label, l.scope, l.state]), [['codex:primary', '5-hour limit', 'window', 'reached'], ['codex:secondary', 'Weekly limit', 'weekly', 'ok']]);
});

// ---- the life of a reached limit ----------------------------------------------------

function setup(saved = {}) {
  let clock = NOW;
  const state = Object.assign({}, saved);
  const records = new Map([['s1', { session: 's1', usage: null }], ['s2', { session: 's2', usage: null, account: 'work0001' }]]);
  const usage = createUsage({
    store: { get: (k) => structuredClone(state[k]), set: (k, v) => { state[k] = structuredClone(v); } },
    events: { emit: () => {} }, now: () => clock,
    launches: { get: (s) => records.get(s), patch: (s, fields) => Object.assign(records.get(s), fields) },
    accounts: { activeOf: () => saved.active || 'default', nameOf: (id, account) => (account === 'work0001' ? 'Work' : null) }
  });
  return {
    usage, state, wait: (ms) => { clock += ms; },
    line: (session, model, rates) => usage.record(records.get(session), { model: { display_name: model }, rate_limits: rates }),
    event: (session, name, extra) => usage.observe({ session }, Object.assign({ hook_event_name: name }, extra)),
    limits: (index = 0) => ((usage.get().services[index] || {}).limits || []).map((l) => `${l.id} ${l.state}`)
  };
}
const FABLE = { error: 'rate_limit', last_assistant_message: "You've hit your Fable limit \u00b7 resets Jan 4" };

test('the weekly meter can read 61% while a model is out: both are listed, and it survives a restart', () => {
  const t = setup();
  t.line('s1', 'Fable 5.2', { five_hour: { used_percentage: 20, resets_at: NOW / 1000 + 3600 }, seven_day: { used_percentage: 61, resets_at: NOW / 1000 + 500000 } });
  t.event('s1', 'StopFailure', FABLE);
  assert.deepStrictEqual(t.limits(), ['five_hour ok', 'seven_day ok', 'model:fable reached']);
  assert.deepStrictEqual(setup(t.state).limits(), ['five_hour ok', 'seven_day ok', 'model:fable reached']);
  const { fiveHour, sevenDay } = t.usage.get();
  assert.deepStrictEqual([fiveHour.pct, sevenDay.pct], [20, 61], 'the older fields stay as they were');
});

test('it goes away at its reset, or when a turn of that model ends well; not after a turn of another', () => {
  const t = setup();
  t.line('s1', 'Fable 5.2');
  t.event('s1', 'StopFailure', FABLE);
  t.wait(1000);
  t.event('s1', 'Stop');
  assert.deepStrictEqual(t.limits(), ['model:fable reached'], 'the model was named before the limit: it may have been switched since');
  t.line('s1', 'Opus 5.6');
  t.event('s1', 'Stop');
  assert.deepStrictEqual(t.limits(), ['model:fable reached']);
  t.line('s1', 'Fable 5.2');
  t.event('s1', 'Stop', { agent_id: 'sub' });
  assert.deepStrictEqual(t.limits(), ['model:fable reached'], "a subagent's turn says nothing");
  t.event('s1', 'Stop');
  assert.deepStrictEqual(t.limits(), []);

  t.event('s1', 'StopFailure', FABLE);
  t.wait(6 * 86400 * 1000 + 3600 * 1000); // Jan 4, 3 pm: "resets Jan 4" may still be ahead
  assert.deepStrictEqual(t.limits(), ['model:fable reached']);
  t.wait(86400 * 1000);
  assert.deepStrictEqual(t.limits(), []);
});

test('a session limit holds for every model until a turn ends well; other errors change nothing', () => {
  const t = setup();
  t.event('s1', 'StopFailure', { error: 'server_error', last_assistant_message: 'API Error: Overloaded' });
  assert.deepStrictEqual(t.limits(), []);
  t.event('s1', 'StopFailure', { error: 'rate_limit', last_assistant_message: "You've hit your session limit \u00b7 resets 3:45pm" });
  assert.deepStrictEqual(t.limits(), ['five_hour reached']);
  t.event('s1', 'Stop');
  assert.deepStrictEqual(t.limits(), []);
  t.event('s1', 'StopFailure', { error: 'rate_limit', last_assistant_message: "You've hit your Opus limit" });
  t.wait(23 * 3600 * 1000);
  assert.deepStrictEqual(t.limits(), ['model:opus reached']);
  t.wait(2 * 3600 * 1000);
  assert.deepStrictEqual(t.limits(), [], 'without a reset it is believed for a day');
});

test("each account has limits of its own; the older fields are the active account's", () => {
  const t = setup({ active: 'work0001' });
  t.line('s1', 'Opus', { five_hour: { used_percentage: 10, resets_at: NOW / 1000 + 60 } });
  t.line('s2', 'Opus', { five_hour: { used_percentage: 70, resets_at: NOW / 1000 + 60 } });
  const { fiveHour, services } = t.usage.get();
  assert.strictEqual(fiveHour.pct, 70);
  assert.deepStrictEqual(services.map((s) => [s.account && s.account.name, s.active, s.limits[0].pct]), [[null, false, 10], ['Work', true, 70]]);
});
