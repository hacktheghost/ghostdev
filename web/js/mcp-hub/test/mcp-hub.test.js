import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePairs, printPairs } from '../pairs.js';
import strings from '../i18n.js';

test('lines of names and values; a name alone keeps what is stored', () => {
  assert.deepEqual(parsePairs('A=1\n\n B = x=y \nKEEP\n'), { A: '1', B: 'x=y', KEEP: null });
  assert.deepEqual(parsePairs(printPairs(['A', 'B'])), { A: null, B: null });
});
test('every string is in the four languages, with the same variables', () => {
  for (const [key, texts] of Object.entries(strings)) {
    assert.equal(texts.length, 4, key);
    const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
    for (const s of texts) assert.ok(s && vars(s) === vars(texts[0]), key);
  }
});
