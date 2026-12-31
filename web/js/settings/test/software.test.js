// Programs ghostdev installs: what is said of them, and that all of it can be said.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import strings from '../software-i18n.js';
import setup from '../setup-i18n.js';
import { amount, consentText, endText, historyText, noticeOf, rowOf, signedIn, stepsOf, updatesOf, waitText, waysOut, whyText, withJob, working } from '../software-model.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const server = readdirSync(new URL('../../../../server/lib/software/', import.meta.url)).map((f) => read('../../../../server/lib/software/' + f)).join('\n');
const all = (text, re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))];
const holes = (s) => [...new Set(s.match(/\{\w+\}/g) || [])].sort().join();
const table = { ...setup, ...strings };
const has = (key) => key in table;
const t = (key, vars = {}) => table[key][0].replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
const job = (more) => ({ key: 'a', id: 'qwen', name: 'Qwen Code', kind: 'agent', action: 'install', method: 'managed', state: 'running', wait: null, from: null, to: '1.0.0', cause: null, params: {}, others: [], queuedAt: 1,
  steps: [{ id: 'download', state: 'running', received: 5e6, total: 2e7 }, { id: 'install', state: 'waiting', received: 0, total: 0 }], ...more });

test('four languages with the same placeholders', () => {
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    for (const text of row) { assert.ok(text, key); assert.equal(holes(text), holes(row[0]), key); }
  }
});

