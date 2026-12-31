'use strict';
// POST /git/discard-hunk: one hunk, or some of its lines, leaves the work tree. Nothing else may
// change, byte for byte.
const test = require('node:test');
const assert = require('node:assert');
const { WIN, needsSymlinks } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createSandbox, expected } = require('./helpers/git-harness');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

const hunks = async (ws, path, extra = {}) => (await api.fetch('diff', { ws, path, ...extra })).hunks;
const changed = (hunk) => hunk.lines.map((l, i) => (l.t === 'ctx' ? -1 : i)).filter((i) => i >= 0);
const index = (dir, path) => String(box.staged(dir, path));
const bytes = (dir, path) => fs.readFileSync(P.join(dir, path), 'latin1');
const mode = (dir, path) => fs.statSync(P.join(dir, path)).mode & 0o777;
const porcelain = (dir) => box.porcelain(dir).split('\n').filter(Boolean).sort();
const at = (hunk, t, text) => hunk.lines.findIndex((l) => l.t === t && l.text === text);
const request = (ws, path, hunk, extra = {}) => api.post('discard-hunk', { ws, path, hunk: hunk.header, id: hunk.id, ...extra });
async function discard(ws, path, hunk, extra) {
  const r = await request(ws, path, hunk, extra);
  assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
}
async function refused(status, ws, path, hunk, extra) {
  const r = await request(ws, path, hunk, extra);
  assert.strictEqual(r.status, status, JSON.stringify(r.body));
  return r.body;
}

