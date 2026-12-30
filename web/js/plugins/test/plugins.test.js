// Plugins in the interface, without a page: what a panel may ask for, what a theme may set, what
// the confirmation says, and that every text exists in the four languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import strings from '../i18n.js';
import { STORE_LIMIT, contextFor, createBridge, plain } from '../bridge.js';
import { asks, commandLine, errorKey, placesFor, themesIn, typeOf } from '../model.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
const server = ['plugins.js', 'plugins/source.js'].map((n) => read(`../../../../server/modules/${n}`)).join('\n');

function bridge(permissions) {
  const seen = { stored: {}, notes: [], clock: 0 };
  const answer = createBridge({ permissions, context: () => ({ lang: 'en' }), read: () => seen.stored, write: (all) => { seen.stored = all; }, notify: (text) => seen.notes.push(text), now: () => seen.clock });
  return { seen, ask: (method, params) => answer({ id: 1, method, params }), answer };
}
const codeOf = (said) => said.error?.code;

test('a page gets only what its plugin asked for', () => {
  const none = bridge([]);
  assert.deepEqual(none.ask('context.get'), { id: 1, result: { lang: 'en' } });
  for (const [method, params] of [['storage.get', { key: 'a' }], ['storage.set', { key: 'a', value: 1 }], ['notify', { text: 'x' }]]) assert.equal(codeOf(none.ask(method, params)), 'permission');
  for (const method of ['fetch', 'constructor', '__proto__', 'toString', 7, undefined]) assert.equal(codeOf(none.ask(method)), 'method');
  for (const junk of [null, 'x', 5, {}, { id: {} }, { method: 'notify' }]) assert.equal(none.answer(junk), null);
});

test('storage: small, plain and by key', () => {
  const { ask, seen } = bridge(['storage']);
  assert.equal(ask('storage.get', { key: 'a' }).result, null);
  assert.equal(ask('storage.get', { key: '__proto__' }).result, null);
  assert.equal(ask('storage.set', { key: 'a', value: { n: [1] } }).result, true);
  assert.deepEqual(ask('storage.get', { key: 'a' }).result, { n: [1] });
  assert.equal(codeOf(ask('storage.set', { key: 'b', value: 'x'.repeat(STORE_LIMIT) })), 'full');
  assert.equal(codeOf(ask('storage.set', { key: '', value: 1 })), 'params');
  assert.equal(codeOf(ask('storage.set', { key: 'b', value: 1n })), 'params');
  assert.equal(codeOf(ask('storage.set')), 'params');
  ask('storage.set', { key: 'a', value: null });
  assert.deepEqual(seen.stored, {});
});

test('messages: one line, short, and not too often', () => {
  const { ask, seen } = bridge(['notify']);
  assert.equal(ask('notify', { text: `a\n\u202eb${'x'.repeat(500)}` }).result, true);
  assert.ok(seen.notes[0].startsWith('a b') && seen.notes[0].length === 200);
  assert.equal(codeOf(ask('notify', { text: 'again' })), 'busy');
  seen.clock = 2500;
  assert.equal(ask('notify', { text: 'again' }).result, true);
  assert.equal(codeOf(ask('notify', { text: '\u200b' })), 'params');
  assert.equal(plain(' x '), 'x');
});

test('the workspace is told only with that permission, and not all of it', () => {
  const all = { lang: 'es', colors: {}, workspace: { id: 'w', name: 'Fix', branch: 'fix', status: 'ready', path: '/srv/secret', env: 'x' }, project: { id: 'p', name: 'shop', path: '/srv' } };
  assert.deepEqual(contextFor({ permissions: ['storage'], ...all }), { lang: 'es', colors: {} });
  assert.deepEqual(contextFor({ permissions: ['workspace'], ...all }).workspace, { id: 'w', name: 'Fix', branch: 'fix', state: 'ready', project: { id: 'p', name: 'shop' } });
  assert.equal(contextFor({ permissions: ['workspace'], lang: 'es', colors: {}, workspace: null }).workspace, null);
});

test('a theme sets the known colours and nothing else', async () => {
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const { TOKENS, propertiesOf, triplet } = await import('../../core/theme.js');
  const { DEFAULTS } = (await import('node:module')).createRequire(import.meta.url)('../../../../server/modules/plugins/theme.js');
  assert.deepEqual(TOKENS, Object.keys(DEFAULTS));
  assert.equal(triplet('#0b0c0f'), '11 12 15');
  const set = propertiesOf({ colors: { bg: '#010203', text: 'url(https://x)', evil: '#ffffff' } });
  assert.deepEqual(Object.entries(set).filter(([, v]) => v), [['--bg', '#010203'], ['--card-rgb', '1 2 3'], ['--content-rgb', '1 2 3']]);
  assert.ok(Object.values(propertiesOf(null)).every((v) => v === null));
  assert.ok(Object.values(propertiesOf({ colors: 'x' })).every((v) => v === null));
});