test('everything the server names has its text', () => {
  for (const c of all(server, /'software\.(\w+)'/g).filter((c) => !['updated', 'updateFailed'].includes(c))) assert.ok(strings['sw_e_' + c], c);
  for (const c of ['updated', 'updateFailed']) assert.ok(strings['sw_n_' + c], c);
  const causes = all(server, /failure\('(\w+)'/g).filter((c) => !['cancelled'].includes(c));
  assert.ok(causes.length > 5, String(causes));
  for (const c of causes) assert.ok(setup['as_c_' + c], c);
  for (const id of ['node', 'download', 'install', 'check']) assert.ok(strings['sw_s_' + id], id);
  for (const by of ['ghostdev', 'npm', 'brew', 'winget', 'volta', 'bun', 'vendor', 'store', 'msi', 'dotnet', 'installer', 'other']) assert.ok(strings['sw_b_' + by], by);
  assert.match(read('../../machine/strings.js'), /ma_e_agentUpdating/);
});

test('every key used in the code exists', () => {
  const code = ['software-job.js', 'software-install.js', 'software-model.js', 'software-state.js', 'agents.js', 'controls.js', 'setup-node.js', '../setup/index.js'].map((f) => read('../' + f)).join('\n');
  const used = all(code, /'(sw_[a-zA-Z0-9_]+)'/g).filter((k) => !k.endsWith('_'));
  assert.ok(used.length > 60);
  for (const key of used) assert.ok(strings[key], key);
});

test('the steps of a job, and signing in as the last of an installation', () => {
  assert.deepEqual(stepsOf(job(), { signIn: true }).map((s) => [s.id, s.state, s.value]), [['download', 'running', 0.25], ['install', 'waiting', null], ['signin', 'waiting', null]]);
  assert.equal(stepsOf(job({ state: 'done' }), { signIn: true }).at(-1).state, 'next');
  assert.equal(stepsOf(job({ action: 'update' }), { signIn: true }).length, 2);
  assert.deepEqual(amount({ state: 'running', received: 61e6, total: 115e6 }).vars, { done: '61', total: '115' });
  assert.deepEqual(amount({ state: 'done', received: 61e6, total: 115e6 }), { key: 'sw_got', vars: { done: '115' } });
  assert.equal(waitText({ code: 'busy', params: { count: 1 } }).key, 'sw_w_busy');
  assert.equal(waitText({ code: 'brandNew' }).key, 'sw_w_machine');
});

test('how it ended, and what can be done about it', () => {
  assert.equal(endText(job({ state: 'done' })).key, 'sw_doneInstall');
  assert.equal(endText(job({ action: 'update', from: '0.9.0' })).key, 'sw_doneUpdate');
  assert.equal(endText(job({ action: 'update', from: '1.0.0' })).key, 'sw_doneSame');
  assert.equal(endText(job({ action: 'rollback', from: '1.1.0' })).key, 'sw_doneBack');
  const ways = (more) => waysOut(job({ state: 'failed', ...more })).map((w) => (w.again ? 'again' : w.way));
  assert.deepEqual(ways({ cause: 'network', others: ['script'] }), ['again', 'script', 'terminal'], 'the terminal is the last');
  assert.deepEqual(ways({ cause: 'exits', others: ['script'] }), ['script', 'again', 'terminal']);
  assert.deepEqual(ways({ cause: 'noSpace', kind: 'tool' }), ['again'], 'no terminal for a tool');
  assert.deepEqual(ways({ cause: 'exits', action: 'rollback', others: ['script'] }), ['again']);
  assert.equal(whyText('brandNew', {}, has).key, 'sw_unknown', 'it does not speak of a terminal');
  assert.equal(whyText('noSpace', {}, has).key, 'as_c_noSpace');
});

test('the confirmation says what, from whom and where', () => {
  const say = (plan) => { const s = consentText({ name: 'Pi', version: '1.2.0', from: 'registry.npmjs.org', where: '/x', ...plan }, t, has); return t(s.key, s.vars); };
  assert.equal(say({ method: 'managed', size: 115e6 }), 'ghostdev downloads Pi 1.2.0 from registry.npmjs.org (about 115 MB), checks it, and puts it in /x.');
  assert.match(say({ method: 'managed', version: null }), /downloads Pi from registry\.npmjs\.org, checks/);
  assert.match(say({ method: 'script', where: null }), /to a file and runs that file\. It puts Pi in its usual folder/);
  assert.match(say({ method: 'own', by: 'store' }), /installed with the Microsoft Store or winget/);
});

test('rows, the badge and the sign-in', () => {
  const item = (more) => ({ id: 'qwen', available: true, version: '1.0.0', latest: '1.1.0', update: true, skipped: false, selfUpdates: false, problem: null, superseded: null, ...more });
  assert.deepEqual(rowOf(item()), { state: 'ok', action: 'update', newer: '1.1.0', skipped: null });
  assert.deepEqual(rowOf(item({ skipped: true })), { state: 'ok', action: null, newer: null, skipped: '1.1.0' });
  assert.equal(rowOf(item({ selfUpdates: true })).action, null, 'one that updates itself is left alone');
  assert.equal(rowOf(item({ problem: { code: 'exits' } })).action, 'repair');
  assert.equal(rowOf(item({ available: false })).action, 'install');
  assert.equal(rowOf(item({ available: false, superseded: { name: 'x' } })).action, null);
  assert.equal(rowOf(null).action, null);
  assert.equal(updatesOf({ items: [item(), item({ id: 'b', skipped: true }), item({ id: 'c' })], jobs: [job({ id: 'c' })] }).length, 1);
  assert.equal(updatesOf(null).length, 0);
  assert.deepEqual([signedIn({ accounts: [{ state: 'key' }] }), signedIn({ accounts: [{ state: 'in' }, { state: 'out', active: true }] }), signedIn(undefined)], ['in', 'out', null]);
});

test('events in any order, the history and the notices', () => {
  const state = { items: [], jobs: [job({ key: 'new', queuedAt: 5 })] };
  assert.equal(withJob(state, job({ key: 'old', queuedAt: 1, state: 'done' })), state, 'an older job does not replace a newer one');
  assert.equal(working(withJob(state, job({ key: 'new', queuedAt: 5, state: 'done' })).jobs[0]), false);
  const there = withJob({ items: [{ id: 'qwen', available: false, latest: '1.0.0', update: false }], jobs: [] }, job({ state: 'done' })).items[0];
  assert.deepEqual([there.available, there.version, there.by, there.update], [true, '1.0.0', 'ghostdev', false], 'no "Install" beside "it is installed"');
  assert.equal(historyText({ name: 'Pi', action: 'update', from: '1', to: '2', ok: true }).key, 'sw_h_update');
  assert.equal(historyText({ name: 'Pi', action: 'update', from: null, to: '2', ok: true }).key, 'sw_h_install');
  assert.equal(historyText({ name: 'Pi', action: 'update', to: '2', ok: false }).key, 'sw_h_failed');
  const said = noticeOf({ code: 'software.updateFailed', params: { name: 'Pi', from: '1.0', cause: 'exits', causeParams: { status: 1 } } }, { t, has });
  assert.equal(said.title, 'Pi could not be updated');
  assert.match(said.body, /status 1.*1\.0 stays in use/);
  assert.match(noticeOf({ code: 'software.updated', params: { name: 'Pi', from: '1.0', to: '1.1', older: 2 } }, { t, has }).body, /From 1\.0 to 1\.1\. 2 open/);
  assert.equal(noticeOf({ code: 'other' }, { t, has }), null);
});
