import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import strings from '../i18n.js';

const at = (path) => new URL(path, import.meta.url);
const read = (path) => readFileSync(at(path), 'utf8');
const sources = readdirSync(at('..')).filter((f) => f.endsWith('.js') && f !== 'i18n.js').map((f) => read('../' + f)).join('\n');
const server = ['../../../../server/modules/harness.js', ...readdirSync(at('../../../../server/modules/harness')).map((f) => '../../../../server/modules/harness/' + f)].map(read).join('\n');
const camel = (s) => s.replace(/[-.]([a-z0-9])/g, (m, c) => c.toUpperCase());
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();

test('every string exists in the four languages with the same placeholders', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) assert.ok(value && value.trim(), key);
    for (const value of values) assert.equal(placeholders(value), placeholders(values[0]), key);
  }
});

test('every key written in the code is defined', () => {
  const used = [...sources.matchAll(/['`](hn_[A-Za-z0-9_]*)(?=['`$])/g)].map((m) => m[1]).filter((k) => !k.endsWith('_'));
  assert.ok(used.length > 100);
  assert.deepEqual(used.filter((k) => !strings[k]), []);
});

test('every request error and every problem of the backend has its own text', () => {
  const errors = new Set([...server.matchAll(/'harness\.([a-z0-9-]+)'/g)].map((m) => m[1]));
  assert.ok(errors.size > 20);
  assert.deepEqual([...errors].filter((c) => !strings[`hn_e_${camel(c)}`]), []);
  const problems = new Set([
    ...server.matchAll(/\b(?:error|warning|info)\(\s*'([a-z0-9]+-[a-z0-9-]+)'/g),
    ...server.matchAll(/problem\(\s*[\w.?:' ]+,\s*'([a-z0-9-]+)'/g),
  ].map((m) => m[1]));
  assert.ok(problems.size > 50);
  assert.deepEqual([...problems].filter((c) => !strings[`hn_p_${camel(c)}`]), []);
});

test('every fact the confirmations can list has its own text', () => {
  const facts = new Set([...sources.matchAll(/(?:fact\(|code: )'([A-Za-z]+)'/g)].map((m) => m[1]));
  for (const extra of ['connect', 'start', 'hooksOff', 'hooksOn']) facts.add(extra);
  assert.deepEqual([...facts].filter((c) => !strings[`hn_f_${c}`]), []);
});
