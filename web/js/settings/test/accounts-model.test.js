import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { activeAccount, defaultMode, flowSteps, isLoopback, listed, needsSignIn, stateOf } from '../accounts-model.js';
import table from '../../i18n/accounts.js';

const agent = (extra = {}) => ({ id: 'claude', installed: true, superseded: false, accounts: [{ id: 'default', active: true, state: 'out' }], signin: { command: 'a', localCommand: 'a' }, ...extra });

test('the state of a card is that of the account in use', () => {
  const two = agent({ accounts: [{ id: 'default', active: false, state: 'out' }, { id: 'w', active: true, state: 'in' }] });
  assert.equal(activeAccount(two).id, 'w');
  assert.equal(stateOf(two), 'in');
  assert.equal(stateOf(agent({ installed: false })), 'absent');
});

test('installed agents first; a replaced one only while it is installed', () => {
  const ids = (list) => listed(list).map((a) => a.id);
  assert.deepEqual(ids([agent({ id: 'a', installed: false }), agent({ id: 'b' }), agent({ id: 'c', installed: false, superseded: true }), agent({ id: 'd', superseded: true })]), ['b', 'd', 'a']);
});

test('first run: offered when something is installed and nobody signed in', () => {
  assert.equal(needsSignIn([agent()]), true);
  assert.equal(needsSignIn([agent({ installed: false })]), false, 'install comes first');
  for (const state of ['in', 'saved', 'key']) assert.equal(needsSignIn([agent(), agent({ accounts: [{ state }] })]), false, state);
});

test("the server's own browser is proposed only on that machine", () => {
  const two = agent({ signin: { command: 'x login --device-auth', localCommand: 'x login' } });
  assert.equal(defaultMode(two, 'localhost'), 'local');
  assert.equal(defaultMode(two, '192.168.1.5'), 'remote');
  assert.equal(defaultMode(agent(), 'localhost'), 'remote');
  assert.deepEqual(['127.0.0.1', '[::1]', 'app.localhost', 'localhost.evil.example', '127.0.0.1.evil.example'].map(isLoopback), [true, true, true, false, false]);
});

test('the steps of a sign-in follow what the program printed', () => {
  const flow = (extra) => flowSteps({ action: 'signin', state: 'running', mode: 'remote', kind: 'code', url: null, code: null, inside: null, ...extra });
  assert.deepEqual(flow(), ['wait']);
  assert.deepEqual(flow({ url: 'u', code: 'c' }), ['open', 'code']);
  assert.deepEqual(flow({ url: 'u', kind: 'paste' }), ['open', 'paste']);
  assert.deepEqual(flow({ inside: '/login' }), ['inside']);
  assert.deepEqual(flow({ mode: 'local' }), ['browser']);
  assert.deepEqual(flow({ state: 'done' }), []);
});

test('every string of this view exists in four languages, and none is left over', () => {
  const js = new URL('../../', import.meta.url);
  const files = ['settings/accounts.js', 'settings/accounts-flow.js', 'topbar/usage.js', 'topbar/index.js', 'ui/limit-warning.js', 'sidebar/index.js', 'settings/controls.js', 'app/commands.js'];
  const source = files.map((f) => readFileSync(new URL(f, js), 'utf8')).join('\n') + readFileSync(new URL('../index.html', js), 'utf8');
  const used = [...source.matchAll(/['"`](acc_\w*[A-Za-z0-9])['"`]/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(used)].filter((k) => !(k in table)), []);
  const prefixes = [...source.matchAll(/['"`](acc_\w+_)['"`]/g)].map((m) => m[1]);
  assert.deepEqual(Object.keys(table).filter((k) => !new RegExp(`\\b${k}\\b`).test(source) && !prefixes.some((p) => k.startsWith(p))), []);
  const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
  for (const [key, row] of Object.entries(table)) {
    assert.equal(row.length, 4, key);
    for (const text of row) { assert.ok(text.trim(), key); assert.equal(names(text), names(row[0]), `${key}: ${text}`); }
  }
  assert.ok(readdirSync(new URL('settings/', js)).includes('accounts.js'));
});
