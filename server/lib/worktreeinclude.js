'use strict';
// .worktreeinclude: copy the listed gitignored files (.env and friends) into a new worktree.
const fs = require('fs');
const P = require('path');
const { resolveIn, lstatOrNull, inside } = require('./paths');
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

// Returns 'copied', 'skipped', 'unlinked-copied' (EPERM symlink fallback copied the file),
// or 'unlinked-skipped' (EPERM symlink fallback could not copy).
async function copyOne(source, target, rel, budget, { symlink, copyFile }) {
  const from = P.join(source, rel);
  const stat = await fsp.lstat(from);
  const size = stat.isSymbolicLink() ? 0 : stat.size;
  if (!(stat.isFile() || stat.isSymbolicLink()) || size > LIMITS.fileBytes || size > budget.bytes) return 'skipped';
  // The folder must resolve inside the new worktree, whatever symlinks the branch contains.
  const dir = await resolveIn(target, P.dirname(rel));
  await fsp.mkdir(dir, { recursive: true });
  const to = P.join(dir, P.basename(rel));
  // Check before symlink(): on Windows EPERM is raised before EEXIST when symlink privilege is missing.
  if (await lstatOrNull(to)) return 'skipped';
  if (stat.isSymbolicLink()) {
    try {
      // Pass explicit type for Windows: target may not exist in the new worktree yet, which makes
      // Node default to 'file' and create a broken file symlink for a directory link.
      const targetStat = await fsp.stat(from).catch(() => null);
      const type = targetStat && targetStat.isDirectory() ? 'dir' : 'file';
      await symlink(await fsp.readlink(from), to, type);
      return 'copied';
    } catch (e) {
      if (e.code === 'EEXIST') return 'skipped'; // already part of the branch
      // Windows without developer mode or elevation: links cannot be created.
      if (e.code !== 'EPERM') throw e;
      // A copy holds the content, not the link: only of a file that is inside the checkout, so
      // that a link to somewhere else never turns into a readable copy in the worktree.
      const base = await fsp.realpath(source).catch(() => null);
      const where = await fsp.realpath(from).catch(() => null);
      if (!base || !where || !inside(base, where)) return 'unlinked-skipped';
      const real = await fsp.stat(from).catch(() => null);
      if (!real || !real.isFile() || real.size > LIMITS.fileBytes || real.size > budget.bytes) return 'unlinked-skipped';
      try {
        await copyFile(from, to, fs.constants.COPYFILE_EXCL);
      } catch (e2) {
        if (e2.code === 'EEXIST') return 'skipped';
        logLimited('worktreeinclude', e2);
        return 'unlinked-skipped';
      }
      budget.bytes -= real.size;
      return 'unlinked-copied';
    }
  }
  try { await copyFile(from, to, fs.constants.COPYFILE_EXCL); }
  catch (e) {
    if (e.code === 'EEXIST') return 'skipped'; // already part of the branch
    throw e;
  }
  budget.bytes -= size;
  return 'copied';
}

// Returns { copied, skipped, unlinked }. `unlinked` lists the symlinks that could not be made
// as links: { path, action: 'copied' (the file it points at) | 'skipped' (a folder, or nothing) }.
async function copyIncluded(git, source, target, { symlink = fsp.symlink, copyFile = fsp.copyFile } = {}) {
  const totals = { copied: 0, skipped: 0, unlinked: [] };
  try { await fsp.access(P.join(source, '.worktreeinclude')); } catch (e) { return totals; }
  const files = await includedFiles(git, source);
  const budget = { bytes: LIMITS.totalBytes };
  for (const rel of files) {
    if (totals.copied >= LIMITS.files) { totals.skipped++; continue; }
    try {
      const status = await copyOne(source, target, rel, budget, { symlink, copyFile });
      if (status === 'copied' || status === 'unlinked-copied') totals.copied++;
      else totals.skipped++;
      if (status === 'unlinked-copied') totals.unlinked.push({ path: rel, action: 'copied' });
      else if (status === 'unlinked-skipped') totals.unlinked.push({ path: rel, action: 'skipped' });
    } catch (e) {
      totals.skipped++;
      logLimited('worktreeinclude', e);
    }
  }
  return totals;
}

module.exports = { copyIncluded };
