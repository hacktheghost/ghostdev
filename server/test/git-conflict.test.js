'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');
const { parseMerged, markerSize } = require('../modules/git/conflict');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

// A repository where `theirs` is being merged into `main` and stops on conflicts.
function conflicted(name, base, ours, theirs, { extra } = {}) {
  const dir = box.repo(name, base);
  box.git(dir, 'checkout', '-q', '-b', 'theirs');
  for (const [path, content] of Object.entries(theirs)) {
    if (content === null) fs.rmSync(P.join(dir, path)); else box.write(dir, path, content);
  }
  box.commitAll(dir, 'theirs');
  box.git(dir, 'checkout', '-q', 'main');
  for (const [path, content] of Object.entries(ours)) {
    if (content === null) fs.rmSync(P.join(dir, path)); else box.write(dir, path, content);
  }
  box.commitAll(dir, 'ours');
  if (extra) extra(dir);
  try { box.git(dir, 'merge', 'theirs'); } catch (e) { /* stops on the conflict */ }
  return dir;
}

const TEXT = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const text = (changes = {}) => TEXT.map((line, i) => changes[i + 1] ?? line).join('\n') + '\n';

test('the merged text is cut into agreeing and conflicting blocks', () => {
  const m = (n, c) => c.repeat(n);
  const out = ['a', `${m(7, '<')} ours`, 'x', `${m(7, '|')} base`, 'b', m(7, '='), 'y', `${m(7, '>')} theirs`, 'c', ''].join('\n');
  assert.deepStrictEqual(parseMerged(out, 7), {
    blocks: [{ lines: ['a'] }, { ours: ['x'], base: ['b'], theirs: ['y'] }, { lines: ['c'] }], eof: true
  });
  // Lines that only look like markers stay content, and CRLF markers are still markers.
  const crlf = ['<<<<<<< ours', `${m(8, '<')} ours\r`, 'x\r', `${m(8, '|')} base\r`, `${m(8, '=')}\r`, '=======\r', `${m(8, '>')} theirs\r`, 'end'].join('\n');
  assert.deepStrictEqual(parseMerged(crlf, 8), {
    blocks: [{ lines: ['<<<<<<< ours'] }, { ours: ['x\r'], base: [], theirs: ['=======\r'] }, { lines: ['end'] }], eof: false
  });
  assert.strictEqual(parseMerged(`${m(7, '<')} ours\nx\n`, 7), null);
  assert.strictEqual(markerSize(['a\nb']), 7);
  assert.strictEqual(markerSize(['<<<<<<< HEAD\n', '=========\n']), 10);
});

test('a conflict is served as base, ours and theirs per block', async () => {
  const dir = conflicted('three', { 'f.txt': text() },
    { 'f.txt': text({ 2: 'TWO ours', 9: 'NINE ours' }) },
    { 'f.txt': text({ 2: 'TWO theirs', 5: 'FIVE theirs', 9: 'NINE theirs' }) });
  const ws = box.workspace(dir);
  const data = await api.fetch('conflict', { ws, path: 'f.txt' });
  assert.strictEqual(data.operation, 'merge');
  assert.strictEqual(data.labels.ours, 'main');
  assert.match(data.labels.theirs, /^[0-9a-f]{7,}$/);
  assert.deepStrictEqual(data.sides, { base: true, ours: true, theirs: true });
  assert.strictEqual(data.eof, true);
  assert.deepStrictEqual(data.blocks, [
    { lines: ['one'] },
    { ours: ['TWO ours'], base: ['two'], theirs: ['TWO theirs'] },
    { lines: ['three', 'four', 'FIVE theirs', 'six', 'seven', 'eight'] }, // merged cleanly
    { ours: ['NINE ours'], base: ['nine'], theirs: ['NINE theirs'] },
    { lines: ['ten'] }
  ]);

  // Not a conflict, not a file, not inside.
  assert.strictEqual((await api.get('conflict', { ws, path: 'nope.txt' })).status, 409);
  assert.strictEqual((await api.get('conflict', { ws, path: '../f.txt' })).status, 403);
});

