import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  chosen, chosenIn, createSelection, dirOf, fileOff, keepUnchanged, matchOff, nameOf, replaceTargets, requestOf, sameQuery, segments,
  toggleFile, toggleMatch,
} from '../model.js';

const match = (line, extra = {}) => ({ line, col: 1, len: 3, text: 'old x', at: 0, ...extra });
const files = () => [
  { path: 'a.js', rev: 'r1', count: 3, matches: [match(1), match(2), match(3)] },
  { path: 'src/b.js', rev: 'r2', count: 1, matches: [match(9)] },
  { path: 'big.txt', rev: 'r3', count: 500, matches: [match(1), match(2)] }, // more than the server listed
];

test('everything is replaced until something is left out', () => {
  const s = createSelection();
  assert.deepEqual(chosen(s, files()), { files: 3, matches: 504 });
  assert.deepEqual(replaceTargets(s, files()), [{ path: 'a.js', rev: 'r1' }, { path: 'src/b.js', rev: 'r2' }, { path: 'big.txt', rev: 'r3' }]);
});

test('files and single matches can be left out and taken back', () => {
  const s = createSelection();
  toggleFile(s, 'src/b.js');
  toggleMatch(s, 'a.js', 2);
  toggleMatch(s, 'a.js', 0);
  toggleMatch(s, 'big.txt', 1);
  assert.equal(fileOff(s, 'src/b.js'), true);
  assert.equal(matchOff(s, 'src/b.js', 0), true); // with its file
  assert.equal(matchOff(s, 'a.js', 0), true);
  assert.equal(matchOff(s, 'a.js', 1), false);
  assert.equal(chosenIn(s, files()[0]), 1);
  assert.deepEqual(chosen(s, files()), { files: 2, matches: 500 });
  assert.deepEqual(replaceTargets(s, files()), [{ path: 'a.js', rev: 'r1', except: [0, 2] }, { path: 'big.txt', rev: 'r3', except: [1] }]);

  toggleMatch(s, 'a.js', 1); // nothing of a.js is left
  assert.deepEqual(replaceTargets(s, files()).map((f) => f.path), ['big.txt']);
  toggleFile(s, 'src/b.js');
  for (const i of [0, 1, 2]) toggleMatch(s, 'a.js', i);
  toggleMatch(s, 'big.txt', 1);
  assert.deepEqual(chosen(s, files()), { files: 3, matches: 504 });
  assert.equal(s.matches.size, 0);
});

test('a result line is cut around its match, with the replacement when previewing', () => {
  const m = { line: 4, col: 11, len: 6, text: 'const x = needle + 1;', at: 10, to: 'thread' };
  assert.deepEqual(segments(m, false), { before: 'const x = ', hit: 'needle', to: null, after: ' + 1;', cutStart: false });
  assert.equal(segments(m, true).to, 'thread');
  assert.equal(segments({ ...m, to: '' }, true).to, ''); // a deletion is still a preview
  assert.equal(segments({ ...m, to: undefined }, true).to, null);
  assert.equal(segments({ ...m, col: 300, at: 60 }, false).cutStart, true);
  // Indentation goes, and a long lead keeps only its end.
  assert.equal(segments({ ...m, text: '    needle', at: 4, col: 5 }, false).before, '');
  const long = segments({ line: 1, col: 41, len: 6, text: 'a'.repeat(30) + ' call(x, needle)', at: 39 }, false);
  assert.deepEqual([long.before, long.cutStart], ['a'.repeat(15) + ' call(x, ', true]);
});

test('new results keep what was left out only in files that did not change', () => {
  const s = createSelection();
  toggleFile(s, 'src/b.js');
  toggleMatch(s, 'a.js', 1);
  toggleMatch(s, 'big.txt', 0);
  const after = files().filter((f) => f.path !== 'big.txt').map((f) => (f.path === 'a.js' ? { ...f, rev: 'other' } : f));
  keepUnchanged(s, files(), after);
  assert.equal(fileOff(s, 'src/b.js'), true);
  assert.equal(matchOff(s, 'a.js', 1), false);
  assert.equal(s.matches.has('big.txt'), false);
});

test('the request follows the fields', () => {
  const fields = { query: 'x', regex: true, matchCase: false, word: false, include: ' src ', replace: 'y', replacing: false };
  assert.equal(requestOf({ ...fields, query: '' }), null);
  assert.deepEqual(requestOf(fields), { query: 'x', regex: true, matchCase: false, word: false, include: 'src' });
  assert.deepEqual(requestOf({ ...fields, include: '', replacing: true }), { query: 'x', regex: true, matchCase: false, word: false, replace: 'y' });
  assert.equal(requestOf({ ...fields, replace: '', replacing: true }).replace, '');
  assert.equal(sameQuery(requestOf(fields), requestOf({ ...fields })), true);
  assert.equal(sameQuery(requestOf(fields), requestOf({ ...fields, replacing: true })), false);
  assert.equal(sameQuery(requestOf(fields), null), false);
});

test('paths split into folder and name', () => {
  assert.deepEqual([dirOf('a/b/c.js'), nameOf('a/b/c.js')], ['a/b/', 'c.js']);
  assert.deepEqual([dirOf('c.js'), nameOf('c.js')], ['', 'c.js']);
});

// ---- strings ----
const at = (path) => new URL(path, import.meta.url);
const table = (await import('data:text/javascript,' + encodeURIComponent(readFileSync(at('../strings.js'), 'utf8')))).default;
const source = readFileSync(at('../index.js'), 'utf8');
const used = new Set([...source.matchAll(/'(sr_[A-Za-z0-9]*[A-Za-z0-9])'/g)].map((m) => m[1]));
for (const key of ['sr_matches', 'sr_files', 'sr_more', 'sr_notReplaced', 'sr_confirmTitle', 'sr_replaced']) used.add(key).add(key + '1');

test('every string the panel uses exists, in four languages with the same placeholders, and none is left over', () => {
  assert.deepEqual([...used].filter((key) => !(key in table)).sort(), []);
  assert.deepEqual(Object.keys(table).filter((key) => !used.has(key)).sort(), []);
  const names = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
  for (const [key, row] of Object.entries(table)) {
    assert.equal(row.length, 4, key);
    for (const text of row) {
      assert.ok(text.trim(), key);
      assert.equal(names(text), names(row[0]), key + ': ' + text);
    }
  }
});
