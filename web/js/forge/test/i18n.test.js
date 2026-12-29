import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import table from '../i18n.js';

const at = (path) => new URL(path, import.meta.url);
const sources = [
  ...readdirSync(at('..')).filter((f) => f.endsWith('.js') && f !== 'i18n.js').map((f) => at('../' + f)),
  at('../../workspaces/new-dialog.js'),
].map((url) => readFileSync(url, 'utf8')).join('\n');

const used = new Set([...sources.matchAll(/'(fg_[A-Za-z0-9_]*[A-Za-z0-9])'/g)].map((m) => m[1]));

test('every fg_ string used in forge and new-dialog exists', () => {
  assert.deepEqual([...used].filter((key) => !(key in table)).sort(), []);
});

test('every fg_ string is translated into all four languages with matching placeholders', () => {
  for (const [key, row] of Object.entries(table)) {
    assert.equal(row.length, 4, key);
    const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
    for (const text of row) {
      assert.ok(text.trim(), key + ' is empty');
      assert.equal(names(text), names(row[0]), key + ': ' + text);
    }
  }
});

test('no unused fg_ strings remain', () => {
  assert.deepEqual(Object.keys(table).filter((key) => !used.has(key)).sort(), []);
});
