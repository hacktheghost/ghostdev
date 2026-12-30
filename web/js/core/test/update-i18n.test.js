// The texts of the desktop application's update notice (app/update.js, i18n/update.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import strings from '../../i18n/update.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();

test('every string exists in the four languages with the same placeholders', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) { assert.ok(value.trim(), key); assert.equal(placeholders(value), placeholders(values[0]), key); }
  }
});

test('every key named exists, and every key is used', () => {
  const named = new Set([...(read('../../app/update.js') + read('../../../index.html')).matchAll(/['"](upd_\w+)['"]/g)].map((m) => m[1]));
  assert.deepEqual([...named].sort(), Object.keys(strings).sort());
});
