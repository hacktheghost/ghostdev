import test from 'node:test';
import assert from 'node:assert/strict';
import { diffHunks, diffOps, splitLines } from '../linediff.js';

// Applying the script to `a` must give `b`, and keep the equal lines equal.
function apply(a, b) {
  const ops = diffOps(a, b);
  const out = [];
  let i = 0;
  let j = 0;
  for (const op of ops) {
    if (op === '=') { assert.equal(a[i], b[j]); out.push(a[i]); i += 1; j += 1; }
    else if (op === '-') i += 1;
    else { out.push(b[j]); j += 1; }
  }
  assert.equal(i, a.length);
  assert.deepEqual(out, b);
  return ops;
}

test('the last newline does not count as a line', () => {
  assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines('a\n\n'), ['a', '']);
});

test('the script turns one file into the other with as few edits as possible', () => {
  const edits = (ops) => ops.replace(/=/g, '').length;
  assert.equal(edits(apply(['a', 'b', 'c'], ['a', 'x', 'c'])), 2);
  assert.equal(edits(apply([], ['a'])), 1);
  assert.equal(edits(apply(['a'], [])), 1);
  assert.equal(edits(apply(['a', 'b', 'c', 'a', 'b', 'b', 'a'], ['c', 'b', 'a', 'b', 'a', 'c'])), 5);
});

test('random edits always apply', () => {
  let seed = 7;
  const rand = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let round = 0; round < 300; round += 1) {
    const a = Array.from({ length: rand(30) }, () => 'l' + rand(6));
    const b = [...a];
    for (let k = rand(8); k > 0; k -= 1) {
      const at = rand(b.length + 1);
      if (rand(2)) b.splice(at, 0, 'n' + rand(4));
      else b.splice(at, 1);
    }
    apply(a, b);
  }
});

test('hunks carry three lines of context and their own line numbers', () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const after = [...before];
  after[1] = 'two';
  after.splice(20, 0, 'inserted');
  const { hunks, total } = diffHunks(before.join('\n') + '\n', after.join('\n') + '\n');
  assert.equal(total, 31);
  assert.deepEqual(hunks.map((h) => h.header), ['@@ -1,5 +1,5 @@', '@@ -18,6 +18,7 @@']);
  assert.deepEqual(hunks[1].lines.filter((l) => l.t === 'add'), [{ t: 'add', old: null, new: 21, text: 'inserted' }]);
});

test('equal files have no hunks, a new file is all additions', () => {
  assert.deepEqual(diffHunks('a\n', 'a\n').hunks, []);
  assert.deepEqual(diffHunks('', 'a\nb\n').hunks.map((h) => h.header), ['@@ -0,0 +1,2 @@']);
});
