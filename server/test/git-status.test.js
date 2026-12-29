'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { legalName, gitPath } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');

const box = createSandbox();
let api;
test.before(async () => { api = await box.boot(); });
test.after(() => box.cleanup());

const status = (ws) => api.fetch('status', { ws });
// A change made behind the module's back shows once the last result is too old to be reused.
const later = () => new Promise((resolve) => setTimeout(resolve, 300));
const byPath = (result) => Object.fromEntries(result.files.map((f) => [f.path, f]));

test('clean repository', async () => {
  const dir = box.repo('clean');
  const s = await status(box.workspace(dir));
  assert.strictEqual(s.branch, 'main');
  assert.strictEqual(s.upstream, null);
  assert.strictEqual(s.operation, null);
  assert.strictEqual(s.detached, false);
  assert.match(s.head, /^[0-9a-f]{40}$/);
  assert.deepStrictEqual(s.files, []);
  assert.deepStrictEqual(s.totals, { insertions: 0, deletions: 0, files: 0 });
  assert.deepStrictEqual(s.remotes, []);
  assert.strictEqual(s.github, false);
});

test('staged, unstaged, both, renamed, deleted and untracked files with counts', async () => {
  const dir = box.repo('mixed', { 'mod.txt': 'a\nb\n', 'both.txt': '1\n2\n3\n', 'old name.txt': 'x\ny\nz\nw\n', 'gone.txt': 'g\n', 'staged-gone.txt': 'h\n' });
  box.write(dir, 'mod.txt', 'a\nB\nc\n');
  box.write(dir, 'both.txt', '1\nTWO\n3\n');
  box.git(dir, 'add', 'both.txt');
  box.write(dir, 'both.txt', '1\nTWO\n3\nfour\n');
  box.git(dir, 'mv', 'old name.txt', 'new name.txt');
  fs.rmSync(P.join(dir, 'gone.txt'));
  box.git(dir, 'rm', '-q', 'staged-gone.txt');
  box.write(dir, 'dir/nested/fresh.txt', 'n1\nn2\nno newline');
  box.write(dir, 'blob.bin', Buffer.from([1, 0, 2, 10]));
  box.write(dir, 'empty', '');

  const s = await status(box.workspace(dir));
  const files = byPath(s);
  const flags = (f) => [f.index, f.worktree, f.staged, f.unstaged, f.insertions, f.deletions];
  assert.deepStrictEqual(flags(files['mod.txt']), [' ', 'M', false, true, 2, 1]);
  assert.deepStrictEqual(flags(files['both.txt']), ['M', 'M', true, true, 2, 1]);
  assert.deepStrictEqual(files['both.txt'].stagedStat, { insertions: 1, deletions: 1 });
  assert.deepStrictEqual(files['both.txt'].unstagedStat, { insertions: 1, deletions: 0 });
  assert.deepStrictEqual(flags(files['new name.txt']), ['R', ' ', true, false, 0, 0]);
  assert.strictEqual(files['new name.txt'].origPath, 'old name.txt');
  assert.deepStrictEqual(flags(files['gone.txt']), [' ', 'D', false, true, 0, 1]);
  assert.deepStrictEqual(flags(files['staged-gone.txt']), ['D', ' ', true, false, 0, 1]);
  assert.deepStrictEqual(flags(files['dir/nested/fresh.txt']), ['?', '?', false, true, 3, 0]);
  assert.strictEqual(files['dir/nested/fresh.txt'].untracked, true);
  assert.strictEqual(files['blob.bin'].binary, true);
  assert.strictEqual(files.empty.insertions, 0);
  assert.deepStrictEqual(s.totals, { insertions: 7, deletions: 4, files: 8 });
});

