import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import relay from '../../i18n/relay.js';

test('remote access: every text in four languages, with the same values, and every key used exists', () => {
  const vars = (text) => (text.match(/\{\w+\}/g) || []).sort().join();
  for (const [key, row] of Object.entries(relay)) {
    assert.equal(row.length, 4, key);
    for (const text of row) assert.ok(text && vars(text) === vars(row[0]), `${key}: ${text}`);
  }
  const source = fs.readFileSync(new URL('../relay.js', import.meta.url), 'utf8');
  const used = [...source.matchAll(/t\('(relay\w*)'[,)]/g)].map((m) => m[1]).filter((k) => k !== 'relay_');
  assert.ok(used.length > 20);
  for (const key of [...used, 'relay_online', 'relay_connecting', 'relay_refused']) assert.ok(relay[key], key);
});
