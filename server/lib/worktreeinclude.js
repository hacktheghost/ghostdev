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

async function copyOne(source, target, rel, budget) {
  const from = P.join(source, rel);
  const stat = await fsp.lstat(from);
  const size = stat.isSymbolicLink() ? 0 : stat.size;
  if (!(stat.isFile() || stat.isSymbolicLink()) || size > LIMITS.fileBytes || size > budget.bytes) return false;
  // The folder must resolve inside the new worktree, whatever symlinks the branch contains.
  const dir = await resolveIn(target, P.dirname(rel));
  await fsp.mkdir(dir, { recursive: true });
  const to = P.join(dir, P.basename(rel));
  try {
    if (stat.isSymbolicLink()) await fsp.symlink(await fsp.readlink(from), to);
    else await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
  } catch (e) {
    if (e.code === 'EEXIST') return false; // already part of the branch
    throw e;
  }
  budget.bytes -= size;
  return true;
}

// Returns { copied, skipped }.
async function copyIncluded(git, source, target) {
  const totals = { copied: 0, skipped: 0 };
  try { await fsp.access(P.join(source, '.worktreeinclude')); } catch (e) { return totals; }
  const files = await includedFiles(git, source);
  const budget = { bytes: LIMITS.totalBytes };
  for (const rel of files) {
    if (totals.copied >= LIMITS.files) { totals.skipped++; continue; }
    try {
      if (await copyOne(source, target, rel, budget)) totals.copied++;
      else totals.skipped++;
    } catch (e) {
      totals.skipped++;
      logLimited('worktreeinclude', e);
    }
  }
  return totals;
}

module.exports = { copyIncluded };