test('paths with spaces, unicode, quotes, leading dashes, newlines, globs and backslashes', async () => {
  // Windows refuses quotes, line breaks, tabs, "*", ":" and "\\" in a name: the rest is tried there.
  const names = ['with space.txt', 'ünï çödé — 名.txt', 'say "hi".txt', "it's.txt", '-rf', '--flag', 'line\nbreak.txt', 'tab\there', '*.txt', ':(top)x', 'back\\slash', 'a[1].js', '#hash', '~tilde'].filter(legalName);
  const dir = box.repo('odd', Object.fromEntries(names.map((n) => [n, 'v1\n'])));
  for (const name of names) box.write(dir, name, 'v2\n');
  const ws = box.workspace(dir);
  const s = await status(ws);
  assert.deepStrictEqual(s.files.map((f) => f.path).sort(), [...names].sort());
  for (const f of s.files) assert.deepStrictEqual([f.insertions, f.deletions], [1, 1], f.path);
  // Each one is addressable on its own: the pathspecs are literal.
  for (const name of names) {
    const d = await api.fetch('diff', { ws, path: name });
    assert.deepStrictEqual(d.hunks[0].lines.map((l) => [l.t, l.text]), [['del', 'v1'], ['add', 'v2']], name);
    await api.send('stage', { ws, paths: [name] });
    assert.strictEqual((await status(ws)).files.filter((f) => f.staged).length, 1, name);
    await api.send('unstage', { ws, paths: [name] });
    // The same through a generated patch, whose header carries git's quoting of the name.
    await api.send('stage-hunk', { ws, path: name, hunk: d.hunks[0].header, lines: [1] });
    assert.strictEqual(String(box.staged(dir, name)), 'v1\nv2\n', name);
    const [cached] = (await api.fetch('diff', { ws, path: name, staged: 1 })).hunks;
    await api.send('unstage-hunk', { ws, path: name, hunk: cached.header });
    assert.strictEqual(String(box.staged(dir, name)), 'v1\n', name);
  }
  await api.send('discard', { ws, paths: names });
  assert.strictEqual(box.porcelain(dir), '');
});

test('unstaged rename of an intent-to-add file and a type change', async () => {
  const dir = box.repo('ita', { 'from.txt': 'same content\nmore\nlines\n', 'link': 'soon a symlink\n' });
  fs.renameSync(P.join(dir, 'from.txt'), P.join(dir, 'to.txt'));
  box.git(dir, 'add', '-N', 'to.txt');
  fs.rmSync(P.join(dir, 'link'));
  fs.symlinkSync('to.txt', P.join(dir, 'link'));
  const files = byPath(await status(box.workspace(dir)));
  assert.strictEqual(files['to.txt'].worktree, 'R');
  assert.strictEqual(files['to.txt'].origPath, 'from.txt');
  assert.strictEqual(files.link.worktree, 'M');
});

test('repository without commits', async () => {
  const dir = box.repo('unborn', null);
  box.write(dir, 'first.txt', 'hello\n');
  box.write(dir, 'second.txt', 'staged\n');
  box.git(dir, 'add', 'second.txt');
  const ws = box.workspace(dir, { base: 'origin/main' });
  const s = await status(ws);
  assert.strictEqual(s.branch, 'main');
  assert.strictEqual(s.head, null);
  assert.strictEqual(s.mergeBase, null);
  assert.strictEqual(byPath(s)['second.txt'].index, 'A');
  assert.strictEqual(byPath(s)['second.txt'].insertions, 1);
  assert.deepStrictEqual((await api.fetch('log', { ws })), []);
  assert.deepStrictEqual((await api.fetch('log', { ws, all: 1 })), []);
});

test('detached HEAD', async () => {
  const dir = box.repo('detached');
  box.git(dir, 'checkout', '-q', '--detach');
  const s = await status(box.workspace(dir));
  assert.strictEqual(s.branch, null);
  assert.strictEqual(s.detached, true);
});

