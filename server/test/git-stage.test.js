'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { WIN, posixOnly } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createSandbox, expected } = require('./helpers/git-harness');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

const porcelain = (dir) => box.porcelain(dir).split('\n').filter(Boolean).sort();
const index = (dir, path) => String(box.staged(dir, path));
const hunks = async (ws, path, extra = {}) => (await api.fetch('diff', { ws, path, ...extra })).hunks;
const changed = (hunk) => hunk.lines.map((l, i) => (l.t === 'ctx' ? -1 : i)).filter((i) => i >= 0);

test('stage and unstage paths, including renames and deletions', async () => {
  const dir = box.repo('paths', { 'a': 'a\n', 'b': 'b\n', 'c': 'c\n', 'sub/d': 'd\n' });
  box.write(dir, 'a', 'A\n');
  fs.rmSync(P.join(dir, 'b'));
  fs.renameSync(P.join(dir, 'c'), P.join(dir, 'c2'));
  box.write(dir, 'sub/d', 'D\n');
  box.write(dir, 'sub/new', 'n\n');
  const ws = box.workspace(dir);

  await api.send('stage', { ws, paths: ['a', 'b', 'c', 'c2'] });
  assert.deepStrictEqual(porcelain(dir), [' M sub/d', '?? sub/new', 'D  b', 'M  a', 'R  c -> c2']);
  await api.send('unstage', { ws, paths: ['c2', 'b'] }); // the new name alone unstages the rename
  assert.deepStrictEqual(porcelain(dir), [' D b', ' D c', ' M sub/d', '?? c2', '?? sub/new', 'M  a']);
  await api.send('stage', { ws, paths: ['sub'] });
  assert.deepStrictEqual(porcelain(dir), [' D b', ' D c', '?? c2', 'A  sub/new', 'M  a', 'M  sub/d']);
  await api.send('unstage', { ws, all: true });
  assert.deepStrictEqual(porcelain(dir), [' D b', ' D c', ' M a', ' M sub/d', '?? c2', '?? sub/new']);
  await api.send('stage', { ws, all: true });
  assert.deepStrictEqual(porcelain(dir), ['A  sub/new', 'D  b', 'M  a', 'M  sub/d', 'R  c -> c2']);
  await api.send('unstage', { ws, all: true });
  await api.send('unstage', { ws, all: true }); // nothing left: still fine
  assert.strictEqual((await api.post('stage', { ws, paths: ['no-such-file'] })).status, 404);
  assert.strictEqual((await api.post('stage', { ws, paths: [] })).status, 400);
  assert.strictEqual((await api.post('stage', { ws })).status, 400);
});

test('staging what is already staged is not an error', async () => {
  const dir = box.repo('again', { 'a': 'a\n', 'b': 'b\n', 'c': 'c\n' });
  fs.rmSync(P.join(dir, 'a'));
  box.git(dir, 'mv', 'b', 'b2');
  box.git(dir, 'add', '-A');
  box.write(dir, 'c', 'C\n');
  const ws = box.workspace(dir);
  await api.send('stage', { ws, paths: ['a', 'b', 'b2', 'c'] });
  assert.deepStrictEqual(porcelain(dir), ['D  a', 'M  c', 'R  b -> b2']);
});

test('lines of an untracked file that git would convert are not picked', async () => {
  const dir = box.repo('filtered', { '.gitattributes': '* text=auto\n' });
  box.write(dir, 'win', 'a\r\nb\r\n');
  box.write(dir, 'unix', 'a\nb\n');
  const ws = box.workspace(dir);
  const [hunk] = await hunks(ws, 'win');
  const part = await api.post('stage-hunk', { ws, path: 'win', hunk: hunk.header, lines: [0] });
  assert.strictEqual(part.status, 400, JSON.stringify(part.body));
  await api.send('stage-hunk', { ws, path: 'win', hunk: hunk.header });
  assert.strictEqual(index(dir, 'win'), 'a\nb\n');
  const [plain] = await hunks(ws, 'unix');
  await api.send('stage-hunk', { ws, path: 'unix', hunk: plain.header, lines: [1] });
  assert.strictEqual(index(dir, 'unix'), 'b\n');
});

