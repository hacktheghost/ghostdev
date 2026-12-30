// Every text of the artifacts exists in the four languages, and nothing asks for one that does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import strings from '../i18n.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const code = ['view', 'share', 'index'].map((n) => read(`../${n}.js`)).join('\n');
const server = read('../../../../server/modules/artifacts.js');
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();

test('every string exists in the four languages with the same placeholders', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) { assert.ok(value && value.trim(), key); assert.equal(placeholders(value), placeholders(values[0]), key); }
  }
});

test('every key the code names exists, and every key is used', () => {
  const named = new Set([...code.matchAll(/'(ar_[A-Za-z0-9_]+)'/g)].map((m) => m[1]).filter((k) => !k.endsWith('_')));
  assert.ok(named.size > 40);
  assert.deepEqual([...named].filter((k) => !strings[k]), []);
  assert.deepEqual(Object.keys(strings).filter((k) => !named.has(k) && !/^ar_(e|kind)_/.test(k)), []);
  for (const kind of ['html', 'site', 'markdown', 'image', 'text']) assert.ok(strings['ar_kind_' + kind], kind);
});

test('every refusal with a sentence is one the server makes', () => {
  for (const key of Object.keys(strings).filter((k) => k.startsWith('ar_e_'))) assert.ok(server.includes(`'artifacts.${key.slice(5)}'`), key);
});
