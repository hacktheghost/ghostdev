// The word under a finger, dragging a selection, and where its bar goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'select-model.js');
const { wordAt, extend, goesOn, moveEnd, placeBar, textOf } = await import('data:text/javascript,' + encodeURIComponent(readFileSync(file, 'utf8')));

const word = (text, column) => { const [a, b] = wordAt([...text], column); return text.slice(a, b); };

test('a word is what one would copy: paths, addresses and options are whole', () => {
  assert.equal(word('see web/js/main.js:12: for it', 10), 'web/js/main.js:12');
  assert.equal(word('open https://a.example/x?y=1#z now', 12), 'https://a.example/x?y=1#z');
  assert.equal(word('git push --force-with-lease', 14), '--force-with-lease');
  assert.equal(word('say "hello" (now)', 6), 'hello');
  assert.equal(word('│ done. │', 3), 'done');
});

test('a finger beside a word gets it; one in the open gets a cell', () => {
  assert.equal(word('ls   -la', 3), 'ls');
  assert.equal(word('ls        -la', 6), ' ');
  assert.deepEqual(wordAt(['a', 'b'], 9), [0, 2]);
});

test('wide characters keep their second cell', () => {
  assert.deepEqual(wordAt([' ', '你', '', '好', '', ' ', 'x'], 1), [1, 5]);
});

test('dragging extends from the word either way; ends change places when crossed', () => {
  const first = { from: 100, to: 105 };
  assert.deepEqual(extend(first, 120), { from: 100, to: 121 });
  assert.deepEqual(extend(first, 90), { from: 90, to: 105 });
  assert.deepEqual(extend(first, 102), first);
  assert.deepEqual(moveEnd({ from: 10, to: 20 }, 'to', 25), { from: 10, to: 26, end: 'to' });
  assert.deepEqual(moveEnd({ from: 10, to: 20 }, 'to', 5), { from: 5, to: 11, end: 'from' });
  assert.deepEqual(moveEnd({ from: 10, to: 20 }, 'from', 30), { from: 19, to: 31, end: 'to' });
  assert.deepEqual(moveEnd({ from: 10, to: 20 }, 'from', 19), { from: 19, to: 20, end: 'from' });
});

test('the bar stays on the screen: over, under, or at the top', () => {
  const base = { left: 0, right: 40, width: 200, height: 44, viewWidth: 390, viewHeight: 600 };
  assert.deepEqual(placeBar({ ...base, top: 300, bottom: 320 }), { x: 8, y: 246 });
  assert.deepEqual(placeBar({ ...base, top: 10, bottom: 30, left: 360, right: 390 }), { x: 182, y: 70 });
  assert.equal(placeBar({ ...base, top: 0, bottom: 600 }).y, 8);
});

test('a word broken at the edge of the screen is copied whole; lines stay lines', () => {
  const rows = ['see https:', '//a.ex/b  ', '│ box    │', '│ box    │', 'last      '].map((r) => [...r]);
  assert.deepEqual(rows.map((r, i) => goesOn(r, rows[i + 1])), [true, false, false, false, false]);
  assert.equal(textOf(rows.map((cells, i) => ({ cells, on: goesOn(cells, rows[i + 1]) }))), 'see https://a.ex/b\n│ box    │\n│ box    │\nlast');
});
