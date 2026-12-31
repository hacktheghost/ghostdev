import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTree, compareEntries, fileSequence, groupStatus, renameLabel, statusKind, statusLetter, treeFiles, visibleRows } from '../tree.js';

const file = (path, over = {}) => ({ path, index: ' ', worktree: 'M', staged: false, unstaged: true, conflicted: false, untracked: false, insertions: 1, deletions: 1, binary: false, ...over });

test('groupStatus puts a partially staged file in both groups', () => {
  const groups = groupStatus([
    file('a.js', { index: 'M', worktree: 'M', staged: true, unstaged: true, stagedStat: { insertions: 3, deletions: 0 }, unstagedStat: { insertions: 0, deletions: 2 } }),
    file('b.js', { index: 'R', worktree: ' ', staged: true, unstaged: false, origPath: 'old.js' }),
    file('c.js', { untracked: true, index: '?', worktree: '?' }),
    file('d.js', { conflicted: true, index: 'U', worktree: 'U' }),
  ]);
  assert.deepEqual(groups.staged.map((e) => [e.path, e.kind, e.insertions, e.deletions]), [['a.js', 'modified', 3, 0], ['b.js', 'renamed', 1, 1]]);
  assert.deepEqual(groups.changes.map((e) => [e.path, e.insertions, e.deletions]), [['a.js', 0, 2]]);
  assert.equal(groups.untracked[0].kind, 'untracked');
  assert.equal(groups.conflicts[0].kind, 'conflict');
  assert.equal(groups.staged[1].origPath, 'old.js');
});

test('status letters', () => {
  assert.equal(statusKind('A'), 'added');
  assert.equal(statusLetter('untracked'), 'U');
  assert.equal(statusLetter('conflict'), '!');
  assert.equal(statusLetter('modified'), 'M');
});

const entries = ['src/auth/oauth/token.js', 'src/auth/oauth/state.js', 'src/db.js', 'README.md', 'docs/guides/setup.md']
  .map((path) => ({ path, insertions: 1, deletions: 0 }));

test('buildTree compacts single-child folder chains', () => {
  const tree = buildTree(entries);
  assert.deepEqual([...tree.dirs.values()].map((d) => d.name).sort(), ['docs/guides', 'src']);
  const src = [...tree.dirs.values()].find((d) => d.name === 'src');
  assert.deepEqual([...src.dirs.values()].map((d) => [d.name, d.path]), [['auth/oauth', 'src/auth/oauth']]);
  assert.deepEqual(treeFiles(tree).map((e) => e.path), ['docs/guides/setup.md', 'src/auth/oauth/state.js', 'src/auth/oauth/token.js', 'src/db.js', 'README.md']);
});

test('visibleRows lists groups, folders and files and honours collapsing', () => {
  const groups = { staged: [], changes: entries.map((e) => ({ ...e })) };
  const rows = visibleRows(groups, { mode: 'tree' });
  assert.deepEqual(rows.map((r) => `${r.type}:${r.depth}:${r.name || r.group}`), [
    'group:0:changes', 'dir:1:docs/guides', 'file:2:setup.md', 'dir:1:src', 'dir:2:auth/oauth', 'file:3:state.js', 'file:3:token.js', 'file:2:db.js', 'file:1:README.md',
  ]);
  const dir = rows.find((r) => r.name === 'src');
  assert.equal(dir.count, 3);
  assert.equal(dir.insertions, 3);
  const closed = visibleRows(groups, { collapsed: new Set(['d:changes:src']) });
  assert.equal(closed.some((r) => r.name === 'db.js'), false);
  assert.equal(visibleRows(groups, { collapsed: new Set(['g:changes']) }).length, 1);
});

test('visibleRows filters, flattens and caps long groups', () => {
  const groups = { changes: entries };
  assert.deepEqual(visibleRows(groups, { mode: 'flat', filter: 'auth' }).map((r) => r.entry?.path).filter(Boolean), ['src/auth/oauth/token.js', 'src/auth/oauth/state.js']);
  const capped = visibleRows(groups, { mode: 'flat', limit: 2 });
  assert.equal(capped.filter((r) => r.type === 'file').length, 2);
  assert.equal(capped.at(-1).hidden, 3);
  // A filter opens collapsed groups so matches are never hidden.
  assert.ok(visibleRows(groups, { filter: 'db', collapsed: new Set(['g:changes', 'd:changes:src']) }).some((r) => r.name === 'db.js'));
});

test('fileSequence follows the on-screen order', () => {
  const groups = { conflicts: [], staged: [{ path: 'z.js' }], changes: [{ path: 'b.js' }, { path: 'a/c.js' }], untracked: [] };
  assert.deepEqual(fileSequence(groups).map((e) => e.path), ['z.js', 'a/c.js', 'b.js']);
  assert.deepEqual(fileSequence(groups, { mode: 'flat' }).map((e) => e.path), ['z.js', 'b.js', 'a/c.js']);
});

test('compareEntries and rename labels', () => {
  const list = compareEntries([{ path: 'b', status: 'A' }, { path: 'a', status: 'R', origPath: 'old/a' }]);
  assert.deepEqual(list.map((e) => [e.path, e.kind]), [['a', 'renamed'], ['b', 'added']]);
  assert.deepEqual(renameLabel('src/old.js', 'src/new.js'), ['old.js', 'new.js']);
  assert.deepEqual(renameLabel('lib/a.js', 'src/a.js'), ['lib/a.js', 'src/a.js']);
});