const plugin = { theme: null, panel: null, skills: [], servers: [], targets: [], enabled: true };
const db = { name: 'db', command: 'npx', args: ['-y', 'a b', '$(id)'], url: '', values: [{ name: 'T', value: '${T}' }], secrets: [{ name: 'T', label: 'Token' }], reads: ['HOME'] };

test('the confirmation says the command, the scripts and what is read', () => {
  assert.equal(commandLine(db), 'npx -y "a b" "$(id)"');
  const skill = { name: 's', allowedTools: ['Bash'], hooks: true, commands: true, files: [{ name: 'run.sh', path: 's/run.sh', size: 1, script: true }] };
  const said = asks({ ...plugin, theme: { colors: { bg: '#000000' }, terminal: {} }, panel: { title: 'P', page: 'p.html', size: 1, permissions: ['storage'] }, skills: [skill], servers: [db] });
  assert.deepEqual(said.map((x) => x.kind), ['theme', 'panel', 'skill', 'mcp']);
  const lines = said.flatMap((x) => x.lines);
  for (const key of ['pl_p_storage', 'pl_a_tools', 'pl_a_hooks', 'pl_a_commands', 'pl_a_scripts', 'pl_a_runs', 'pl_a_reads']) assert.ok(lines.some((l) => l.key === key), key);
  assert.ok(lines.some((l) => l.code === commandLine(db)));
  for (const line of lines) if (line.key) assert.equal(placeholders(strings[line.key][0]), Object.keys(line.vars || {}).map((k) => `{${k}}`).sort().join(), line.key);
});

test('where a plugin can go', () => {
  const projects = [{ id: 'a', name: 'A', writable: true, userWritable: true }, { id: 'b', name: 'B', writable: false, userWritable: false }];
  assert.deepEqual(placesFor(plugin, projects).map((x) => [x.project, x.scope]), [['a', 'project'], ['a', 'user']]);
  assert.deepEqual(placesFor({ ...plugin, servers: [db] }, projects).map((x) => x.scope), ['project']);
  assert.deepEqual(placesFor({ ...plugin, targets: [{ project: 'a', scope: 'project' }, { project: 'z', scope: 'user' }] }, projects), []);
  assert.deepEqual(themesIn([{ enabled: false, theme: {} }, { enabled: true, theme: null }]), []);
  assert.deepEqual(['/srv/x', '~/x', 'C:\\x', 'https://h/x', 'git@h:x', 'ext::sh -c id'].map(typeOf), ['folder', 'folder', 'folder', 'git', 'git', 'git']);
});

test('every text exists in the four languages with the same placeholders', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) { assert.ok(value?.trim(), key); assert.equal(placeholders(value), placeholders(values[0]), key); }
  }
});

test('every key the code names exists, and every key is used', () => {
  const code = ['index', 'section', 'review', 'panel', 'model'].map((n) => read(`../${n}.js`)).join('\n');
  const named = new Set([...code.matchAll(/'(pl_\w+)'/g)].map((m) => m[1]).filter((k) => !k.endsWith('_')));
  assert.deepEqual([...named].filter((k) => !strings[k]), []);
  assert.deepEqual(Object.keys(strings).filter((k) => !named.has(k) && !/^pl_(e|p)_/.test(k)), []);
});

test('every refusal of the server has its sentence, with parameters the server sends', () => {
  const codes = new Set([...server.matchAll(/'plugin\.(\w+)'/g)].map((m) => m[1]));
  assert.ok(codes.size > 20);
  assert.deepEqual([...codes].filter((c) => !strings['pl_e_' + c]), []);
  assert.deepEqual(Object.keys(strings).filter((k) => /^pl_e_(?!harness_)/.test(k) && !codes.has(k.slice(5))), []);
  const has = (key) => key in strings || key === 'hn_e_json';
  assert.deepEqual(errorKey({ code: 'plugin.url', params: { a: 1 } }, has), { key: 'pl_e_url', vars: { a: 1 } });
  assert.equal(errorKey({ code: 'harness.exists' }, has).key, 'pl_e_harness_exists');
  assert.equal(errorKey({ code: 'harness.json' }, has).key, 'hn_e_json');
  assert.equal(errorKey({ code: 'folder.outside' }, has), null);
});
