'use strict';
// GET /git/status, plus the status reading that the mutating routes rely on.
const fsp = require('fs').promises;
const P = require('path');
const { parseStatus, parseNumstat } = require('./parse');
const { literal, lstatOrNull } = require('./paths');
const { ghAvailable } = require('./repo');

const MAX_FILES = 5000;
const MAX_COUNT_FILE = 1 << 20; // lines of untracked files are only counted up to these sizes
const COUNT_BUDGET = 8 << 20;
const COUNT_CACHE = 2000;
const CODES = { '.': ' ', T: 'M' }; // porcelain's "unchanged" and "type changed"

const isStaged = (e) => (e.kind === 'changed' || e.kind === 'renamed') && e.x !== '.';
const isUnstaged = (e) => e.kind === 'untracked' || e.kind === 'unmerged' || e.y !== '.';

// Entries for the whole work tree, or for one path (without rename detection across paths).
// With `encoding` latin1 the names stay byte for byte, to be handed back to git.
async function readStatus(repo, path, encoding = 'utf8') {
  const args = (untracked) => ['status', '--porcelain=v2', '--branch', '-z', '--ahead-behind', '--find-renames',
    `--untracked-files=${untracked}`, ...(path ? ['--', literal(path)] : [])];
  let result = await repo.read(args('all'));
  // An unignored node_modules can be too much to list: fall back to whole directories.
  const collapsed = result.truncated;
  if (collapsed) result = await repo.read(args('normal'));
  if (result.code !== 0 || result.truncated) throw repo.failure(result, 'status');
  const parsed = parseStatus(result.stdout.toString(encoding));
  // In collapsed mode most directories are ordinary folders; a nested repository has a .git.
  const onDisk = (name) => P.join(repo.root, Buffer.from(name, encoding).toString(), '.git');
  for (const e of parsed.entries) if (e.directory) e.nested = await exists(onDisk(e.path));
  return Object.assign(parsed, { collapsed });
}

const exists = (path) => fsp.access(path).then(() => true, () => false);
const readTrimmed = (path) => fsp.readFile(path, 'utf8').then((s) => s.trim(), () => '');

async function detectOperation(gitDir) {
  const has = (name) => exists(P.join(gitDir, name));
  // "rebase-apply" without "rebasing" is `git am`, which is not reported.
  if (await has('rebase-merge') || await has('rebase-apply/rebasing')) return 'rebase';
  if (await has('MERGE_HEAD')) return 'merge';
  if (await has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (await has('REVERT_HEAD')) return 'revert';
  // Between the commits of a multi commit cherry-pick or revert only the todo list remains.
  const todo = await readTrimmed(P.join(gitDir, 'sequencer', 'todo'));
  if (todo.startsWith('pick ')) return 'cherry-pick';
  return todo.startsWith('revert ') ? 'revert' : null;
}

// HEAD is detached during a rebase; this is the branch being rebased.
async function rebasingBranch(gitDir) {
  const name = await readTrimmed(P.join(gitDir, 'rebase-merge', 'head-name')) ||
    await readTrimmed(P.join(gitDir, 'rebase-apply', 'head-name'));
  return name.startsWith('refs/heads/') ? name.slice('refs/heads/'.length) : null;
}

const lineCounts = new Map();

// { insertions, binary } of an untracked file; insertions is null when it is too big to count.
async function untrackedStat(abs, budget) {
  const unknown = { insertions: null, deletions: 0, binary: false };
  const st = await lstatOrNull(abs);
  if (!st) return unknown;
  if (st.isSymbolicLink()) return { insertions: 1, deletions: 0, binary: false };
  if (!st.isFile() || st.size > MAX_COUNT_FILE) return unknown;
  const key = `${abs}\0${st.mtimeMs}\0${st.size}`;
  if (lineCounts.has(key)) return lineCounts.get(key);
  if (st.size > budget.left) return unknown;
  budget.left -= st.size;
  const data = await fsp.readFile(abs).catch(() => null);
  if (!data) return unknown;
  const binary = data.subarray(0, 8000).includes(0); // git's own heuristic
  let lines = data.length && data[data.length - 1] !== 10 ? 1 : 0;
  for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, i + 1)) lines++;
  const stat = { insertions: binary ? 0 : lines, deletions: 0, binary };
  lineCounts.set(key, stat);
  if (lineCounts.size > COUNT_CACHE) lineCounts.delete(lineCounts.keys().next().value);
  return stat;
}

