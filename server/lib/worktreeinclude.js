'use strict';
// .worktreeinclude: copy the listed gitignored files (.env and friends) into a new worktree.
const fs = require('fs');
const P = require('path');
const { resolveIn } = require('./paths');
const { logLimited } = require('./util');

const fsp = fs.promises;
const LIMITS = { files: 2000, fileBytes: 50 << 20, totalBytes: 200 << 20 };

// Untracked files that match .worktreeinclude and are also ignored by git.
async function includedFiles(git, source) {
  const listed = await git.text(source, ['ls-files', '--others', '--ignored', '-z', '--exclude-from=.worktreeinclude'],
    { timeout: 60000 });
  if (!listed) return [];
  const result = await git.raw(source, ['check-ignore', '-z', '--stdin'], { input: listed, timeout: 60000 });
  return result.stdout.split('\0').filter((rel) => rel && !rel.endsWith('/'));
}

// Returns false (not copied), true, or 'file' when a link could not be made and the file it
// points at was copied in its place.
async function copyOne(source, target, rel, budget, symlink) {
  const from = P.join(source, rel);
  const stat = await fsp.lstat(from);
  const size = stat.isSymbolicLink() ? 0 : stat.size;
  if (!(stat.isFile() || stat.isSymbolicLink()) || size > LIMITS.fileBytes || size > budget.bytes) return false;
  // The folder must resolve inside the new worktree, whatever symlinks the branch contains.
  const dir = await resolveIn(target, P.dirname(rel));
  await fsp.mkdir(dir, { recursive: true });
  const to = P.join(dir, P.basename(rel));
  let done = true, used = size;
  try {
    if (stat.isSymbolicLink()) {
      try { await symlink(await fsp.readlink(from), to); }
      catch (e) {
        // Windows without developer mode or elevation: links cannot be created.
        if (e.code !== 'EPERM') throw e;
        // A copy holds the content, not the link: only of a file that is inside the checkout, so
        // that a link to somewhere else never turns into a readable copy in the worktree.
        const base = await fsp.realpath(source).catch(() => null);
        const where = await fsp.realpath(from).catch(() => null);
        if (!base || !where || !(where === base || where.startsWith(base + P.sep))) return false;
        const real = await fsp.stat(from).catch(() => null);
        if (!real || !real.isFile() || real.size > LIMITS.fileBytes || real.size > budget.bytes) return false;
        await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
        done = 'file';
        used = real.size;
      }
    } else await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
  } catch (e) {
    if (e.code === 'EEXIST') return false; // already part of the branch
    throw e;
  }
  budget.bytes -= used;
  return done;
}

// Returns { copied, skipped, unlinked }. `unlinked` lists the symlinks that could not be made
// as links: { path, action: 'copied' (the file it points at) | 'skipped' (a folder, or nothing) }.
async function copyIncluded(git, source, target, { symlink = fsp.symlink } = {}) {
  const totals = { copied: 0, skipped: 0, unlinked: [] };
  try { await fsp.access(P.join(source, '.worktreeinclude')); } catch (e) { return totals; }
  const files = await includedFiles(git, source);
  const budget = { bytes: LIMITS.totalBytes };
  let denied = false;
  const link = async (...args) => {
    try { return await symlink(...args); } catch (e) { denied = e.code === 'EPERM'; throw e; }
  };
  for (const rel of files) {
    if (totals.copied >= LIMITS.files) { totals.skipped++; continue; }
    denied = false;
    try {
      const result = await copyOne(source, target, rel, budget, link);
      if (result) totals.copied++;
      else totals.skipped++;
      if (denied) totals.unlinked.push({ path: rel, action: result === 'file' ? 'copied' : 'skipped' });
    } catch (e) {
      totals.skipped++;
      logLimited('worktreeinclude', e);
    }
  }
  return totals;
}

module.exports = { copyIncluded };
