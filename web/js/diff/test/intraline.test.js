import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, diffWords, pairLines, alignRows, similarity } from '../intraline.js';

const slices = (text, spans) => spans.map(([a, b]) => text.slice(a, b));

test('tokenize splits words, whitespace and punctuation', () => {
  assert.deepEqual(tokenize('a_b  = foo(1);'), ['a_b', '  ', '=', ' ', 'foo', '(', '1', ')', ';']);
  assert.deepEqual(tokenize('niño+café'), ['niño', '+', 'café']);
});

test('diffWords marks only the changed words', () => {
  const a = 'const user = await findByEmail(email);';
  const b = 'const user = await findByEmail(email.toLowerCase());';
  const d = diffWords(a, b);
  assert.deepEqual(slices(a, d.a), []);
  assert.deepEqual(slices(b, d.b), ['.toLowerCase()']);
  assert.ok(d.similarity > 0.6);
});

test('diffWords bridges whitespace between two changes', () => {
  const a = 'return foo bar;';
  const b = 'return baz qux;';
  const d = diffWords(a, b);
  assert.deepEqual(slices(a, d.a), ['foo bar']);
  assert.deepEqual(slices(b, d.b), ['baz qux']);
});

test('diffWords gives up on unrelated lines', () => {
  const d = diffWords('import fs from "node:fs";', 'if (!user) return null');
  assert.deepEqual(d.a, []);
  assert.deepEqual(d.b, []);
});

test('diffWords handles very long lines with a prefix/suffix fallback', () => {
  const head = 'x'.repeat(3000);
  const a = head + 'OLD' + head;
  const b = head + 'NEWER' + head;
  const d = diffWords(a, b);
  assert.deepEqual(slices(a, d.a), ['OLD']);
  assert.deepEqual(slices(b, d.b), ['NEWER']);
});

test('diffWords of equal lines is empty', () => {
  assert.deepEqual(diffWords('same', 'same'), { a: [], b: [], similarity: 1 });
});

test('pairLines keeps order and skips an inserted line', () => {
  const dels = ['function login(email, password) {', '  return db.query(email)'];
  const adds = ['// Looks the user up by e-mail.', 'function login(email, password, opts) {', '  return db.query(email.toLowerCase())'];
  assert.deepEqual(pairLines(dels, adds), [[0, 1], [1, 2]]);
});

test('pairLines does not pair unrelated lines', () => {
  assert.deepEqual(pairLines(['alpha beta gamma'], ['{ "x": 1 }']), []);
});

test('pairLines copes with large blocks', () => {
  const dels = Array.from({ length: 300 }, (_, i) => `const value${i} = compute(${i});`);
  const adds = Array.from({ length: 300 }, (_, i) => `const value${i} = compute(${i}, true);`);
  const pairs = pairLines(dels, adds);
  assert.equal(pairs.length, 300);
  assert.deepEqual(pairs[299], [299, 299]);
});

test('alignRows pads the shorter side and zips unpaired runs', () => {
  const dels = ['a', 'b', 'c'];
  const adds = ['x', 'b2', 'y', 'z'];
  const rows = alignRows(dels, adds, [[1, 1]]);
  assert.deepEqual(rows, [
    { left: 'a', right: 'x' },
    { left: 'b', right: 'b2' },
    { left: 'c', right: 'y' },
    { left: null, right: 'z' },
  ]);
});

test('similarity is a symmetric ratio', () => {
  assert.equal(similarity('a b c', 'c b a'), 1);
  assert.equal(similarity('a b', 'x y'), 0);
  assert.equal(similarity('', ''), 1);
  assert.equal(similarity('a', ''), 0);
});

test('a rewritten file pairs its lines in order, without comparing them all', () => {
  const dels = Array.from({ length: 9000 }, (_, i) => `const a${i} = ${i};`);
  const adds = Array.from({ length: 8000 }, (_, i) => `let b${i} = load(${i});`);
  const started = performance.now();
  const pairs = pairLines(dels, adds);
  assert.ok(performance.now() - started < 100);
  assert.equal(pairs.length, 8000);
  assert.deepEqual(pairs[7999], [7999, 7999]);
});
