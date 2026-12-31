// The setup page: what it lists and picks, and its texts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import strings from '../i18n.js';
import { agentRows, joinPath, pickAgent, pickFolder, recommended, shellOrder, shownRows, warnings } from '../model.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const holes = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
const agent = (id, more) => ({ id, name: id, builtin: true, available: false, ...more });
const account = (state) => ({ accounts: [{ id: 'default', active: true, state }] });

const agents = [{ id: 'shell', name: 'Shell', builtin: true, available: true }, agent('claude'), agent('codex'), agent('gemini'), agent('qwen'), agent('pi'), agent('kiro'), agent('mine', { builtin: false, available: true }), agent('gone', { builtin: false })];
const install = { available: false, installCommand: 'x' };
const versions = { claude: { available: true, installed: '2.1.0' }, codex: { available: true, installed: '0.9.0' }, gemini: { ...install, superseded: { name: 'Antigravity' } }, qwen: { available: true, problem: { code: 'engine' } }, pi: install, kiro: { available: false } };
const rows = agentRows(agents, versions, { claude: account('out'), codex: account('in') });

test('agents: the ones that can start first, none that cannot be had', () => {
  assert.deepEqual(rows.map((r) => [r.id, r.state]), [['codex', 'ready'], ['mine', 'ready'], ['claude', 'out'], ['qwen', 'broken'], ['pi', 'absent'], ['kiro', 'manual']]);
  assert.equal(rows[0].version, '0.9.0');
  // Before the versions have come, what the list of agents says.
  assert.deepEqual(agentRows(agents).filter((r) => r.id === 'mine').map((r) => r.state), ['ready']);
  assert.deepEqual(shownRows(rows, false).map((r) => r.id), ['codex', 'mine', 'claude', 'qwen', 'pi']);
  assert.equal(shownRows(rows, true).length, 6);
  const none = agentRows(agents.slice(1, 7), Object.fromEntries(['claude', 'codex', 'gemini', 'qwen', 'pi', 'kiro'].map((id) => [id, install])));
  assert.equal(shownRows(none, false).length, 4);
});

test('the agent to start with', () => {
  assert.equal(pickAgent(rows, null), 'codex');
  assert.equal(pickAgent(rows, 'claude'), 'claude');
  assert.equal(pickAgent(rows, 'qwen'), 'codex', 'one that does not start is not kept');
  assert.equal(pickAgent(rows, 'shell'), 'shell');
  assert.equal(pickAgent([], null), 'shell');
});

test('the folder to start with', () => {
  const repos = [{ path: '/a' }, { path: '/b' }];
  assert.deepEqual(pickFolder(repos, null), { kind: 'repo', path: '/a' });
  assert.deepEqual(pickFolder(repos, { kind: 'repo', path: '/b' }), { kind: 'repo', path: '/b' });
  assert.deepEqual(pickFolder(repos, { kind: 'repo', path: '/gone' }), { kind: 'repo', path: '/a' });
  assert.deepEqual(pickFolder([], null), { kind: 'new', path: null });
  assert.deepEqual(pickFolder([], null, false), { kind: 'folder', path: null });
  assert.deepEqual(pickFolder(repos, { kind: 'folder', path: '/x' }), { kind: 'folder', path: '/x' });
  assert.equal(joinPath('C:\\Users\\a\\Projects', 'x', 'win32'), 'C:\\Users\\a\\Projects\\x');
});

test('what will not work is said', () => {
  assert.deepEqual(warnings({ git: { ok: true }, agent: 'codex' }, rows), []);
  assert.deepEqual(warnings({ git: { ok: false }, agent: 'claude' }, rows), ['su_noGit', 'su_signInFirst']);
  assert.deepEqual(warnings({ git: { ok: true }, agent: 'shell' }, []), ['su_noAgent']);
});

test('PowerShell first', () => {
  const s = (...ids) => ids.map((id) => ({ id }));
  assert.deepEqual(shellOrder(s('gitbash', 'cmd', 'powershell', 'pwsh')).map((x) => x.id), ['pwsh', 'powershell', 'cmd', 'gitbash']);
  assert.equal(recommended(s('cmd', 'powershell')), 'powershell');
  assert.equal(recommended(s('bash', 'zsh')), null);
});

test('four languages with the same placeholders; every key named exists and is used', () => {
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    for (const text of row) { assert.ok(text.trim(), key); assert.equal(holes(text), holes(row[0]), key); }
  }
  const code = ['../index.js', '../model.js', '../../app/commands.js', '../../workbench/states.js'].map(read).join('\n');
  const named = new Set([...code.matchAll(/'(su_[a-zA-Z_]+)'/g)].map((m) => m[1]).filter((k) => !k.endsWith('_')));
  for (const key of named) assert.ok(strings[key], key);
  const states = ['ready', 'unknown', 'out', 'broken', 'absent', 'manual'].map((s) => 'su_' + s);
  for (const key of Object.keys(strings)) assert.ok(named.has(key) || states.includes(key) || /^su_(sh|e)_/.test(key), `${key} is not used`);
  for (const code of new Set([...read('../../../../server/modules/setup.js').matchAll(/'setup\.(\w+)'/g)].map((m) => m[1]))) assert.ok(strings['su_e_' + code], code);
});
