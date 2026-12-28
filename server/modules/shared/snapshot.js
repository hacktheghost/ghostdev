'use strict';
// The content of a work tree as a git tree (tracked and untracked files, ignored ones left out),
// written through a temporary index: the user's index, stash and branch are never touched.
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { run, childEnv } = require('../git/run');

const MAX_UNTRACKED = 20000;          // beyond this something should be in .gitignore
const MAX_UNTRACKED_BYTES = 20 << 20; // untracked files larger than this are not copied
const BATCH = 64;

// git in `root`; resolves stdout, rejects with git's first error line. `.raw` resolves the
// whole result of the run instead.
function gitIn(app, root) {
  const raw = async (args, { env, input, timeout = 60000, maxBytes } = {}) => {
    const base = childEnv(app.cfg.env);
    if (app.resolvePath) base.PATH = await app.resolvePath();
    return run('git', ['-c', 'core.quotepath=off', '-c', 'commit.gpgsign=false', ...args],
      { cwd: root, env: Object.assign(base, env), input, timeout, maxBytes });
  };
  const git = async (args, options) => {
    const result = await raw(args, options);
    if (result.code !== 0 || result.truncated || result.timedOut) {
      const line = String(result.stderr).split('\n').find((l) => l.trim()) || (result.timedOut ? 'timed out' : 'failed');
      throw Object.assign(new Error(`git ${args[0]}: ${line.replace(/^(fatal|error): /, '')}`), { exitCode: result.code });
    }
    return result.stdout.toString('utf8');
  };
  git.raw = raw;
  return git;
}

// The worktree's git directory, or null when `root` is not the root of a work tree.
async function gitDirOf(git, root) {
  try {
    const [top, gitDir, commonDir] = (await git(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'])).split('\n');
    if (await fsp.realpath(top) !== await fsp.realpath(root)) return null;
    return { gitDir, commonDir: P.resolve(root, commonDir) };
  } catch (e) { return null; }
}

// Untracked paths left out of a snapshot: nested repositories and very large files.
async function leftOut(git, root) {
  const paths = (await git(['ls-files', '--others', '--exclude-standard', '-z'], { maxBytes: 8 << 20 })).split('\0').filter(Boolean);
  if (paths.length > MAX_UNTRACKED) {
    throw Object.assign(new Error(`more than ${MAX_UNTRACKED} untracked files; add generated files to .gitignore`), { tooMany: true });
  }
  const skipped = paths.filter((p) => p.endsWith('/'));
  const files = paths.filter((p) => !p.endsWith('/'));
  for (let i = 0; i < files.length; i += BATCH) {
    await Promise.all(files.slice(i, i + BATCH).map(async (p) => {
      const st = await fsp.lstat(P.join(root, p)).catch(() => null);
      if (st && st.isFile() && st.size > MAX_UNTRACKED_BYTES) skipped.push(p);
    }));
  }
  return skipped;
}

// -> { tree, skipped: [untracked paths not in the tree] }
async function snapshotTree({ git, root, gitDir, tmpDir }) {
  await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const index = P.join(tmpDir, `index-${crypto.randomBytes(8).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    // Starting from a copy of the real index, only changed files are read again.
    await fsp.copyFile(P.join(gitDir, 'index'), index).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    const skipped = await leftOut(git, root);
    const specs = ['.', ...skipped.map((p) => `:(exclude,literal)${p.replace(/\/$/, '')}`)];
    await git(['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: specs.join('\0'), timeout: 120000 });
    return { tree: (await git(['write-tree'], { env })).trim(), skipped };
  } finally {
    await fsp.rm(index, { force: true }).catch(() => {});
  }
}

module.exports = { gitIn, gitDirOf, snapshotTree };
