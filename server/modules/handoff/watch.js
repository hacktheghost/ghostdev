'use strict';
// Did the files of a repository change between two moments? The work under review is mostly not
// committed, so `git status` alone does not tell: a file that was modified and is modified again
// reads the same. A snapshot has the content of every file that differs from HEAD, as git's own
// blob ids; the other files are HEAD's.
//
//   snapshot(git)            -> { root, head, ref, files: { path: { index, sig } } } or null
//   compare(git, a, b)       -> { files: [{ path, kind }], head, staged }
//     kind: added, modified, deleted; head: another commit or branch; staged: only the index moved
//
// git(args, { cwd?, input? }) -> stdout, or null when git fails. Ignored files are not seen.
const fs = require('fs').promises;
const P = require('path');

const MAX_FILES = 2000;
const HASH_MAX = 64 << 20; // larger files count by size and time
const BATCH = 100;

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// What a file is: its blob, and whether it can be run (Windows has no such bit).
const signature = (oid, runnable) => (runnable && process.platform !== 'win32' ? `x:${oid}` : oid);

function* batches(list) { for (let i = 0; i < list.length; i += BATCH) yield list.slice(i, i + BATCH); }

async function hashes(git, root, paths) {
  const out = new Map();
  for (const batch of batches(paths)) {
    const text = await git(['hash-object', '--', ...batch], { cwd: root });
    const oids = text === null ? [] : text.trim().split('\n');
    if (oids.length === batch.length) batch.forEach((path, i) => out.set(path, oids[i]));
    // One of them went away meanwhile: each on its own.
    else for (const path of batch) out.set(path, ((await git(['hash-object', '--', path], { cwd: root })) || '').trim() || null);
  }
  return out;
}

async function snapshot(git) {
  const top = await git(['rev-parse', '--show-toplevel']);
  if (top === null) return null;
  const root = top.replace(/\r?\n$/, '');
  const [head, ref, status] = await Promise.all([
    git(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: root }), git(['symbolic-ref', '-q', 'HEAD'], { cwd: root }),
    git(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], { cwd: root })
  ]);
  const entries = status === null ? [] : status.split('\0').filter(Boolean);
  if (status === null || entries.length > MAX_FILES) return null;
  const files = {};
  const toHash = [], runnable = new Set();
  for (const entry of entries) {
    const path = entry.slice(3), code = entry.slice(0, 2);
    const at = P.join(root, path);
    const stat = await fs.lstat(at).catch(() => null);
    const file = files[path] = { index: code[0] === '?' ? ' ' : code[0], sig: null };
    if (!stat) continue;
    if (stat.isSymbolicLink()) file.sig = ((await git(['hash-object', '--stdin'], { cwd: root, input: await fs.readlink(at).catch(() => '') })) || '').trim();
    else if (!stat.isFile()) file.sig = `other:${code}`; // a submodule, or a repository inside this one
    else if (stat.size > HASH_MAX) file.sig = `large:${stat.size}:${stat.mtimeMs}`;
    else { toHash.push(path); if (stat.mode & 0o100) runnable.add(path); }
  }
  for (const [path, oid] of await hashes(git, root, toHash)) files[path].sig = oid && signature(oid, runnable.has(path));
  return { root, head: head && head.trim(), ref: ref && ref.trim(), files };
}

// path -> signature of `paths` in a commit; those it does not have are left out.
async function committed(git, root, head, paths) {
  const out = new Map();
  if (!head) return out;
  for (const batch of batches(paths)) {
    const text = await git(['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', head, '--', ...batch], { cwd: root });
    for (const line of (text || '').split('\0')) {
      const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
      if (m) out.set(m[3], signature(m[2], m[1] === '100755'));
    }
  }
  return out;
}

async function compare(git, before, after) {
  const moved = before.head !== after.head;
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  if (moved && before.head && after.head) {
    const names = await git(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', before.head, after.head], { cwd: after.root });
    for (const path of (names || '').split('\0')) if (path) paths.add(path);
  }
  const at = async (shot) => {
    const clean = await committed(git, after.root, shot.head, [...paths].filter((p) => !has(shot.files, p)));
    return (path) => (has(shot.files, path) ? shot.files[path].sig : clean.get(path) || null);
  };
  const [was, is] = [await at(before), await at(after)];
  const files = [...paths].sort().filter((p) => was(p) !== is(p)).map((path) => ({ path, kind: was(path) === null ? 'added' : is(path) === null ? 'deleted' : 'modified' }));
  const index = (shot, path) => (has(shot.files, path) ? shot.files[path].index : ' ');
  return {
    files, head: moved || before.ref !== after.ref,
    staged: !moved && [...paths].some((p) => index(before, p) !== index(after, p))
  };
}

module.exports = { snapshot, compare };
