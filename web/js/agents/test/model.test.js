import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { can, contextText, featureLists, modelFacts, MARKS, markOf, modelName, nameOf, noticeFor, quotaText, reviewState } from '../model.js';
import strings from '../i18n.js';

const caps = (o) => ({ id: 'x', capabilities: { family: null, chat: null, model: false, modelSwitch: null, prompt: null, approvals: 'terminal', ...o } });

test('names and marks: the server first, then what is known, and a custom agent is its CLI', () => {
  assert.equal(nameOf([{ id: 'claude', name: 'Mine' }], 'claude'), 'Mine');
  assert.equal(nameOf([], 'codex'), 'Codex');
  assert.equal(nameOf([], 'constructor'), 'constructor');
  assert.equal(markOf(caps({ family: 'codex' })), MARKS.codex);
  assert.equal(markOf(null, 'claude'), MARKS.claude);
  assert.equal(markOf({ id: 'q', name: 'my tool' }).letters, 'My');
  assert.equal(markOf(null, null).letters, '?');
});

test('what an agent cannot do comes with a reason', () => {
  assert.deepEqual(can(caps({ chat: 'codex' }), 'chat'), { ok: true });
  for (const [agent, what, why] of [
    [caps({ family: 'opencode' }), 'chat', 'ag_whyChatServer'], [caps({}), 'chat', 'ag_whyChat'],
    [caps({ modelSwitch: 'menu' }), 'model', 'ag_whyModelInside'], [caps({}), 'model', 'ag_whyModel'],
    [caps({}), 'modelSwitch', 'ag_whySwitch'], [caps({}), 'approvals', 'ag_whyApprovals'], [null, 'chat', 'ag_whyUnknown'],
  ]) assert.deepEqual(can(agent, what), { ok: false, why });
});

test('models read by name, listed or not', () => {
  assert.equal(modelName('gpt-6.2-sol', [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }]), 'GPT-6.2-Sol');
  assert.equal(modelName('claude-opus-5-5-20260101'), 'Opus 5.5');
  assert.equal(modelName('claude-sonnet-5[1m]'), 'Sonnet 5 (1M)');
  assert.equal(modelName('something/else'), 'something/else');
  assert.deepEqual([contextText(1e6), contextText(272000), contextText(null)], ['1M', '272k', '']);
  assert.deepEqual([quotaText(null), quotaText({ pct: 70 }).level, quotaText({ pct: 100, exhausted: true }).key], [null, 'mid', 'ag_quotaOut']);
});

test('what a model and an agent can do: only what is known is said', () => {
  const keys = (m, o) => modelFacts(m, o).map((f) => f.key);
  const opus = { context: 1e6, maxOutput: 128000, vision: true, tools: true, efforts: ['low', 'high', 'max'], effort: null, speed: 'moderate', price: { in: 4, out: 20 }, bucket: 'account' };
  assert.deepEqual(keys(opus), ['ag_mContext', 'ag_mOutput', 'ag_mImages', 'ag_mTools', 'ag_mEfforts', 'ag_mModerate', 'ag_mPrice']);
  assert.deepEqual(modelFacts(opus)[4].vars, { from: 'low', to: 'max' });
  assert.deepEqual(keys({ vision: false, effort: 'high', bucket: 'other', context: 5 }, { context: false }), ['ag_mNoImages', 'ag_mEffort', 'ag_mOtherLimit']);
  assert.deepEqual([keys(null), keys({ context: null, vision: null, tools: null, efforts: null, speed: 'constructor' })], [[], []]);
  assert.deepEqual(featureLists(caps({ features: { images: null, mcp: true, plan: false } })),
    { yes: ['ag_fMcp'], no: ['ag_fPlan'], unknown: ['ag_fImages', 'ag_fSubagents', 'ag_fSandbox', 'ag_fWebSearch', 'ag_fImageGeneration'] });
  assert.deepEqual([featureLists(caps({ features: { images: null } })), featureLists(caps({})), featureLists(null)], [null, null, null]);
});

test('the notice over a session: its limit until somebody took over, then its review', () => {
  const from = { name: 'a', since: 10, state: 'error', limit: { resetsAt: 5 } };
  const to = { name: 'b', state: 'busy' };
  const named = (n) => ({ a: from, b: to }[n]);
  const review = { id: 'r', kind: 'review', from: { s: 'a' }, to: { s: 'b' }, createdAt: 20, feed: null };
  assert.equal(noticeFor(from, [], named).kind, 'limit');
  assert.equal(noticeFor(from, [], named).model, null);
  assert.equal(noticeFor({ ...from, limit: { resetsAt: 5, exhausted: true, model: 'Fable' } }, [], named).model, 'Fable');
  assert.equal(noticeFor(from, [], named, new Set(['limit:a:10'])), null);
  assert.equal(noticeFor(from, [{ ...review, kind: 'continue' }], named), null);
  assert.equal(noticeFor({ ...from, limit: null }, [review], named).state, 'working');
  assert.deepEqual(['perms', 'error', 'done'].map((state) => reviewState(review, { state })), ['asks', 'failed', 'ready']);
  assert.equal(reviewState(review, { state: 'input', attention: null }), 'working');
  assert.equal(reviewState(review, { state: 'input', attention: 'finished' }), 'ready');
  assert.equal(reviewState({ ...review, feed: { deliveredAt: null } }), 'sending');
  assert.equal(noticeFor({ ...from, limit: null }, [{ ...review, feed: { deliveredAt: 1 } }], named), null);
});

test('every string exists in four languages with the same placeholders, and every key used exists', () => {
  const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    assert.ok(row.every((s) => s && vars(s) === vars(row[0])), key);
  }
  const code = ['model.js', 'index.js', 'handoff.js', '../settings/agents.js'].map((f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')).join('\n');
  const used = new Set([...code.matchAll(/'(ag_[A-Za-z_]+)'/g)].map((m) => m[1]).filter((k) => k !== 'ag_state_'));
  assert.deepEqual([...used].filter((k) => !strings[k]), []);
  const unused = Object.keys(strings).filter((k) => !used.has(k) && !k.startsWith('ag_state_'));
  assert.deepEqual(unused, []);
});