test('worktree checkout, base comparison and divergence', async () => {
  const dir = box.repo('main-repo');
  const wt = box.path('wt', 'feature');
  box.git(dir, 'worktree', 'add', '-q', '--no-track', '-b', 'feature', wt, 'main');
  box.write(wt, 'a.txt', 'one\n2\nthree\n');
  box.commitAll(wt, 'change two');
  box.write(dir, 'other.txt', 'main moved\n');
  box.commitAll(dir, 'main moves');
  const ws = box.workspace(wt, { kind: 'worktree', base: 'main' });
  const s = await status(ws);
  assert.strictEqual(s.branch, 'feature');
  assert.strictEqual(s.base, 'main');
  assert.strictEqual(s.baseAhead, 1);
  assert.strictEqual(s.baseBehind, 1);
  assert.strictEqual(s.mergeBase, box.git(dir, 'merge-base', 'main', 'feature').trim());
});

test('upstream ahead and behind', async () => {
  const dir = box.repo('ab');
  const bare = box.remote(dir);
  const other = box.clone(bare, 'ab-other');
  box.write(other, 'b.txt', 'b\n');
  box.commitAll(other, 'theirs');
  box.git(other, 'push', '-q');
  box.write(dir, 'c.txt', 'c\n');
  box.commitAll(dir, 'ours 1');
  box.write(dir, 'd.txt', 'd\n');
  box.commitAll(dir, 'ours 2');
  box.git(dir, 'fetch', '-q');
  const s = await status(box.workspace(dir));
  assert.deepStrictEqual([s.upstream, s.ahead, s.behind], ['origin/main', 2, 1]);
  assert.deepStrictEqual(s.remotes, ['origin']);
});

test('submodule entry is listed, not expanded', async () => {
  const sub = box.repo('lib-src');
  const dir = box.repo('super');
  box.git(dir, 'submodule', 'add', '-q', sub, 'lib');
  box.git(dir, 'commit', '-q', '-m', 'add submodule');
  box.write(dir, 'lib/a.txt', 'dirty inside the submodule\n');
  const ws = box.workspace(dir);
  const s = await status(ws);
  assert.deepStrictEqual(s.files.map((f) => [f.path, f.submodule, f.worktree]), [['lib', true, 'M']]);
  const d = await api.fetch('diff', { ws, path: 'lib' });
  assert.strictEqual(d.submodule, true);
  assert.match(d.hunks[0].lines[1].text, /^Subproject commit [0-9a-f]{40}-dirty$/);
});

test('a nested repository is a directory entry', async () => {
  const dir = box.repo('outer');
  box.repo(P.join('outer', 'inner'));
  const ws = box.workspace(dir);
  const s = await status(ws);
  assert.deepStrictEqual(s.files.map((f) => [f.path, f.directory]), [['inner', true]]);
  assert.strictEqual((await api.fetch('diff', { ws, path: 'inner' })).directory, true);
});

test('merge conflict', async () => {
  const dir = box.repo('conflict', { 'f.txt': 'base\n', 'g.txt': 'keep\n' });
  box.git(dir, 'checkout', '-q', '-b', 'side');
  box.write(dir, 'f.txt', 'theirs\n');
  box.git(dir, 'rm', '-q', 'g.txt');
  box.commitAll(dir, 'side');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'f.txt', 'ours\n');
  box.write(dir, 'g.txt', 'changed here\n');
  box.commitAll(dir, 'main');
  assert.throws(() => box.git(dir, 'merge', 'side'));
  const ws = box.workspace(dir);
  const s = await status(ws);
  assert.strictEqual(s.operation, 'merge');
  const files = byPath(s);
  assert.deepStrictEqual([files['f.txt'].conflicted, files['f.txt'].index, files['f.txt'].worktree, files['f.txt'].staged], [true, 'U', 'U', false]);
  assert.deepStrictEqual([files['g.txt'].conflicted, files['g.txt'].index, files['g.txt'].worktree], [true, 'U', 'D']);
  assert.ok(files['f.txt'].insertions >= 3, 'counts include the conflict markers');

  const d = await api.fetch('diff', { ws, path: 'f.txt' });
  assert.strictEqual(d.status, 'conflicted');
  assert.deepStrictEqual(d.conflict, { base: true, ours: true, theirs: true });
  assert.ok(d.hunks[0].lines.some((l) => l.t === 'add' && l.text.startsWith('<<<<<<<')));
  assert.deepStrictEqual((await api.fetch('diff', { ws, path: 'g.txt' })).conflict, { base: true, ours: true, theirs: false });
  for (const [ref, content] of [['base', 'base\n'], ['ours', 'ours\n'], ['theirs', 'theirs\n']]) {
    assert.strictEqual(String(await api.fetch('file', { ws, path: 'f.txt', ref })), content);
  }
});

