import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT, ROW_HEIGHT, chunk, cleanLine, columns, conflictRegions, contextFromFullDiff, countChanges, digits,
  findGaps, gapLines, markPairs, oneSided, sideEnd, sideStart, splitRows, trailingContext, widestColumns,
} from '../model.js';

const line = (t, o, n, text = 'x') => ({ t, old: o, new: n, text });
const hunk = (oldStart, oldLines, newStart, newLines, lines) => ({ header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`, oldStart, oldLines, newStart, newLines, lines });

test('cleanLine strips a trailing CR and remembers it', () => {
  assert.deepEqual(cleanLine({ t: 'add', new: 1, text: 'a\r' }), { t: 'add', old: null, new: 1, text: 'a', cr: true, noEol: false });
  assert.equal(cleanLine({ t: 'ctx', old: 1, new: 1, text: 'a', noEol: true }).noEol, true);
});

test('columns counts tab stops and wide characters', () => {
  assert.equal(columns('abc'), 3);
  assert.equal(columns('\tx'), 5);
  assert.equal(columns('ab\tc'), 5);
  assert.equal(columns('日本'), 4);
  assert.equal(columns('ñé'), 2);
});

test('side ranges follow git for empty sides', () => {
  // "@@ -5,0 +6,2 @@": two lines inserted after old line 5.
  assert.equal(sideStart(5, 0), 6);
  assert.equal(sideEnd(5, 0), 5);
  assert.equal(sideStart(6, 2), 6);
  assert.equal(sideEnd(6, 2), 7);
});

test('findGaps finds the regions between hunks', () => {
  const ctx = (o, n) => line('ctx', o, n);
  const hunks = [
    hunk(10, 7, 10, 8, [ctx(10, 10), ctx(11, 11), ctx(12, 12), line('add', null, 13), ctx(13, 14), ctx(14, 15), ctx(15, 16)]),
    hunk(40, 3, 41, 2, [line('del', 40, null), ctx(41, 41), ctx(42, 42)]),
  ];
  assert.deepEqual(findGaps(hunks), [
    { at: 0, newStart: 1, oldStart: 1, count: 9 },
    { at: 1, newStart: 18, oldStart: 17, count: 23 },
  ]);
});

test('findGaps offers lines after the last hunk only when it may not be the end', () => {
  const full = [line('add', null, 1), line('ctx', 1, 2), line('ctx', 2, 3), line('ctx', 3, 4)];
  assert.deepEqual(findGaps([hunk(1, 3, 1, 4, full)]), [{ at: 1, newStart: 5, oldStart: 4, count: null }]);
  const short = [line('add', null, 1), line('ctx', 1, 2)];
  assert.deepEqual(findGaps([hunk(1, 1, 1, 2, short)]), []);
  assert.deepEqual(findGaps([hunk(1, 3, 1, 4, full)], { totalNew: 30 }), [{ at: 1, newStart: 5, oldStart: 4, count: 26 }]);
  assert.deepEqual(findGaps([hunk(1, 3, 1, 4, full)], { whole: true }), []);
});

test('gap lines come from a full-context diff with old numbers kept in step', () => {
  const lines = [];
  for (let i = 1; i <= 20; i += 1) lines.push(line('ctx', i, i + 2, 'line ' + i));
  lines.unshift(line('add', null, 1, 'a'), line('add', null, 2, 'b'));
  const full = contextFromFullDiff({ hunks: [{ lines }] });
  assert.equal(full.total, 22);
  const gap = { at: 1, newStart: 10, oldStart: 8, count: 5 };
  assert.deepEqual(gapLines(gap, 10, 12, full.byNew).map((l) => [l.old, l.new, l.text]), [[8, 10, 'line 8'], [9, 11, 'line 9'], [10, 12, 'line 10']]);
});

test('markPairs and splitRows line up rewritten lines', () => {
  const lines = markPairs([
    line('ctx', 1, 1, 'a'),
    line('del', 2, null, 'const token = sign(user)'),
    line('add', null, 2, '// signed with the user id'),
    line('add', null, 3, 'const token = sign(user.id)'),
    line('ctx', 3, 4, 'b'),
  ]);
  assert.equal(lines[1].pair, lines[3]);
  assert.equal(lines[3].pair, lines[1]);
  const rows = splitRows(lines).map((r) => [r.left?.old ?? null, r.right?.new ?? null]);
  assert.deepEqual(rows, [[1, 1], [null, 2], [2, 3], [3, 4]]);
});

test('layout arithmetic', () => {
  assert.equal(ROW_HEIGHT, 20);
  assert.equal(CONTEXT, 3);
  const rows = Array.from({ length: 450 }, (_, i) => i);
  assert.deepEqual(chunk(rows, 200).map((c) => c.length), [200, 200, 50]);
  const hunks = [hunk(995, 10, 995, 12, [line('ctx', 995, 995, '\tlonger line'), line('add', null, 996, 'ab')])];
  assert.equal(widestColumns(hunks), 15);
  assert.equal(digits(hunks), 4);
  assert.equal(digits([hunk(1, 1, 1, 1, [])]), 3);
  assert.equal(widestColumns([hunk(1, 1, 1, 1, [line('ctx', 1, 1, 'z'.repeat(9000))])]), 4000);
  assert.equal(trailingContext([line('add'), line('ctx'), line('ctx')]), 2);
});

test('oneSided and countChanges', () => {
  assert.equal(oneSided([hunk(0, 0, 1, 2, [line('add'), line('add')])]), 'add');
  assert.equal(oneSided([hunk(1, 1, 0, 0, [line('del')])]), 'del');
  assert.equal(oneSided([hunk(1, 1, 1, 2, [line('ctx'), line('add')])]), null);
  assert.deepEqual(countChanges([hunk(1, 2, 1, 2, [line('del'), line('add'), line('ctx'), line('add')])]), { add: 2, del: 1 });
});

test('conflictRegions labels the two sides', () => {
  const text = 'a\n<<<<<<< HEAD\nours\n||||||| base\nold\n=======\ntheirs\n>>>>>>> feature\nz\n';
  const { kinds, count, lines } = conflictRegions(text);
  assert.equal(count, 1);
  assert.equal(lines.length, 9);
  assert.deepEqual(kinds, [null, 'marker-ours', 'ours', 'marker-base', 'base', 'marker-sep', 'theirs', 'marker-theirs', null]);
});

// ---- three-way merge ----
const { conflictsOf, contextParts, pickedLines, resolvedText } = await import('../model.js');
const BLOCKS = [
  { lines: ['a', 'b'] },
  { base: ['port = 1'], ours: ['port = 2'], theirs: ['port = 3'] },
  { lines: ['c'] },
  { base: ['x'], ours: [], theirs: ['y\r'] },
];

test('a conflict keeps the lines of the side chosen', () => {
  assert.equal(conflictsOf(BLOCKS).length, 2);
  assert.deepEqual(pickedLines(BLOCKS[1], 'ours'), ['port = 2']);
  assert.deepEqual(pickedLines(BLOCKS[1], 'theirs'), ['port = 3']);
  assert.deepEqual(pickedLines(BLOCKS[1], 'both'), ['port = 2', 'port = 3']);
  assert.equal(pickedLines(BLOCKS[1], undefined), null);
  assert.equal(pickedLines(BLOCKS[1], 'base'), null);
});

test('the resolved file exists only once every conflict is decided', () => {
  assert.equal(resolvedText(BLOCKS, [], true), null);
  assert.equal(resolvedText(BLOCKS, ['ours'], true), null);
  assert.equal(resolvedText(BLOCKS, ['ours', 'ours'], true), 'a\nb\nport = 2\nc\n');
  assert.equal(resolvedText(BLOCKS, ['both', 'theirs'], true), 'a\nb\nport = 2\nport = 3\nc\ny\r\n');
  assert.equal(resolvedText(BLOCKS, ['theirs', 'both'], false), 'a\nb\nport = 3\nc\ny\r');
  assert.equal(resolvedText([{ base: ['x'], ours: [], theirs: ['y'] }], ['ours'], true), '');
});

test('agreed lines are cut to a few next to each conflict', () => {
  const lines = Array.from({ length: 10 }, (_, i) => 'l' + i);
  assert.deepEqual(contextParts(lines), { head: ['l0', 'l1', 'l2'], hidden: 4, tail: ['l7', 'l8', 'l9'] });
  assert.deepEqual(contextParts(lines, { first: true }), { head: [], hidden: 7, tail: ['l7', 'l8', 'l9'] });
  assert.deepEqual(contextParts(lines, { last: true }), { head: ['l0', 'l1', 'l2'], hidden: 7, tail: [] });
  assert.deepEqual(contextParts(['l0', 'l1', 'l2', 'l3']), { head: ['l0', 'l1', 'l2'], hidden: 0, tail: ['l3'] });
  assert.deepEqual(contextParts(['l0']), { head: ['l0'], hidden: 0, tail: [] });
});
