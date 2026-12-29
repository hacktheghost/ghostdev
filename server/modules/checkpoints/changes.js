'use strict';
// What differs between two checkpoints (or a checkpoint and the work tree), in the shapes of the
// git module's diffs; and putting files back as they were.
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { parseNameStatus, parseNumstat } = require('../git/parse');
const { trackedDiff, contextOf, hunkId } = require('../git/diff');

const MAX_PATHS = 2000;
const STATUS = { A: 'added', D: 'deleted', R: 'renamed', C: 'copied', M: 'modified', T: 'modified' };
const utf8 = (latin1) => Buffer.from(latin1, 'latin1').toString('utf8');

// The files that differ from `from` to `to` (trees), as the git module lists a branch's.
async function listFiles(git, from, to) {
  const [names, counts] = await Promise.all([
    git(['diff-tree', '-r', '-M', '--name-status', '-z', from, to]),
    git(['diff-tree', '-r', '-M', '--numstat', '-z', from, to])
  ]);
  const stats = parseNumstat(counts);
  const files = parseNameStatus(names).map(({ status, path, origPath }) => Object.assign(
    { path, status: status === 'T' ? 'M' : status }, stats.get(path) || { insertions: 0, deletions: 0, binary: false }, origPath && { origPath }));
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const total = (key) => files.reduce((n, f) => n + f[key], 0);
  return { files, totals: { insertions: total('insertions'), deletions: total('deletions'), files: files.length } };
}

// One file's diff, in the shape of GET /git/diff?path=.
async function fileDiff(git, from, to, path, context) {
  const repo = {
    text: (args) => git(args),
    read: (args, options) => git.raw(args, options),
    failure: (result) => new Error(String(result.stderr).split('\n')[0] || 'git diff failed')
  };
  const view = await trackedDiff(repo, path, [from, to], contextOf(context));
  const first = (key, list) => (list.find((s) => s[key]) || {})[key] || null;
  return {
    path, oldPath: view.origPath || null, status: STATUS[view.letter] || 'unchanged',
    binary: view.sections.some((s) => s.binary), tooLarge: view.tooLarge,
    oldMode: first('oldMode', view.sections), newMode: first('newMode', view.sections.slice().reverse()),
    hunks: view.sections.flatMap((s) => s.hunks).map((h) => ({
      header: utf8(h.header), id: hunkId(h), oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines,
      lines: h.lines.map((l) => Object.assign({ t: l.t, old: l.old, new: l.new, text: utf8(l.text) }, l.noEol && { noEol: true }))
    }))
  };
}

// `git diff-tree -r -z --no-renames` -> [{ path, status, oldMode, newMode }]
async function treeChanges(git, from, to) {
  const fields = (await git(['diff-tree', '-r', '-z', '--no-renames', from, to])).split('\0');
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , , status] = fields[i].slice(1).split(' ');
    changes.push({ path: fields[i + 1], status, oldMode, newMode });
  }
  return changes;
}

const safe = (path) => !P.isAbsolute(path) && path.split('/').every((part) => part && part !== '.' && part !== '..' && part !== '.git');

// The first folder on the way to `path` that exists but is not a real folder (a file or a link),
// or null: nothing is ever written or deleted through a link.
async function blocker(root, path) {
  const parts = path.split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const st = await fsp.lstat(P.join(root, ...parts.slice(0, i))).catch(() => null);
    if (!st) return null;
    if (!st.isDirectory()) return parts.slice(0, i).join('/');
  }
  return null;
}

// Make the files (all, or those at or below `paths`) as they are in `target`, given the work tree
// is `current`. Files that `current` does not hold (ignored ones, very large new ones) are never
// overwritten or deleted, and neither are the paths in `keep`: what `target` left out on purpose.
async function restoreFiles({ git, root, tmpDir, current, target, paths, keep = new Set() }) {
  const wanted = (path) => !paths || paths.some((p) => path === p || path.startsWith(`${p}/`));
  const changes = (await treeChanges(git, current, target))
    .filter((c) => wanted(c.path) && c.oldMode !== '160000' && c.newMode !== '160000' && safe(c.path));
  const deleted = [], restored = [], skipped = [];

  for (const change of changes.filter((c) => c.status === 'D')) {
    if (keep.has(change.path)) { skipped.push({ path: change.path, reason: 'notSaved' }); continue; }
    if (await blocker(root, change.path)) continue;
    const file = P.join(root, change.path);
    const st = await fsp.lstat(file).catch(() => null);
    if (!st || !(st.isFile() || st.isSymbolicLink())) continue;
    await fsp.unlink(file);
    deleted.push(change.path);
    for (let dir = P.dirname(change.path); dir !== '.'; dir = P.dirname(dir)) {
      try { await fsp.rmdir(P.join(root, dir)); } catch (e) { break; }
    }
  }

  for (const change of changes.filter((c) => c.status !== 'D')) {
    if (await blocker(root, change.path)) skipped.push({ path: change.path, reason: 'blocked' });
    else if (change.status === 'A' && await fsp.lstat(P.join(root, change.path)).catch(() => null)) {
      skipped.push({ path: change.path, reason: 'notSaved' });
    } else restored.push(change.path);
  }
  if (restored.length) {
    await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    const index = P.join(tmpDir, `index-${crypto.randomBytes(8).toString('hex')}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await git(['read-tree', target], { env });
      await git(['checkout-index', '-f', '-z', '--stdin'], { env, input: restored.map((p) => `${p}\0`).join(''), timeout: 120000 });
    } finally {
      await fsp.rm(index, { force: true });
    }
  }
  return { restored, deleted, skipped };
}

// Paths given by a client: relative to the work tree, "/" separated.
function cleanPaths(fail, paths) {
  if (paths === undefined || paths === null) return null;
  const list = Array.isArray(paths) ? paths.map((p) => (typeof p === 'string' ? p.replace(/\/+$/, '') : p)) : [];
  if (!list.length || list.length > MAX_PATHS || !list.every((p) => typeof p === 'string' && p.length <= 4096 && !p.includes('\0') && safe(p))) {
    throw fail(400, 'paths must be a list of files or folders inside the workspace', 'checkpoint.paths');
  }
  return list;
}

module.exports = { listFiles, fileDiff, restoreFiles, cleanPaths };
