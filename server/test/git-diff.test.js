'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { WIN, canSymlink, gitPath } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

const diff = (ws, path, extra = {}) => api.fetch('diff', { ws, path, ...extra });
const rows = (d) => d.hunks.flatMap((h) => h.lines.map((l) => [l.t, l.old, l.new, l.text]));

test('line model: numbers, headers and missing final newlines', async () => {
  const dir = box.repo('model', { 'f.txt': 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\nlast' });
  box.write(dir, 'f.txt', 'a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\nlast\nmore\n');
  const d = await diff(box.workspace(dir), 'f.txt');
  assert.deepStrictEqual([d.path, d.oldPath, d.status, d.binary, d.tooLarge], ['f.txt', null, 'modified', false, false]);
  assert.strictEqual(d.hunks.length, 2);
  const [first, second] = d.hunks;
  assert.deepStrictEqual([first.oldStart, first.oldLines, first.newStart, first.newLines], [1, 5, 1, 5]);
  assert.match(first.header, /^@@ -1,5 \+1,5 @@/);
  assert.match(first.id, /^[0-9a-f]{12}$/);
  assert.deepStrictEqual(first.lines.slice(0, 3), [
    { t: 'ctx', old: 1, new: 1, text: 'a' }, { t: 'del', old: 2, new: null, text: 'b' }, { t: 'add', old: null, new: 2, text: 'B' }
  ]);
  assert.deepStrictEqual(second.lines.slice(-3), [
    { t: 'del', old: 15, new: null, text: 'last', noEol: true },
    { t: 'add', old: null, new: 15, text: 'last' },
    { t: 'add', old: null, new: 16, text: 'more' }
  ]);
});

test('content that looks like diff syntax', async () => {
  const before = ['-- a/x', '++ b/x', '@@ -1 +1 @@', 'diff --git a/x b/x', '\\ No newline at end of file', 'Binary files differ', ''].join('\n');
  const dir = box.repo('syntax', { 'f.diff': before });
  box.write(dir, 'f.diff', before.replace('-- a/x', '-- a/y').replace('Binary files differ', 'rename from a'));
  const d = await diff(box.workspace(dir), 'f.diff');
  assert.deepStrictEqual(rows(d).filter((r) => r[0] !== 'ctx').map((r) => [r[0], r[3]]),
    [['del', '-- a/x'], ['add', '-- a/y'], ['del', 'Binary files differ'], ['add', 'rename from a']]);
  assert.strictEqual(d.binary, false);
});

test('CRLF stays in the line text', async () => {
  const dir = box.repo('crlf', { 'f.txt': 'a\r\nb\r\n' });
  box.write(dir, 'f.txt', 'a\r\nB\r\n');
  assert.deepStrictEqual(rows(await diff(box.workspace(dir), 'f.txt')).map((r) => r[3]), ['a\r', 'b\r', 'B\r']);
});

test('staged, unstaged and whitespace-insensitive views', async () => {
  const dir = box.repo('views', { 'f.txt': 'x\ny\n' });
  box.write(dir, 'f.txt', 'x\nstaged\n');
  box.git(dir, 'add', 'f.txt');
  box.write(dir, 'f.txt', 'x  \nstaged\nworktree\n');
  const ws = box.workspace(dir);
  assert.deepStrictEqual(rows(await diff(ws, 'f.txt', { staged: 1 })).filter((r) => r[0] !== 'ctx').map((r) => r[3]), ['y', 'staged']);
  assert.deepStrictEqual(rows(await diff(ws, 'f.txt')).filter((r) => r[0] === 'add').map((r) => r[3]), ['x  ', 'worktree']);
  assert.deepStrictEqual(rows(await diff(ws, 'f.txt', { w: 1 })).filter((r) => r[0] === 'add').map((r) => r[3]), ['worktree']);
  assert.strictEqual((await diff(ws, 'f.txt', { context: 0 })).hunks.length, 2);
  const none = await diff(ws, 'nothing-here');
  assert.deepStrictEqual([none.status, none.hunks], ['unchanged', []]);
});

test('renames, deletions, new files and mode changes', async () => {
  const dir = box.repo('kinds', { 'r.txt': 'a\nb\nc\nd\ne\n', 'del.txt': 'bye\n', 'run.sh': '#!/bin/sh\n' });
  box.git(dir, 'mv', 'r.txt', 'renamed ü.txt');
  box.write(dir, 'renamed ü.txt', 'a\nb\nc\nd\nE\n');
  box.git(dir, 'add', '-A');
  box.git(dir, 'rm', '-q', 'del.txt');
  box.write(dir, 'new.txt', 'n\n');
  box.git(dir, 'add', 'new.txt');
  fs.chmodSync(P.join(dir, 'run.sh'), 0o755);
  const ws = box.workspace(dir);

  const renamed = await diff(ws, 'renamed ü.txt', { staged: 1 });
  assert.deepStrictEqual([renamed.status, renamed.oldPath], ['renamed', 'r.txt']);
  assert.deepStrictEqual(rows(renamed).filter((r) => r[0] !== 'ctx').map((r) => r[3]), ['e', 'E']);
  const removed = await diff(ws, 'del.txt', { staged: 1 });
  assert.deepStrictEqual([removed.status, removed.oldMode, removed.newMode], ['deleted', '100644', null]);
  const added = await diff(ws, 'new.txt', { staged: 1 });
  assert.deepStrictEqual([added.status, added.newMode, rows(added).length], ['added', '100644', 1]);
  // A work tree on Windows has no executable bit (git keeps core.fileMode false): no change to show.
  const mode = await diff(ws, 'run.sh');
  if (!WIN) assert.deepStrictEqual([mode.status, mode.oldMode, mode.newMode, mode.hunks], ['modified', '100644', '100755', []]);
});

test('untracked files show as added', async () => {
  const dir = box.repo('untracked');
  box.write(dir, 'sub dir/new.txt', 'a\nb');
  box.write(dir, 'bin.dat', Buffer.from([0, 1, 2]));
  box.write(dir, 'empty', '');
  box.write(dir, '-', 'dash\n');
  box.write(dir, 'big.txt', 'x'.repeat(3 << 20));
  box.write(dir, 'long.txt', 'x\n'.repeat(20001));
  const links = canSymlink();
  if (links) fs.symlinkSync('/etc/hostname', P.join(dir, 'link'));
  const ws = box.workspace(dir);

  const d = await diff(ws, 'sub dir/new.txt');
  assert.deepStrictEqual([d.status, d.newMode], ['untracked', '100644']);
  assert.deepStrictEqual(d.hunks[0].lines, [{ t: 'add', old: null, new: 1, text: 'a' }, { t: 'add', old: null, new: 2, text: 'b', noEol: true }]);
  assert.strictEqual((await diff(ws, 'bin.dat')).binary, true);
  assert.deepStrictEqual((await diff(ws, 'empty')).hunks, []);
  assert.deepStrictEqual(rows(await diff(ws, '-')), [['add', null, 1, 'dash']]);
  assert.strictEqual((await diff(ws, 'big.txt')).tooLarge, true);
  assert.strictEqual((await diff(ws, 'long.txt')).tooLarge, true);
  box.write(dir, 'photo.png', Buffer.alloc(3 << 20));
  const photo = await diff(ws, 'photo.png');
  assert.deepStrictEqual([photo.binary, photo.tooLarge], [true, false], 'a big image is binary, not too large');
  if (links) {
    // Windows stores the target as a path of its own (a drive, "\\"); git prints that with "/".
    const target = WIN ? gitPath(fs.readlinkSync(P.join(dir, 'link'))) : '/etc/hostname';
    const link = await diff(ws, 'link');
    assert.deepStrictEqual([link.newMode, link.hunks[0].lines[0].text], ['120000', target], 'the link is not followed');
  }
});

test('a directory path does not merge the diffs of the files below it', async () => {
  const dir = box.repo('directory', { 'd/a': '1\n', 'd/b': '2\n' });
  box.write(dir, 'd/a', 'one\n');
  box.write(dir, 'd/b', 'two\n');
  const d = await diff(box.workspace(dir), 'd');
  assert.deepStrictEqual([d.status, d.hunks], ['unchanged', []]);
});

test('a tracked file too large to diff', async () => {
  const dir = box.repo('huge', { 'f.txt': 'x\n' });
  box.write(dir, 'f.txt', `${'y'.repeat(100)}\n`.repeat(30000));
  const d = await diff(box.workspace(dir), 'f.txt');
  assert.deepStrictEqual([d.tooLarge, d.hunks, d.status], [true, [], 'modified']);
});

test('binary diffs carry the size of each side', async () => {
  const blob = (size) => Buffer.alloc(size);
  const dir = box.repo('sizes', { 'img': blob(10), 'gone': blob(11), 'old-name': blob(500) });
  box.git(dir, 'checkout', '-q', '-b', 'feature');
  box.write(dir, 'img', blob(20));
  box.commitAll(dir, 'bigger');
  box.write(dir, 'img', blob(30));
  box.git(dir, 'add', 'img');
  box.write(dir, 'img', blob(40));
  box.git(dir, 'mv', 'old-name', 'new-name');
  fs.rmSync(P.join(dir, 'gone'));
  box.write(dir, 'loose', blob(50));
  box.write(dir, 'huge', blob(3 << 20));
  box.write(dir, 'added', blob(60));
  box.git(dir, 'add', 'added');
  const ws = box.workspace(dir, { base: 'main' });
  const sizes = async (path, extra) => {
    const d = await diff(ws, path, extra);
    assert.strictEqual(d.binary, true, path);
    return [d.oldSize, d.newSize];
  };

  assert.deepStrictEqual(await sizes('img'), [30, 40], 'index to worktree');
  assert.deepStrictEqual(await sizes('img', { staged: 1 }), [20, 30], 'HEAD to index');
  assert.deepStrictEqual(await sizes('img', { base: 'main' }), [10, 40], 'merge base to worktree');
  const [head] = await api.fetch('log', { ws, limit: 1 });
  assert.deepStrictEqual(await sizes('img', { commit: head.sha }), [10, 20]);
  const [, first] = await api.fetch('log', { ws });
  assert.deepStrictEqual(await sizes('img', { commit: first.sha }), [null, 10], 'nothing before the first commit');
  assert.deepStrictEqual(await sizes('added', { staged: 1 }), [null, 60]);
  assert.deepStrictEqual(await sizes('gone'), [11, null]);
  assert.deepStrictEqual(await sizes('loose'), [null, 50]);
  assert.deepStrictEqual(await sizes('huge'), [null, 3 << 20]);
  box.write(dir, 'new-name', blob(570));
  box.git(dir, 'add', 'new-name');
  assert.strictEqual((await diff(ws, 'new-name', { staged: 1 })).status, 'renamed');
  assert.deepStrictEqual(await sizes('new-name', { staged: 1 }), [500, 570], 'the old size comes from the old name');
  assert.strictEqual('oldSize' in await diff(box.workspace(box.repo('textual')), 'a.txt'), false, 'only binary diffs');
});

test('force loads a large diff, up to a ceiling', async () => {
  const lines = (n, text = 'y') => `${text}\n`.repeat(n);
  const dir = box.repo('forced', { 'long': 'x\n', 'longer': 'x\n' });
  box.write(dir, 'long', lines(30000));
  box.write(dir, 'longer', lines(100001));
  box.write(dir, 'loose', lines(30000, 'z'.repeat(100))); // 3 MB, over the normal size limit
  box.write(dir, 'vast', lines(170000, 'z'.repeat(100))); // 17 MB, over the ceiling
  const ws = box.workspace(dir);
  const ceiling = { bytes: 16 << 20, lines: 100000 };

  for (const path of ['long', 'loose']) {
    const plain = await diff(ws, path);
    assert.deepStrictEqual([plain.tooLarge, plain.hunks.length, 'limit' in plain], [true, 0, false], path);
    const forced = await diff(ws, path, { force: 1 });
    assert.deepStrictEqual([forced.tooLarge, forced.hunks[0].newLines, 'limit' in forced], [false, 30000, false], path);
  }
  for (const path of ['longer', 'vast']) {
    const forced = await diff(ws, path, { force: 1 });
    assert.deepStrictEqual([forced.tooLarge, forced.hunks, forced.limit], [true, [], ceiling], path);
  }
  box.git(dir, 'add', 'long');
  assert.strictEqual((await diff(ws, 'long', { staged: 1, force: 1 })).hunks[0].newLines, 30000);
  // Acting on hunks keeps the normal limits.
  const [hunk] = (await diff(ws, 'long', { staged: 1, force: 1 })).hunks;
  assert.strictEqual((await api.post('unstage-hunk', { ws, path: 'long', hunk: hunk.header })).status, 400);
});

test('whole branch against the base, and single commits', async () => {
  const dir = box.repo('base', { 'keep.txt': '1\n2\n3\n', 'moved.txt': 'm\nm2\nm3\n' });
  box.git(dir, 'checkout', '-q', '-b', 'feature');
  box.write(dir, 'keep.txt', '1\ncommitted\n3\n');
  box.git(dir, 'mv', 'moved.txt', 'there.txt');
  box.commitAll(dir, 'feature work\n\nwith a body\nof two lines');
  box.write(dir, 'keep.txt', '1\ncommitted\nuncommitted\n');
  box.write(dir, 'loose.txt', 'u\n');
  const ws = box.workspace(dir, { base: 'main' });

  const summary = await api.fetch('diff', { ws, base: 'main' });
  assert.deepStrictEqual([summary.ahead, summary.behind, summary.base], [1, 0, 'main']);
  assert.deepStrictEqual(summary.files.map((f) => [f.path, f.status, f.insertions, f.deletions, f.origPath]), [
    ['keep.txt', 'M', 2, 2, undefined], ['loose.txt', '?', 1, 0, undefined], ['there.txt', 'R', 0, 0, 'moved.txt']]);
  assert.deepStrictEqual(summary.totals, { insertions: 3, deletions: 2, files: 3 });

  const whole = await diff(ws, 'keep.txt', { base: 'main' });
  assert.deepStrictEqual(rows(whole).filter((r) => r[0] === 'add').map((r) => r[3]), ['committed', 'uncommitted']);
  assert.strictEqual((await diff(ws, 'there.txt', { base: 'main' })).oldPath, 'moved.txt');
  assert.strictEqual((await diff(ws, 'loose.txt', { base: 'main' })).status, 'untracked');

  const [head] = await api.fetch('log', { ws, limit: 1 });
  const detail = await api.fetch('commit', { ws, sha: head.sha });
  assert.deepStrictEqual([detail.subject, detail.body, detail.parents.length], ['feature work', 'with a body\nof two lines', 1]);
  assert.deepStrictEqual(detail.files.map((f) => [f.path, f.status, f.origPath]), [['keep.txt', 'M', undefined], ['there.txt', 'R', 'moved.txt']]);
  const inCommit = await diff(ws, 'keep.txt', { commit: head.sha });
  assert.deepStrictEqual(rows(inCommit).filter((r) => r[0] === 'add').map((r) => r[3]), ['committed']);
  const rootSha = (await api.fetch('log', { ws }))[1].sha;
  const root = await api.fetch('commit', { ws, sha: rootSha.slice(0, 10) });
  assert.deepStrictEqual([root.parents, root.files.map((f) => f.status)], [[], ['A', 'A']]);
  assert.strictEqual((await diff(ws, 'keep.txt', { commit: rootSha })).status, 'added');

  assert.deepStrictEqual(await api.fetch('diff', { ws }), summary, 'the workspace base is the default');
  const baseless = await api.get('diff', { ws: box.workspace(dir) });
  assert.deepStrictEqual([baseless.status, baseless.body.noBase], [400, true]);
  assert.strictEqual((await api.get('diff', { ws, base: 'no-such-ref' })).status, 404);
  assert.strictEqual((await api.get('commit', { ws, sha: 'deadbeef' })).status, 404);
});

test('log: graph data, refs and pagination', async () => {
  const dir = box.repo('log');
  box.git(dir, 'checkout', '-q', '-b', 'side');
  box.write(dir, 's', 's');
  box.commitAll(dir, 'on side');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'm', 'm');
  box.commitAll(dir, 'on main');
  box.git(dir, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  box.git(dir, 'tag', 'v1');
  box.write(dir, 's', 'stash me');
  box.git(dir, 'stash');
  const ws = box.workspace(dir);
  const all = await api.fetch('log', { ws, all: 1 });
  assert.deepStrictEqual(all.map((c) => c.subject).sort(), ['initial', 'merge side', 'on main', 'on side'], 'stashes are left out');
  assert.strictEqual(all[0].parents.length, 2);
  assert.deepStrictEqual(all[0].refs, ['HEAD -> main', 'tag: v1']);
  assert.deepStrictEqual([all[0].author, all[0].email], ['Test User', 'test@example.com']);
  assert.ok(all[0].ts > 1600000000);
  const page = await api.fetch('log', { ws, limit: 2, skip: 1 });
  assert.deepStrictEqual(page.map((c) => c.sha), (await api.fetch('log', { ws })).slice(1, 3).map((c) => c.sha));
  assert.strictEqual((await api.fetch('log', { ws, limit: -5 })).length, 1);
  const detail = await api.fetch('commit', { ws, sha: all[0].sha });
  assert.deepStrictEqual(detail.files.map((f) => f.path), ['s'], 'a merge is shown against its first parent');
});

test('file contents at a ref', async () => {
  const dir = box.repo('files', { 'f.txt': 'committed\n', 'bin': Buffer.from([1, 0, 1]), 'page.html': '<script>x</script>' });
  box.write(dir, 'f.txt', 'staged\n');
  box.git(dir, 'add', 'f.txt');
  box.write(dir, 'f.txt', 'worktree\n');
  if (canSymlink()) fs.symlinkSync('../../etc/passwd', P.join(dir, 'link'));
  const ws = box.workspace(dir);
  const content = async (path, ref) => String(await api.fetch('file', ref ? { ws, path, ref } : { ws, path }));
  assert.strictEqual(await content('f.txt'), 'worktree\n');
  assert.strictEqual(await content('f.txt', 'worktree'), 'worktree\n');
  assert.strictEqual(await content('f.txt', 'index'), 'staged\n');
  assert.strictEqual(await content('f.txt', 'HEAD'), 'committed\n');
  assert.strictEqual(await content('f.txt', 'main'), 'committed\n');
  if (canSymlink()) assert.strictEqual(await content('link'), '../../etc/passwd', 'a symlink reads as its target path');

  const html = await api.get('file', { ws, path: 'page.html', ref: 'HEAD' });
  assert.deepStrictEqual([html.headers['content-type'], html.headers['x-content-type-options']], ['text/plain; charset=utf-8', 'nosniff']);
  assert.strictEqual((await api.get('file', { ws, path: 'bin' })).headers['content-type'], 'application/octet-stream');
  assert.strictEqual((await api.get('file', { ws, path: 'missing' })).status, 404);
  assert.strictEqual((await api.get('file', { ws, path: 'f.txt', ref: 'nope' })).status, 404);
  assert.strictEqual((await api.get('file', { ws, path: 'f.txt', ref: 'ours' })).status, 404);
  fs.writeFileSync(P.join(dir, 'huge'), Buffer.alloc((5 << 20) + 1));
  assert.strictEqual((await api.get('file', { ws, path: 'huge' })).status, 413);
});

// Applying the parsed hunks to the old content has to give the new content, byte for byte.
function applyModel(before, hunks) {
  const split = (text) => {
    const parts = text.split('\n');
    const complete = parts[parts.length - 1] === '';
    if (complete) parts.pop();
    return parts.map((t, i) => ({ text: t, eol: complete || i < parts.length - 1 }));
  };
  const old = split(before), out = [];
  let at = 0;
  for (const hunk of hunks) {
    const start = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    while (at < start) out.push(old[at++]);
    for (const line of hunk.lines) {
      if (line.t !== 'add') {
        assert.strictEqual(old[at].text, line.text);
        assert.strictEqual(line.old, at + 1);
      }
      if (line.t !== 'del') {
        assert.strictEqual(line.new, out.length + 1);
        out.push({ text: line.text, eol: !line.noEol });
      }
      if (line.t !== 'add') at++;
    }
  }
  out.push(...old.slice(at));
  return out.map((l) => l.text + (l.eol ? '\n' : '')).join('');
}

test('property: parsed hunks reproduce random edits', async () => {
  let seed = 7;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const pick = (list) => list[random(list.length)];
  const words = ['', ' ', '-', '+', '@@', '-- x', '++ y', '\\ No newline', 'a', 'b', 'c', 'tab\tbed', 'ñandú', 'cr\r', '}', '{'];
  const line = () => Array.from({ length: 1 + random(3) }, () => pick(words)).join(random(2) ? ' ' : '');
  const content = (lines) => lines.join('\n') + (lines.length && random(3) ? '\n' : '');
  const edit = (lines) => {
    const out = [...lines];
    for (let i = 1 + random(6); i > 0; i--) {
      const at = random(out.length + 1);
      const kind = random(3);
      if (kind === 0) out.splice(at, 0, line(), ...(random(2) ? [line()] : []));
      else if (kind === 1) out.splice(at, 1 + random(3));
      else out.splice(at, 1, line());
    }
    return out;
  };

  const cases = Array.from({ length: 80 }, (_, i) => {
    const lines = Array.from({ length: random(30) }, line);
    return { path: `f${i}`, before: content(lines), after: content(edit(lines)) };
  });
  const dir = box.repo('property', Object.fromEntries(cases.map((c) => [c.path, c.before])));
  for (const c of cases) box.write(dir, c.path, c.after);
  const ws = box.workspace(dir);
  for (const c of cases) {
    const d = await diff(ws, c.path, { context: random(5) });
    assert.strictEqual(applyModel(c.before, d.hunks), c.after, c.path);
  }
});