const TWENTY = `${Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
const three = TWENTY.replace('line 1\n', 'first\n').replace('line 10\n', 'middle\nextra\n').replace('line 20\n', 'last\n');

test('one hunk goes, the others and the index stay', async () => {
  const dir = box.repo('one', { 'f': TWENTY });
  box.write(dir, 'f', three);
  const ws = box.workspace(dir);
  const [first] = await hunks(ws, 'f');
  await api.send('stage-hunk', { ws, path: 'f', hunk: first.header });
  const staged = index(dir, 'f');

  let [middle, last] = await hunks(ws, 'f');
  await discard(ws, 'f', middle);
  assert.strictEqual(bytes(dir, 'f'), TWENTY.replace('line 1\n', 'first\n').replace('line 20\n', 'last\n'));
  [last] = await hunks(ws, 'f');
  await discard(ws, 'f', last);
  assert.strictEqual(bytes(dir, 'f'), staged, 'the worktree is back at the index, not at HEAD');
  assert.strictEqual(index(dir, 'f'), staged);
  assert.deepStrictEqual(porcelain(dir), ['M  f']);
  await refused(409, ws, 'f', last); // nothing unstaged is left
});

test('selected lines', async () => {
  const dir = box.repo('some', { 'f': 'a\nb\nc\nd\n' });
  box.write(dir, 'f', 'a\nB1\nB2\nd\nE\n');
  const ws = box.workspace(dir);
  let [hunk] = await hunks(ws, 'f');
  await discard(ws, 'f', hunk, { lines: [at(hunk, 'add', 'B1'), at(hunk, 'add', 'E')] });
  assert.strictEqual(bytes(dir, 'f'), 'a\nB2\nd\n');
  [hunk] = await hunks(ws, 'f');
  await discard(ws, 'f', hunk, { lines: [at(hunk, 'del', 'c')] });
  assert.strictEqual(bytes(dir, 'f'), 'a\nc\nB2\nd\n');
  [hunk] = await hunks(ws, 'f');
  for (const lines of [[0], [99], [], ['1'], 1]) await refused(400, ws, 'f', hunk, { lines });
  assert.strictEqual(bytes(dir, 'f'), 'a\nc\nB2\nd\n');
});

test('line endings outside the chosen lines are never rewritten', async () => {
  // `git apply` would turn every line of these files into CRLF.
  const dir = box.repo('endings', { 'lf': TWENTY, 'mixed': TWENTY, 'literal': 'a\r\nb\nc\r\nd\n' });
  box.git(dir, 'config', 'core.autocrlf', 'true');
  box.write(dir, 'lf', three);
  const mixed = three.replace(/line [2-5]\n/g, (l) => l.replace('\n', '\r\n')).replace('middle\n', 'middle\r\n');
  box.write(dir, 'mixed', mixed);
  const ws = box.workspace(dir);

  const [, , last] = await hunks(ws, 'lf');
  await discard(ws, 'lf', last);
  assert.strictEqual(bytes(dir, 'lf'), three.replace('last\n', 'line 20\n'));
  const [, middle] = await hunks(ws, 'mixed');
  await discard(ws, 'mixed', middle);
  assert.strictEqual(bytes(dir, 'mixed'), mixed.replace('middle\r\nextra\n', 'line 10\n'));

  box.git(dir, 'config', 'core.autocrlf', 'false');
  box.write(dir, 'literal', 'a\r\nc\r\nd\n'); // the CRLFs are content here: `b` had none
  for (const context of [3, 0]) {
    const [hunk] = await hunks(ws, 'literal', { context });
    await discard(ws, 'literal', hunk, { context });
    assert.strictEqual(bytes(dir, 'literal'), 'a\r\nb\nc\r\nd\n', `context ${context}`);
    box.write(dir, 'literal', 'a\r\nc\r\nd\n');
  }
});

test('restored lines get the line endings of a converted file', async () => {
  const dir = box.repo('windows', { '.gitattributes': '*.bat text eol=crlf\n', 'y.bat': 'p\nq\nq\n' });
  box.write(dir, 'x.bat', TWENTY.replace(/\n/g, '\r\n'));
  box.commitAll(dir, 'script');
  const edited = three.replace('line 5\n', '').replace(/\n/g, '\r\n');
  box.write(dir, 'x.bat', edited);
  const ws = box.workspace(dir);
  const [first] = await hunks(ws, 'x.bat', { context: 0 });
  await discard(ws, 'x.bat', first, { context: 0 });
  assert.strictEqual(bytes(dir, 'x.bat'), edited.replace('first', 'line 1'));
  const [removal] = await hunks(ws, 'x.bat', { context: 0 });
  assert.strictEqual(removal.newLines, 0, 'a pure removal: no line of the file to go by');
  await discard(ws, 'x.bat', removal, { context: 0 });
  assert.strictEqual(bytes(dir, 'x.bat'), edited.replace('first', 'line 1').replace('line 4\r\n', 'line 4\r\nline 5\r\n'));
  box.write(dir, 'y.bat', 'p\r\nq'); // the only line of the hunk left has no ending to copy
  const [tail] = await hunks(ws, 'y.bat', { context: 0 });
  await discard(ws, 'y.bat', tail, { context: 0, lines: [0] });
  assert.match(bytes(dir, 'y.bat'), /^p\r\n(q\r\n)+q$/);
});

test('missing final newlines, other encodings and permissions', async () => {
  const dir = box.repo('bytes', { 'noeol': 'a\nfoo', 'latin1': Buffer.from('caf\xe9\nx\n', 'latin1'), 'secret': 'k=1\n', 'run': 'x\n' });
  box.write(dir, 'noeol', 'a\nfoo\nbar');
  box.write(dir, 'latin1', Buffer.from('caf\xe9\nni\xf1o\n', 'latin1'));
  box.write(dir, 'secret', 'k=2\n');
  fs.chmodSync(P.join(dir, 'secret'), 0o600);
  box.write(dir, 'run', 'y\n');
  fs.chmodSync(P.join(dir, 'run'), 0o755);
  const ws = box.workspace(dir);
  for (const path of ['noeol', 'latin1', 'secret', 'run']) await discard(ws, path, (await hunks(ws, path))[0]);
  assert.strictEqual(bytes(dir, 'noeol'), 'a\nfoo');
  assert.strictEqual(bytes(dir, 'latin1'), 'caf\xe9\nx\n');
  // The permission bits are kept where there are any: NTFS has none.
  assert.deepStrictEqual([bytes(dir, 'secret'), WIN ? 0o600 : mode(dir, 'secret')], ['k=1\n', 0o600]);
  assert.deepStrictEqual([bytes(dir, 'run'), WIN ? 0o755 : mode(dir, 'run')], ['x\n', 0o755], 'the mode change is not part of a hunk');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.ghostdev')), []);
});

test('new and untracked files lose lines, or go away', async () => {
  const dir = box.repo('new-files');
  box.write(dir, 'deep/er/loose', 'x\ny\nz\n');
  box.write(dir, 'intent', 'p\nq\n');
  box.git(dir, 'add', '-N', 'intent');
  const ws = box.workspace(dir);

  let [hunk] = await hunks(ws, 'deep/er/loose');
  await discard(ws, 'deep/er/loose', hunk, { lines: [1] });
  assert.strictEqual(bytes(dir, 'deep/er/loose'), 'x\nz\n');
  [hunk] = await hunks(ws, 'deep/er/loose');
  await discard(ws, 'deep/er/loose', hunk);
  assert.ok(!fs.existsSync(P.join(dir, 'deep')), 'the emptied folders go too');

  [hunk] = await hunks(ws, 'intent');
  await discard(ws, 'intent', hunk, { lines: [0] });
  assert.strictEqual(bytes(dir, 'intent'), 'q\n');
  assert.deepStrictEqual(porcelain(dir), [' A intent']);
  [hunk] = await hunks(ws, 'intent');
  await discard(ws, 'intent', hunk);
  assert.deepStrictEqual(porcelain(dir), []);
});

test('a deleted file comes back, whole or in part', async () => {
  const dir = box.repo('deleted', { 'bin/tool': '1\n2\n3\n' });
  box.commitExecutable(dir, 'bin/tool', 'executable');
  fs.rmSync(P.join(dir, 'bin'), { recursive: true });
  const ws = box.workspace(dir);
  let [hunk] = await hunks(ws, 'bin/tool');
  await discard(ws, 'bin/tool', hunk, { lines: [0, 2] });
  assert.deepStrictEqual([bytes(dir, 'bin/tool'), WIN ? 0o100 : mode(dir, 'bin/tool') & 0o100], ['1\n3\n', 0o100]);
  fs.rmSync(P.join(dir, 'bin'), { recursive: true });
  [hunk] = await hunks(ws, 'bin/tool');
  await discard(ws, 'bin/tool', hunk);
  assert.deepStrictEqual(porcelain(dir), []);
});

test('a symlink is restored or deleted as a whole', { skip: needsSymlinks() }, async () => {
  const outside = box.path('link-target');
  box.write(box.tmp, 'link-target', 'untouched\n');
  const dir = box.repo('links', { 'f': 'x\n' });
  fs.symlinkSync('f', P.join(dir, 'link'));
  box.commitAll(dir, 'link');
  fs.rmSync(P.join(dir, 'link'));
  fs.symlinkSync(outside, P.join(dir, 'link'));
  fs.symlinkSync(outside, P.join(dir, 'stray'));
  const ws = box.workspace(dir);
  const [hunk] = await hunks(ws, 'link');
  await refused(400, ws, 'link', hunk, { lines: [0] });
  await discard(ws, 'link', hunk);
  assert.strictEqual(fs.readlinkSync(P.join(dir, 'link')), 'f');
  await discard(ws, 'stray', (await hunks(ws, 'stray'))[0]);
  assert.deepStrictEqual(porcelain(dir), []);
  assert.strictEqual(box.read(box.tmp, 'link-target'), 'untouched\n');
});

test('a view that no longer matches the file changes nothing', async () => {
  const dir = box.repo('moved-on', { 'f': 'a\nb\nc\n' });
  box.write(dir, 'f', 'a\nB\nc\n');
  const ws = box.workspace(dir);
  const [hunk] = await hunks(ws, 'f');

  box.write(dir, 'f', 'a\nan agent wrote this\nc\n'); // same ranges, different content
  assert.strictEqual((await refused(409, ws, 'f', hunk)).stale, true);
  const unidentified = await api.post('discard-hunk', { ws, path: 'f', hunk: hunk.header });
  assert.strictEqual(unidentified.status, 400, 'a header alone cannot tell the two apart');
  assert.strictEqual(bytes(dir, 'f'), 'a\nan agent wrote this\nc\n');

  // The whitespace insensitive view hides a change the hunk would also undo.
  box.write(dir, 'f', 'a  \nB\nc\n');
  const [loose] = await hunks(ws, 'f', { w: 1 });
  const [exact] = await hunks(ws, 'f');
  assert.strictEqual(loose.header, exact.header);
  assert.strictEqual((await refused(409, ws, 'f', loose)).stale, true);
  assert.strictEqual(bytes(dir, 'f'), 'a  \nB\nc\n');
  assert.strictEqual((await api.post('discard-hunk', { ws, path: 'f', hunk: 'junk', id: exact.id })).status, 400);
});

test('what cannot be discarded in parts', async () => {
  const dir = box.repo('refusals', {
    'bin': Buffer.from([0, 1]), 'type': 'text\n', 'big': 'x\n', 'shout.up': 'quiet\n', 'clash': 'base\n',
    '.gitattributes': '*.up filter=upper\n*.l1 working-tree-encoding=ISO-8859-1\n',
    'menu.l1': Buffer.from('caf\xe9\nx\n', 'latin1')
  });
  box.git(dir, 'config', 'filter.upper.clean', 'tr a-z A-Z');
  box.git(dir, 'config', 'filter.upper.smudge', 'tr A-Z a-z');
  box.git(dir, 'add', '--renormalize', 'shout.up');
  box.git(dir, 'commit', '-q', '-m', 'filtered');
  box.git(dir, 'checkout', '-q', '-b', 'side');
  box.write(dir, 'clash', 'side\n');
  box.commitAll(dir, 'side');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'clash', 'main\n');
  box.commitAll(dir, 'main');
  assert.throws(() => box.git(dir, 'merge', '-q', 'side'));
  box.write(dir, 'bin', Buffer.from([0, 2]));
  fs.rmSync(P.join(dir, 'type'));
  fs.symlinkSync('bin', P.join(dir, 'type'));
  box.write(dir, 'big', 'y\n'.repeat(30000));
  box.write(dir, 'shout.up', 'loud\n');
  box.write(dir, 'menu.l1', 'cafe\nx\n');
  const ws = box.workspace(dir);

  const any = { header: '@@ -1 +1 @@', id: '000000000000' };
  for (const path of ['bin', 'type', 'big']) await refused(400, ws, path, any);
  assert.strictEqual((await refused(409, ws, 'clash', any)).conflicts, true);
  const [hunk] = await hunks(ws, 'shout.up');
  assert.deepStrictEqual(hunk.lines.map((l) => l.text), ['QUIET', 'LOUD'], 'the diff is of what git stores');
  const filtered = await refused(400, ws, 'shout.up', hunk);
  assert.match(filtered.error, /discard the whole file/);
  assert.strictEqual(bytes(dir, 'shout.up'), 'loud\n');
  // The lines on screen are UTF-8, the file is not: restoring `café` here would corrupt it.
  await refused(400, ws, 'menu.l1', (await hunks(ws, 'menu.l1'))[0]);
  assert.strictEqual(bytes(dir, 'menu.l1'), 'cafe\nx\n');
});

// Each round is some twenty git processes, and starting one takes ten times as long on Windows:
// 60 rounds were 75 seconds of the CI job.
const ROUNDS = WIN ? 20 : 60;
test('property: random selections are discarded exactly, with the index untouched', async () => {
  let seed = 23;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const words = ['a', 'b', 'c', 'd', '', '}', '-x', '+y', 'cr\r'];
  const line = () => words[random(words.length)];
  const content = (lines) => lines.join('\n') + (lines.length && random(2) ? '\n' : '');
  const edit = (lines) => {
    const out = [...lines];
    for (let i = 1 + random(5); i > 0; i--) {
      const where = random(out.length + 1);
      const kind = random(3);
      if (kind === 0) out.splice(where, 0, line(), line());
      else if (kind === 1) out.splice(where, 1 + random(2));
      else out.splice(where, 1, line(), ...(random(2) ? [line()] : []));
    }
    return out;
  };

  const cases = Array.from({ length: ROUNDS }, (_, i) => {
    const committed = Array.from({ length: 1 + random(12) }, line);
    const staged = edit(committed);
    return { path: `f${i}`, committed: content(committed), staged: content(staged), worktree: content(edit(staged)) };
  });
  const dir = box.repo('random', Object.fromEntries(cases.map((c) => [c.path, c.committed])));
  for (const c of cases) box.write(dir, c.path, c.staged);
  box.git(dir, 'add', '-A');
  for (const c of cases) box.write(dir, c.path, c.worktree);
  const ws = box.workspace(dir);
  let applied = 0;

  for (const c of cases) {
    const context = random(4);
    for (let round = 0; round < 3; round++) {
      const list = await hunks(ws, c.path, { context });
      if (!list.length) break;
      const hunk = list[random(list.length)];
      const all = changed(hunk);
      const some = all.filter(() => random(2));
      const lines = round === 2 ? undefined : some.length ? some : [all[random(all.length)]];
      const want = expected(bytes(dir, c.path), hunk, lines || all, 'unstage');
      await discard(ws, c.path, hunk, { context, ...(lines && { lines }) });
      assert.strictEqual(bytes(dir, c.path), want, `${c.path} round ${round} context ${context} lines ${lines}`);
      applied++;
    }
    assert.strictEqual(index(dir, c.path), c.staged);
  }
  assert.ok(applied > (WIN ? 30 : 100), `only ${applied} selections were exercised`);
});