async function numstat(repo, revs) {
  return parseNumstat(await repo.text(['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', ...revs, '--']));
}

const addStats = (stats) => stats.filter(Boolean).reduce((sum, s) => ({
  insertions: sum.insertions + s.insertions, deletions: sum.deletions + s.deletions, binary: sum.binary || s.binary
}), { insertions: 0, deletions: 0, binary: false });

const lineStat = (stat) => ({ insertions: stat ? stat.insertions : 0, deletions: stat ? stat.deletions : 0 });

async function describeFiles(repo, head, entries) {
  const overlapping = entries.some((e) => e.kind === 'unmerged' || (isStaged(e) && isUnstaged(e)));
  const from = overlapping && (head || await repo.emptyTree());
  const [staged, unstaged, combined] = await Promise.all([
    numstat(repo, ['--cached']), numstat(repo, []),
    // HEAD to worktree, only needed when index and worktree both changed the same file.
    overlapping ? numstat(repo, [from]) : null
  ]);
  const budget = { left: COUNT_BUDGET };
  const files = [];
  for (const e of entries) {
    const untracked = e.kind === 'untracked';
    const index = isStaged(e) ? staged.get(e.path) : null;
    const worktree = !untracked && isUnstaged(e) ? unstaged.get(e.path) : null;
    let total;
    if (untracked) total = await untrackedStat(P.join(repo.root, e.path), budget);
    else total = (combined && combined.get(e.path)) || addStats([index, worktree]);
    files.push(Object.assign({
      path: e.path, index: CODES[e.x] || e.x, worktree: CODES[e.y] || e.y,
      staged: isStaged(e), unstaged: isUnstaged(e), conflicted: e.kind === 'unmerged', untracked,
      insertions: total.insertions, deletions: total.deletions, binary: total.binary
    },
    e.origPath && { origPath: e.origPath }, e.submodule && { submodule: true }, e.directory && { directory: true },
    isStaged(e) && { stagedStat: lineStat(index) }, !untracked && isUnstaged(e) && { unstagedStat: lineStat(worktree) }));
  }
  return files;
}

async function compareToBase(repo, base, head) {
  const sha = base && head ? await repo.resolveCommit(base) : null;
  if (!sha) return { mergeBase: null, baseAhead: null, baseBehind: null };
  const [mergeBase, { ahead, behind }] = await Promise.all([repo.mergeBase(sha, head), repo.divergence(sha, head)]);
  return { mergeBase, baseAhead: ahead, baseBehind: behind };
}

async function computeStatus(repo) {
  const [{ head, entries, collapsed }, operation, remotes] = await Promise.all(
    [readStatus(repo), detectOperation(repo.gitDir), repo.remotes()]);
  const base = repo.ws.base || null;
  const [files, compared] = await Promise.all(
    [describeFiles(repo, head.oid, entries.slice(0, MAX_FILES)), compareToBase(repo, base, head.oid)]);
  const total = (key) => files.reduce((sum, f) => sum + (f[key] || 0), 0);
  return {
    branch: operation === 'rebase' ? await rebasingBranch(repo.gitDir) : head.branch,
    detached: head.branch === null, head: head.oid,
    upstream: head.upstream, ahead: head.ahead, behind: head.behind,
    base, ...compared, operation,
    remotes: remotes.map((r) => r.name), github: ghAvailable(repo, remotes),
    files, truncated: collapsed || entries.length > MAX_FILES,
    totals: { insertions: total('insertions'), deletions: total('deletions'), files: entries.length }
  };
}

// GET /git/status. Every open view polls it, so identical requests share one computation.
const status = (repo) => repo.ctx.reads.share(repo.commonDir, ['status', repo.root, repo.ws.base],
  () => computeStatus(repo), repo.since);

module.exports = { status, readStatus, detectOperation, untrackedStat, isStaged, isUnstaged, COUNT_BUDGET };
