// Every text of the agent browser exists in the four languages, and nothing asks for one that does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import strings from '../i18n.js';
import { VERBS } from '../model.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const code = ['view', 'index', 'settings'].map((n) => read(`../${n}.js`)).join('\n');
const server = read('../../../../server/modules/browser.js') + read('../../../../server/modules/browser/actions.js') + read('../../../../server/modules/browser/policy.js');
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();

test('every string exists in the four languages with the same placeholders', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) { assert.ok(value && value.trim(), key); assert.equal(placeholders(value), placeholders(values[0]), key); }
  }
});

test('every key the code names exists, and every key is used', () => {
  const named = new Set([...code.matchAll(/'(ab_[A-Za-z0-9_]+)'/g)].map((m) => m[1]).filter((k) => !k.endsWith('_')));
  assert.ok(named.size > 40);
  assert.deepEqual([...named].filter((k) => !strings[k]), []);
  const built = /^ab_(did|e|none|mode)_/;
  assert.deepEqual(Object.keys(strings).filter((k) => !named.has(k) && !built.test(k)), []);
  assert.deepEqual(VERBS.filter((v) => !strings['ab_did_' + v]), []);
});

test('every reason for a refusal has its sentence', () => {
  for (const reason of ['ghostdev', 'never', 'private', 'port', 'mode', 'allowlist']) assert.ok(server.includes(`'${reason}'`) && strings['ab_e_blocked_' + reason], reason);
  for (const reason of ['off', 'user', 'given', 'missing']) assert.ok(server.includes(`'${reason}'`) && strings['ab_none_' + reason], reason);
});
