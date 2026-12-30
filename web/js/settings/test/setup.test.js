// Installing agent CLIs: every finding, cause and way the server can name is said in the four
// languages, and the buttons of a failure come in a sensible order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import strings from '../setup-i18n.js';
import { atLeast, causeText, findingText, groups, methodKey, progressOf, remedies } from '../setup-model.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const server = (file) => read('../../../../server/lib/agent-setup/' + file);
const holes = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
const all = (text, re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))];

test('four languages with the same placeholders', () => {
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    for (const text of row) assert.equal(new Set(holes(text).split(',')).size, new Set(holes(row[0]).split(',')).size, key);
    for (const text of row) for (const hole of holes(text).split(',')) assert.ok(holes(row[0]).includes(hole), `${key} ${hole}`);
  }
});

test('everything the server names has its text', () => {
  const findings = all(server('plan.js'), /(?:code: |[a-z]\()'([a-z]+[A-Z]\w+|proxy)'/g);
  assert.ok(findings.length > 15, String(findings));
  for (const code of findings) assert.ok(strings['as_f_' + code], code);
  const methods = all(server('index.js').match(/METHODS = \[.*\]/)[0], /'([\w-]+)'/g);
  for (const m of methods) for (const p of ['m', 'go']) assert.ok(strings[methodKey(p, m)], m);
  const causes = [...all(server('classify.js'), /cause: '(\w+)'/g), ...all(server('classify.js'), /^\s*\['(\w+)',/gm), 'cancelled', 'notOnPath', 'exits', 'unknown', 'permission', 'engine', 'network', 'noSpace'];
  for (const c of causes) assert.ok(strings['as_c_' + c], c);
  const failures = all(server('runtime.js'), /(?:\{ code: |failure\()'([a-z]\w+)'/g).filter((c) => c !== 'cancelled');
  for (const c of [...failures, 'http', 'checksum', 'tar', 'unpack', 'doesNotRun', 'noSpace', 'permission', 'network', 'noBuild']) assert.ok(strings['as_n_' + c], c);
  const errors = ['plan.js', 'index.js', 'runtime.js'].flatMap((f) => all(server(f), /'(agent(?:Setup|Runtime)\.\w+)'/g));
  const core = read('../../i18n/core-codes.js');
  for (const c of errors) assert.ok(strings['as_e_' + c.replace('.', '_')] || core.includes('or_c_' + c.replace('.', '_')), c);
});

test('every key used in the code exists', () => {
  const code = readdirSync(new URL('..', import.meta.url)).filter((f) => /^(setup-(?!i18n)|agent)/.test(f)).map((f) => read('../' + f)).join('\n');
  for (const key of all(code, /'(as_[a-zA-Z_]+)'/g).filter((k) => !k.endsWith('_'))) assert.ok(strings[key], key);
});

test('versions as people write them', () => {
  assert.deepEqual(['>=22.0.0', '>=22.19.0', '>= 20', '22', '^20.19.0 || >=22.12.0'].map(atLeast), ['22+', '22.19+', '20+', '22+', '^20.19.0 || >=22.12.0']);
  assert.deepEqual(findingText({ code: 'nodeTooOld', params: { have: '20.19.2', need: '>=22.0.0' } }).vars, { have: '20.19.2', need: '22+' });
  assert.equal(findingText({ code: 'diskLow', params: { free: 10, need: 300 } }).vars.need, 300);
});

test('a cause says more when its details are known, and an unknown one is not guessed', () => {
  assert.equal(causeText('permission').key, 'as_c_permission');
  assert.equal(causeText('permission', { path: '/x' }).key, 'as_c_permission_path');
  assert.equal(causeText('engine', { have: '18' }).key, 'as_c_engine');
  assert.equal(causeText('brandNew', {}, () => false).key, 'as_c_unknown');
});

test('groups and remedies', () => {
  const f = (code, level, solved = false) => ({ code, level, solved, params: {} });
  assert.deepEqual(groups({ findings: [f('a', 'info'), f('b', 'warn', true), f('c', 'block')] }).map((g) => [g.id, g.findings[0].code]), [['blocked', 'c'], ['solved', 'b'], ['notes', 'a']]);
  const run = (cause, others) => remedies({ method: 'npm', cause, others }).map((r) => (r.again ? 'again' : r.method));
  assert.deepEqual(run('permission', ['npm-private', 'vendor', 'npm-user']), ['npm-private', 'vendor', 'again']);
  assert.deepEqual(run('network', ['npm-user']), ['again', 'npm-user']);
  assert.deepEqual(run('unknown', []), ['again']);
  assert.equal(progressOf({ status: 'downloading', received: 5e6, total: 10e6 }).value, 0.5);
  assert.deepEqual(progressOf({ status: 'downloading', received: 5.04e6, total: 57e6 }).vars, { done: '5.0', total: '57' });
  assert.equal(progressOf({ status: 'downloading', received: 0, total: 0 }).key, 'as_nodeStarting');
  assert.equal(progressOf({ status: 'unpacking', received: 0, total: 0 }).value, null);
});