test('rebase in progress keeps the branch name', async () => {
  const dir = box.repo('rebasing', { 'f.txt': 'base\n' });
  box.git(dir, 'checkout', '-q', '-b', 'topic');
  box.write(dir, 'f.txt', 'topic\n');
  box.commitAll(dir, 'topic');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'f.txt', 'main\n');
  box.commitAll(dir, 'main');
  box.git(dir, 'checkout', '-q', 'topic');
  assert.throws(() => box.git(dir, 'rebase', 'main'));
  const s = await status(box.workspace(dir));
  assert.strictEqual(s.operation, 'rebase');
  assert.strictEqual(s.branch, 'topic');
  assert.strictEqual(s.detached, true);
});

test('cherry-pick and revert in progress', async () => {
  const dir = box.repo('seq', { 'f.txt': 'base\n' });
  box.git(dir, 'checkout', '-q', '-b', 'side');
  box.write(dir, 'f.txt', 'side\n');
  box.commitAll(dir, 'side');
  box.git(dir, 'checkout', '-q', 'main');
  box.write(dir, 'f.txt', 'main\n');
  box.commitAll(dir, 'main');
  const ws = box.workspace(dir);
  assert.throws(() => box.git(dir, 'cherry-pick', 'side'));
  assert.strictEqual((await status(ws)).operation, 'cherry-pick');
  box.git(dir, 'cherry-pick', '--abort');
  box.write(dir, 'f.txt', 'main again\n');
  box.commitAll(dir, 'again');
  assert.throws(() => box.git(dir, 'revert', '--no-edit', 'HEAD~1'));
  await later();
  assert.strictEqual((await status(ws)).operation, 'revert');
});

test('many files are truncated, totals still count them', async () => {
  const dir = box.repo('many');
  for (let i = 0; i < 5005; i++) fs.writeFileSync(P.join(dir, `f${i}`), 'x\n');
  const s = await status(box.workspace(dir));
  assert.strictEqual(s.files.length, 5000);
  assert.strictEqual(s.truncated, true);
  assert.strictEqual(s.totals.files, 5005);
});

test('user configuration cannot change what is parsed', async () => {
  const dir = box.repo('configured', { 'a.txt': 'one\n\ntwo\n', 'b.md': 'x\n' });
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['color.diff', 'always'],
    ['color.status', 'always'], ['status.showUntrackedFiles', 'no'], ['status.renames', 'false'], ['status.relativePaths', 'true'],
    ['diff.external', 'false'], ['diff.suppressBlankEmpty', 'true'], ['diff.submodule', 'log'], ['log.showSignature', 'true'],
    ['diff.context', '9'], ['diff.interHunkContext', '50'], ['apply.whitespace', 'error'], ['status.aheadBehind', 'false'],
    ['log.decorate', 'full'], ['core.quotePath', 'true'], ['diff.srcPrefix', 'x/'], ['diff.dstPrefix', 'y/']]) {
    box.git(dir, 'config', key, value);
  }
  box.git(dir, 'config', 'diff.tr.textconv', 'tr a-z A-Z <');
  box.write(dir, '.git/info/attributes', '*.md diff=tr\n');
  box.git(dir, 'mv', 'b.md', 'ç.md');
  box.write(dir, 'a.txt', 'one\n\ntwo  \n');
  box.write(dir, 'untracked.txt', 'u\n');
  const ws = box.workspace(dir);
  const files = byPath(await status(ws));
  assert.deepStrictEqual(Object.keys(files).sort(), ['a.txt', 'untracked.txt', 'ç.md']);
  assert.strictEqual(files['ç.md'].origPath, 'b.md');
  const d = await api.fetch('diff', { ws, path: 'a.txt' });
  assert.deepStrictEqual(d.hunks[0].lines.map((l) => l.text), ['one', '', 'two', 'two  ']);
  await api.send('stage-hunk', { ws, path: 'a.txt', hunk: d.hunks[0].header });
  assert.strictEqual(String(box.staged(dir, 'a.txt')), 'one\n\ntwo  \n');
  const [entry] = await api.fetch('log', { ws });
  assert.deepStrictEqual([entry.subject, entry.refs], ['initial', ['HEAD -> main']]);
});