test('stage and unstage before the first commit', async () => {
  const dir = box.repo('unborn', null);
  box.write(dir, 'x', '1\n2\n');
  const ws = box.workspace(dir);
  await api.send('stage', { ws, all: true });
  assert.deepStrictEqual(porcelain(dir), ['A  x']);
  await api.send('unstage', { ws, paths: ['x'] });
  assert.deepStrictEqual(porcelain(dir), ['?? x']);
  const [hunk] = await hunks(ws, 'x');
  await api.send('stage-hunk', { ws, path: 'x', hunk: hunk.header, lines: [1] });
  assert.strictEqual(index(dir, 'x'), '2\n');
});

test('stage all leaves conflicts and nested repositories alone', async () => {
  const dir = box.repo('careful', { 'f': 'base\n' });
  box.git(dir, 'checkout', '-q', '-b', 'side');
  box.write(dir, 'f', 'side\n');
  box.commitAll(dir, 'side');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'f', 'main\n');
  box.commitAll(dir, 'main');
  assert.throws(() => box.git(dir, 'merge', 'side'));
  box.repo(P.join('careful', 'nested'));
  box.write(dir, 'plain', 'p\n');
  const ws = box.workspace(dir);
  await api.send('stage', { ws, all: true });
  assert.deepStrictEqual(porcelain(dir).filter((l) => !l.endsWith('nested/')), ['A  plain', 'UU f']);
  assert.strictEqual((await api.post('unstage', { ws, paths: ['f'] })).status, 409);
  const hunk = await api.post('stage-hunk', { ws, path: 'f', hunk: '@@ -1 +1 @@' });
  assert.deepStrictEqual([hunk.status, hunk.body.conflicts], [409, true]);
  box.write(dir, 'f', 'resolved\n');
  await api.send('stage', { ws, paths: ['f'] }); // naming the file marks it resolved
  assert.strictEqual(index(dir, 'f'), 'resolved\n');
});

test('stage and unstage all work with any file name, and keep nested repositories out', { skip: posixOnly('a file name that is not UTF-8; NTFS names are UTF-16') }, async () => {
  const dir = box.repo('bytes-in-names', { 'kept': 'k\n' });
  const odd = (name) => Buffer.from(`${dir}/${name}`, 'latin1');
  fs.writeFileSync(odd('caf\xe9.txt'), 'not UTF-8 in the name\n');
  box.write(dir, 'año.txt', 'UTF-8\n');
  box.repo(P.join('bytes-in-names', 'repositorio-anidado-ñ'));
  const ws = box.workspace(dir);
  const staged = () => box.git(dir, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean).sort();
  await api.send('stage', { ws, all: true });
  assert.deepStrictEqual(staged(), ['"a\\303\\261o.txt"', '"caf\\351.txt"']);
  await api.send('unstage', { ws, all: true });
  assert.deepStrictEqual(staged(), []);
  const mangled = await api.post('discard', { ws, paths: ['caf\ufffd.txt'] });
  assert.strictEqual(mangled.status, 409, 'refused, not reported as done');
  assert.ok(fs.existsSync(odd('caf\xe9.txt')));
});

test('discard restores from the index and deletes only untracked files', async () => {
  const dir = box.repo('discard', { 'mod': 'v1\n', 'gone': 'g\n', 'partly': 'p1\n', 'staged': 's1\n', '.gitignore': '*.log\n' });
  box.write(dir, 'mod', 'v2\n');
  fs.rmSync(P.join(dir, 'gone'));
  box.write(dir, 'partly', 'p2\n');
  box.git(dir, 'add', 'partly');
  box.write(dir, 'partly', 'p3\n');
  box.write(dir, 'staged', 's2\n');
  box.git(dir, 'add', 'staged');
  box.write(dir, 'new/deep/file', 'n\n');
  box.write(dir, 'new/keep.log', 'ignored\n');
  box.write(dir, 'other/only', 'o\n');
  const outside = box.path('outside-dir');
  box.write(outside, 'precious', 'do not delete\n');
  fs.symlinkSync(outside, P.join(dir, 'escape'));
  const ws = box.workspace(dir);

  const result = await api.send('discard', { ws, paths: ['mod', 'gone', 'partly', 'staged', 'new', 'other/only', 'escape', 'absent'] });
  assert.deepStrictEqual(result.restored.sort(), ['gone', 'mod', 'partly']);
  assert.deepStrictEqual(result.deleted.sort(), ['escape', 'new/deep/file', 'other/only']);
  assert.deepStrictEqual(result.skipped.sort(), ['absent', 'staged']);
  assert.strictEqual(box.read(dir, 'partly'), 'p2\n', 'staged changes survive');
  assert.deepStrictEqual(porcelain(dir), ['M  partly', 'M  staged']);
  assert.strictEqual(box.read(dir, 'new/keep.log'), 'ignored\n', 'ignored files are never removed');
  assert.ok(!fs.existsSync(P.join(dir, 'new/deep')) && !fs.existsSync(P.join(dir, 'other')), 'emptied directories are removed');
  assert.strictEqual(box.read(outside, 'precious'), 'do not delete\n');
});