test('resolving writes the file, stages it and ends the conflict', async () => {
  const dir = conflicted('fix', { 'f.txt': text(), 'run.sh': 'a\n' },
    { 'f.txt': text({ 2: 'TWO ours' }), 'run.sh': 'ours\n' }, { 'f.txt': text({ 2: 'TWO theirs' }), 'run.sh': 'theirs\n' },
    { extra: (d) => { fs.chmodSync(P.join(d, 'run.sh'), 0o755); box.commitAll(d, 'mode'); } });
  const ws = box.workspace(dir);
  assert.match(box.read(dir, 'f.txt'), /<<<<<<< HEAD/);

  const noHeader = await api.request('POST', '/git/resolve', { body: { ws, path: 'f.txt', content: 'x' }, headers: { 'X-Ghostdev': '' } });
  assert.strictEqual(noHeader.status, 403);
  assert.match(box.read(dir, 'f.txt'), /<<<<<<< HEAD/);

  const content = text({ 2: 'TWO ours\nTWO theirs' });
  assert.deepStrictEqual(await api.send('resolve', { ws, path: 'f.txt', content }), { ok: true });
  assert.strictEqual(box.read(dir, 'f.txt'), content);
  assert.strictEqual(String(box.staged(dir, 'f.txt')), content);
  let status = await api.fetch('status', { ws, fresh: 1 });
  assert.deepStrictEqual(status.files.filter((f) => f.conflicted).map((f) => f.path), ['run.sh']);

  await api.send('resolve', { ws, path: 'run.sh', content: 'both\n' });
  assert.strictEqual(fs.statSync(P.join(dir, 'run.sh')).mode & 0o777, 0o755);
  status = await api.fetch('status', { ws, fresh: 1 });
  assert.strictEqual(status.files.some((f) => f.conflicted), false);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.ghostdev')), []);

  // Resolved already: neither route has anything to act on.
  assert.strictEqual((await api.post('resolve', { ws, path: 'f.txt', content: 'again\n' })).status, 409);
  assert.strictEqual(box.read(dir, 'f.txt'), content);
  assert.strictEqual((await api.post('resolve', { ws, path: 'f.txt' })).status, 400);
  await api.send('continue', { ws });
  assert.strictEqual((await api.fetch('status', { ws, fresh: 1 })).operation, null);
});

test('conflicts that are not between two texts have no blocks', async () => {
  const dir = conflicted('odd', { 'gone.txt': 'a\n', 'img.bin': Buffer.from([0, 1, 2]), 'both.txt': 'x\n' },
    { 'gone.txt': 'changed\n', 'img.bin': Buffer.from([0, 9, 9]), 'new.txt': 'ours\n' },
    { 'gone.txt': null, 'img.bin': Buffer.from([0, 7, 7]), 'new.txt': 'theirs\n' });
  const ws = box.workspace(dir);
  const deleted = await api.fetch('conflict', { ws, path: 'gone.txt' });
  assert.deepStrictEqual([deleted.blocks, deleted.reason, deleted.sides], [null, 'deleted', { base: true, ours: true, theirs: false }]);
  const binary = await api.fetch('conflict', { ws, path: 'img.bin' });
  assert.deepStrictEqual([binary.blocks, binary.reason], [null, 'binary']);
  // Added on both sides: there is no base, the whole file is one block.
  const added = await api.fetch('conflict', { ws, path: 'new.txt' });
  assert.deepStrictEqual(added.sides, { base: false, ours: true, theirs: true });
  assert.deepStrictEqual(added.blocks, [{ ours: ['ours'], base: [], theirs: ['theirs'] }]);
});

test('read-only mode of the file explorer also stops resolutions', async () => {
  const dir = conflicted('readonly', { 'f.txt': text() }, { 'f.txt': text({ 2: 'TWO ours' }) }, { 'f.txt': text({ 2: 'TWO theirs' }) });
  const ws = box.workspace(dir);
  const before = box.read(dir, 'f.txt');
  const readOnly = await box.boot();
  readOnly.app.cfg.filesRw = false;
  const refused = await readOnly.post('resolve', { ws, path: 'f.txt', content: 'written in read-only mode\n' });
  assert.strictEqual(refused.status, 403);
  assert.strictEqual(refused.body.code, 'files.readOnly');
  assert.strictEqual(box.read(dir, 'f.txt'), before);
  // The conflict can still be read.
  assert.strictEqual((await readOnly.fetch('conflict', { ws, path: 'f.txt' })).blocks.length > 0, true);
});