test('workspaces that cannot be used', async () => {
  const plain = box.path('plain');
  fs.mkdirSync(plain);
  const inside = box.repo('parent');
  box.write(inside, 'sub/file', 'x');
  const cases = [
    [box.workspace(plain), 409, 'notGit'],
    [box.workspace(P.join(inside, 'sub')), 409, 'notGit'],
    [box.workspace(P.join(inside, '.git')), 409, 'notGit'],
    [box.workspace(box.path('nowhere')), 409, 'missing'],
    [box.workspace(inside, { status: 'creating' }), 409, 'creating']
  ];
  for (const [ws, code, flag] of cases) {
    const r = await api.get('status', { ws });
    assert.strictEqual(r.status, code, flag);
    assert.strictEqual(r.body[flag], true, flag);
  }
  // Each way of not being a repository says which one it is, for reads and for writes.
  const why = async (ws, verb = 'get', route = 'status') => {
    const { status, body } = await api[verb](route, { ws, paths: ['file'] });
    const { error, notGit, insideRepo, gitDir } = body;
    return [status, error, notGit, insideRepo, gitDir];
  };
  assert.deepStrictEqual(await why(cases[0][0]),
    [409, 'this folder is not a git repository: there is no .git here or in any folder above it', true, undefined, undefined]);
  assert.deepStrictEqual(await why(cases[1][0]),
    [409, `this folder is not a git repository of its own: it is inside the repository at ${fs.realpathSync(inside)}`, true, fs.realpathSync(inside), undefined]);
  assert.deepStrictEqual(await why(cases[2][0]), [409, 'this folder is inside a .git directory, not in a work tree', true, undefined, true]);
  assert.deepStrictEqual((await why(cases[1][0], 'post', 'stage')).slice(0, 4), (await why(cases[1][0])).slice(0, 4));
  assert.match((await why(cases[0][0], 'post', 'stage'))[1], /there is no \.git here/);
  assert.strictEqual((await api.get('status', { ws: 'nope' })).status, 404);
  assert.strictEqual((await api.get('status')).status, 400);
});

test('a symlinked workspace path works', async () => {
  const dir = box.repo('real-place');
  const link = box.path('link-to-repo');
  fs.symlinkSync(dir, link);
  assert.strictEqual((await status(box.workspace(link))).branch, 'main');
});

test('inherited GIT_DIR does not redirect commands', async () => {
  const dir = box.repo('mine');
  const elsewhere = box.repo('elsewhere', { 'z.txt': 'z\n' });
  const other = await box.boot({ GIT_DIR: P.join(elsewhere, '.git'), GIT_WORK_TREE: elsewhere });
  box.write(dir, 'a.txt', 'changed\n');
  const s = await other.fetch('status', { ws: box.workspace(dir) });
  assert.deepStrictEqual(s.files.map((f) => f.path), ['a.txt']);
});