test('discard: intent-to-add, renames and refusals', async () => {
  const dir = box.repo('discard2', { 'from': 'line 1\nline 2\nline 3\n' });
  box.write(dir, 'ita', 'intended\n');
  box.git(dir, 'add', '-N', 'ita');
  fs.renameSync(P.join(dir, 'from'), P.join(dir, 'to'));
  box.git(dir, 'add', '-N', 'to');
  const ws = box.workspace(dir);
  await api.send('discard', { ws, paths: ['ita', 'to'] });
  assert.deepStrictEqual(porcelain(dir), []);
  assert.strictEqual(box.read(dir, 'from'), 'line 1\nline 2\nline 3\n');

  box.repo(P.join('discard2', 'nested'));
  const nested = await api.post('discard', { ws, paths: ['nested'] });
  assert.strictEqual(nested.status, 409);
  assert.ok(fs.existsSync(P.join(dir, 'nested', '.git')), 'a nested repository is never deleted');
  for (const paths of [['.'], [''], ['/'], ['.git'], ['.git/config'], ['a/.GIT/x']]) {
    const r = await api.post('discard', { ws, paths });
    assert.ok(r.status === 400 || r.status === 403, `${JSON.stringify(paths)} -> ${r.status}`);
  }
});

const TWENTY = `${Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
const three = TWENTY.replace('line 1\n', 'first\n').replace('line 10\n', 'middle\nextra\n').replace('line 20\n', 'last\n');

test('stage and unstage single hunks, first, middle and last', async () => {
  const dir = box.repo('hunks', { 'f': TWENTY });
  box.write(dir, 'f', three);
  const ws = box.workspace(dir);
  let list = await hunks(ws, 'f');
  assert.strictEqual(list.length, 3);

  await api.send('stage-hunk', { ws, path: 'f', hunk: list[2].header, id: list[2].id });
  assert.strictEqual(index(dir, 'f'), TWENTY.replace('line 20\n', 'last\n'));
  await api.send('stage-hunk', { ws, path: 'f', hunk: list[0].header });
  assert.strictEqual(index(dir, 'f'), TWENTY.replace('line 20\n', 'last\n').replace('line 1\n', 'first\n'));
  [list] = [await hunks(ws, 'f')];
  assert.strictEqual(list.length, 1);
  await api.send('stage-hunk', { ws, path: 'f', hunk: list[0].header });
  assert.strictEqual(index(dir, 'f'), three);

  const cached = await hunks(ws, 'f', { staged: 1 });
  await api.send('unstage-hunk', { ws, path: 'f', hunk: cached[1].header });
  assert.strictEqual(index(dir, 'f'), TWENTY.replace('line 1\n', 'first\n').replace('line 20\n', 'last\n'));
  assert.strictEqual(box.read(dir, 'f'), three, 'the worktree is never touched');
});

test('without context lines, later hunks still land in the right place', async () => {
  const dir = box.repo('zero', { 'f': TWENTY });
  const after = TWENTY.replace('line 3\n', 'line 3\nA\nB\nC\n').replace('line 15\n', 'line 15\nZ\n');
  box.write(dir, 'f', after);
  const ws = box.workspace(dir);
  let list = await hunks(ws, 'f', { context: 0 });
  await api.send('stage-hunk', { ws, path: 'f', hunk: list[1].header, context: 0 });
  assert.strictEqual(index(dir, 'f'), TWENTY.replace('line 15\n', 'line 15\nZ\n'));
  box.git(dir, 'add', 'f');
  list = await hunks(ws, 'f', { staged: 1, context: 0 });
  await api.send('unstage-hunk', { ws, path: 'f', hunk: list[1].header, context: 0 });
  assert.strictEqual(index(dir, 'f'), TWENTY.replace('line 3\n', 'line 3\nA\nB\nC\n'));
});

test('selected lines', async () => {
  const dir = box.repo('lines', { 'f': 'a\nb\nc\nd\n' });
  box.write(dir, 'f', 'a\nB1\nB2\nd\nE\n');
  const ws = box.workspace(dir);
  const [hunk] = await hunks(ws, 'f');
  const at = (t, text) => hunk.lines.findIndex((l) => l.t === t && l.text === text);
  await api.send('stage-hunk', { ws, path: 'f', hunk: hunk.header, lines: [at('del', 'b'), at('add', 'B2')] });
  assert.strictEqual(index(dir, 'f'), 'a\nc\nB2\nd\n');
  const [cached] = await hunks(ws, 'f', { staged: 1 });
  await api.send('unstage-hunk', { ws, path: 'f', hunk: cached.header, lines: [cached.lines.findIndex((l) => l.text === 'b')] });
  assert.strictEqual(index(dir, 'f'), 'a\nb\nc\nB2\nd\n');

  const [next] = await hunks(ws, 'f');
  for (const [body, status] of [[{ lines: [0] }, 400], [{ lines: [99] }, 400], [{ lines: [] }, 400], [{ lines: ['1'] }, 400], [{ lines: 1 }, 400]]) {
    assert.strictEqual((await api.post('stage-hunk', { ws, path: 'f', hunk: next.header, ...body })).status, status, JSON.stringify(body));
  }
});

test('missing newline at end of file, CRLF and non-UTF-8 bytes', async () => {
  const dir = box.repo('bytes', { 'noeol': 'a\nfoo', 'crlf': 'one\r\ntwo\r\n', 'latin1': Buffer.from('caf\xe9\nx\n', 'latin1') });
  box.write(dir, 'noeol', 'a\nfoo\nbar');
  box.write(dir, 'crlf', 'one\r\nTWO\r\nthree\r\n');
  box.write(dir, 'latin1', Buffer.from('caf\xe9\nni\xf1o\n', 'latin1'));
  const ws = box.workspace(dir);

  let [hunk] = await hunks(ws, 'noeol');
  const bar = hunk.lines.findIndex((l) => l.text === 'bar');
  await api.send('stage-hunk', { ws, path: 'noeol', hunk: hunk.header, lines: [bar] });
  assert.strictEqual(index(dir, 'noeol'), 'a\nfoo\nbar', 'the old last line gets its newline');
  [hunk] = await hunks(ws, 'noeol', { staged: 1 });
  await api.send('unstage-hunk', { ws, path: 'noeol', hunk: hunk.header });
  assert.strictEqual(index(dir, 'noeol'), 'a\nfoo');

  [hunk] = await hunks(ws, 'crlf');
  await api.send('stage-hunk', { ws, path: 'crlf', hunk: hunk.header });
  assert.strictEqual(index(dir, 'crlf'), 'one\r\nTWO\r\nthree\r\n');

  [hunk] = await hunks(ws, 'latin1');
  assert.strictEqual(hunk.lines[0].text, 'caf\ufffd', 'shown with a replacement character');
  await api.send('stage-hunk', { ws, path: 'latin1', hunk: hunk.header });
  assert.deepStrictEqual(box.staged(dir, 'latin1'), Buffer.from('caf\xe9\nni\xf1o\n', 'latin1'), 'but staged byte for byte');
});

test('with autocrlf, a hunk of a CRLF worktree file is staged normalised', async () => {
  const dir = box.repo('autocrlf', { 'f': 'a\nb\nc\n' });
  box.git(dir, 'config', 'core.autocrlf', 'true');
  box.write(dir, 'f', 'a\r\nB\r\nc\r\n');
  const ws = box.workspace(dir);
  const [hunk] = await hunks(ws, 'f');
  await api.send('stage-hunk', { ws, path: 'f', hunk: hunk.header });
  assert.strictEqual(index(dir, 'f'), 'a\nB\nc\n');
});

test('new, deleted and untracked files, whole and in part', async () => {
  const dir = box.repo('whole', { 'doomed': '1\n2\n3\n' });
  fs.rmSync(P.join(dir, 'doomed'));
  // A name git quotes. Windows allows no double quote in one.
  const fresh = WIN ? "fresh name ü 'q'.txt" : 'fresh name ü "q".txt';
  box.write(dir, fresh, 'x\ny\nz\n');
  box.write(dir, '-', 'p\nq\n');
  const ws = box.workspace(dir);

  let [hunk] = await hunks(ws, 'doomed');
  await api.send('stage-hunk', { ws, path: 'doomed', hunk: hunk.header, lines: [1] });
  assert.strictEqual(index(dir, 'doomed'), '1\n3\n', 'part of a deletion is an edit');
  [hunk] = await hunks(ws, 'doomed');
  await api.send('stage-hunk', { ws, path: 'doomed', hunk: hunk.header });
  assert.deepStrictEqual(porcelain(dir).filter((l) => l.includes('doomed')), ['D  doomed']);
  [hunk] = await hunks(ws, 'doomed', { staged: 1 });
  await api.send('unstage-hunk', { ws, path: 'doomed', hunk: hunk.header, lines: [0] });
  assert.strictEqual(index(dir, 'doomed'), '1\n', 'part of a staged deletion restores those lines');

  [hunk] = await hunks(ws, fresh);
  await api.send('stage-hunk', { ws, path: fresh, hunk: hunk.header, lines: [0, 2] });
  assert.strictEqual(index(dir, fresh), 'x\nz\n');
  [hunk] = await hunks(ws, fresh, { staged: 1 });
  await api.send('unstage-hunk', { ws, path: fresh, hunk: hunk.header, lines: [0] });
  assert.strictEqual(index(dir, fresh), 'z\n', 'part of a staged new file keeps the file');
  [hunk] = await hunks(ws, fresh, { staged: 1 });
  await api.send('unstage-hunk', { ws, path: fresh, hunk: hunk.header });
  assert.deepStrictEqual(porcelain(dir).filter((l) => l.includes('fresh')), [WIN ? '?? "fresh name \\303\\274 \'q\'.txt"' : '?? "fresh name \\303\\274 \\"q\\".txt"']);

  [hunk] = await hunks(ws, '-');
  await api.send('stage-hunk', { ws, path: '-', hunk: hunk.header, lines: [1] });
  assert.strictEqual(index(dir, '-'), 'q\n');
  await api.send('unstage', { ws, paths: ['-'] });
  [hunk] = await hunks(ws, '-');
  await api.send('stage-hunk', { ws, path: '-', hunk: hunk.header });
  assert.strictEqual(index(dir, '-'), 'p\nq\n');
});

test('hunks of renamed files and mode changes', async () => {
  const dir = box.repo('renamed', { 'old': 'a\nb\nc\nd\ne\nf\n', 'tool': 'x\n' });
  box.git(dir, 'mv', 'old', 'new');
  box.write(dir, 'new', 'a\nb\nc\nd\ne\nF\n');
  box.git(dir, 'add', 'new');
  box.write(dir, 'tool', 'y\n');
  fs.chmodSync(P.join(dir, 'tool'), 0o755);
  const ws = box.workspace(dir);

  const [cached] = await hunks(ws, 'new', { staged: 1 });
  await api.send('unstage-hunk', { ws, path: 'new', hunk: cached.header });
  assert.strictEqual(index(dir, 'new'), 'a\nb\nc\nd\ne\nf\n', 'the content is unstaged');
  assert.ok(porcelain(dir).includes('RM old -> new'), 'the rename stays staged');

  const [hunk] = await hunks(ws, 'tool');
  await api.send('stage-hunk', { ws, path: 'tool', hunk: hunk.header });
  assert.match(box.git(dir, 'ls-files', '-s', 'tool'), /^100644/, 'the mode change is staged with the file, not with a hunk');
  await api.send('stage', { ws, paths: ['tool'] });
  // A work tree on Windows has no executable bit (core.fileMode is false): nothing to stage there.
  assert.match(box.git(dir, 'ls-files', '-s', 'tool'), WIN ? /^100644/ : /^100755/);
});

test('stale hunks are refused', async () => {
  const dir = box.repo('stale', { 'f': 'a\nb\nc\n' });
  box.write(dir, 'f', 'a\nB\nc\n');
  const ws = box.workspace(dir);
  const [hunk] = await hunks(ws, 'f');
  box.write(dir, 'f', 'a\nZZZ\nc\n'); // same ranges, different content
  const byId = await api.post('stage-hunk', { ws, path: 'f', hunk: hunk.header, id: hunk.id });
  assert.deepStrictEqual([byId.status, byId.body.stale], [409, true]);
  box.write(dir, 'f', 'a\nB\nc\nd\n');
  const byHeader = await api.post('stage-hunk', { ws, path: 'f', hunk: hunk.header });
  assert.deepStrictEqual([byHeader.status, byHeader.body.stale], [409, true]);
  assert.strictEqual(index(dir, 'f'), 'a\nb\nc\n');
  assert.strictEqual((await api.post('stage-hunk', { ws, path: 'f', hunk: 'not a header' })).status, 400);
  assert.strictEqual((await api.post('unstage-hunk', { ws, path: 'f', hunk: hunk.header })).status, 409);
});

test('binary files and type changes are staged whole', async () => {
  const dir = box.repo('whole-only', { 'bin': Buffer.from([0, 1]), 't': 'text\n' });
  box.write(dir, 'bin', Buffer.from([0, 2]));
  fs.rmSync(P.join(dir, 't'));
  fs.symlinkSync('bin', P.join(dir, 't'));
  const ws = box.workspace(dir);
  for (const path of ['bin', 't']) {
    const r = await api.post('stage-hunk', { ws, path, hunk: '@@ -1 +1 @@' });
    assert.strictEqual(r.status, 400, path);
  }
  const d = await api.fetch('diff', { ws, path: 't' });
  assert.deepStrictEqual([d.oldMode, d.newMode, d.hunks.length], ['100644', '120000', 2]);
});

test('a changed symlink target is never staged by halves', async () => {
  const dir = box.repo('retarget', { 'f': 'x\n' });
  fs.symlinkSync('old-target', P.join(dir, 'link'));
  box.commitAll(dir, 'link');
  fs.rmSync(P.join(dir, 'link'));
  fs.symlinkSync('new-target', P.join(dir, 'link'));
  const ws = box.workspace(dir);
  const [hunk] = await hunks(ws, 'link');
  for (const lines of [[0], [1]]) {
    assert.strictEqual((await api.post('stage-hunk', { ws, path: 'link', hunk: hunk.header, lines })).status, 400);
  }
  assert.strictEqual(index(dir, 'link'), 'old-target');
  await api.send('stage-hunk', { ws, path: 'link', hunk: hunk.header, lines: [0, 1] });
  assert.strictEqual(index(dir, 'link'), 'new-target');
});

// Each round is some twenty git processes, and starting one takes ten times as long on Windows:
// 60 rounds were 75 seconds of the CI job.
const ROUNDS = WIN ? 20 : 60;
test('property: random line selections stage and unstage exactly', async () => {
  let seed = 11;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const words = ['a', 'b', 'c', 'd', '', '}', '-x', '+y', 'cr\r'];
  const line = () => words[random(words.length)];
  const content = (lines) => lines.join('\n') + (lines.length && random(2) ? '\n' : '');
  const edit = (lines) => {
    const out = [...lines];
    for (let i = 1 + random(5); i > 0; i--) {
      const at = random(out.length + 1);
      const kind = random(3);
      if (kind === 0) out.splice(at, 0, line(), line());
      else if (kind === 1) out.splice(at, 1 + random(2));
      else out.splice(at, 1, line(), ...(random(2) ? [line()] : []));
    }
    return out;
  };
  const subset = (hunk) => {
    const all = changed(hunk);
    const some = all.filter(() => random(2));
    return some.length ? some : [all[random(all.length)]];
  };

  const cases = Array.from({ length: ROUNDS }, (_, i) => {
    const before = Array.from({ length: 1 + random(12) }, line);
    return { path: `f${i}`, before: content(before), after: content(edit(before)) };
  });
  const dir = box.repo('selections', Object.fromEntries(cases.map((c) => [c.path, c.before])));
  for (const c of cases) box.write(dir, c.path, c.after);
  const ws = box.workspace(dir);
  let applied = 0;

  for (const c of cases) {
    const context = random(4);
    for (let round = 0; round < 3; round++) {
      const unstaging = round === 2;
      const list = await hunks(ws, c.path, { context, staged: unstaging ? 1 : 0 });
      if (!list.length) continue;
      const hunk = list[random(list.length)];
      const lines = subset(hunk);
      const want = expected(index(dir, c.path), hunk, lines, unstaging ? 'unstage' : 'stage');
      await api.send(unstaging ? 'unstage-hunk' : 'stage-hunk', { ws, path: c.path, hunk: hunk.header, id: hunk.id, lines, context });
      assert.strictEqual(index(dir, c.path), want, `${c.path} round ${round} context ${context} lines ${lines}`);
      applied++;
    }
    assert.strictEqual(box.read(dir, c.path), c.after);
  }
  assert.ok(applied > (WIN ? 30 : 100), `only ${applied} selections were exercised`);
});
