'use strict';
// Commits, branch switching and the multi step operations (merge, rebase, cherry-pick, revert).
const { readStatus, detectOperation, isStaged } = require('./status');
const { parseNumstat } = require('./parse');
const { commandFailure } = require('./failures');
const { fetchBase } = require('./remote');
const { tidy } = require('./repo');
const { nativePath } = require('../../lib/git');

const HOOK_MS = 120 * 1000; // hooks may run linters or tests
const MAX_MESSAGE = 64 * 1024;

async function committed(repo) {
  const [sha, parents, subject] = (await repo.text(['log', '-1', '--format=%H%x00%P%x00%s', 'HEAD', '--'])).replace(/\n$/, '').split('\0');
  const parent = parents.split(' ')[0] || await repo.emptyTree();
  const stats = [...parseNumstat(await repo.text(['diff', '--numstat', '-z', '-M', parent, sha, '--'])).values()];
  const total = (key) => stats.reduce((sum, s) => sum + s[key], 0);
  return { commit: sha, summary: subject, files: stats.length, insertions: total('insertions'), deletions: total('deletions') };
}

async function commit(repo, body) {
  const { message } = body;
  const amend = body.amend === true, noVerify = body.noVerify === true;
  if (typeof message !== 'string' || !message.trim() || message.includes('\0') || Buffer.byteLength(message) > MAX_MESSAGE) {
    throw repo.fail(400, 'a commit message is required (64 KB at most)');
  }
  const [{ head, entries }, operation] = await Promise.all([readStatus(repo), detectOperation(repo.gitDir)]);
  if (entries.some((e) => e.kind === 'unmerged')) throw repo.fail(409, 'resolve the conflicts before committing', { conflicts: true });
  if (amend && !head.oid) throw repo.fail(409, 'there is no commit to amend yet');
  if (amend && operation === 'merge') throw repo.fail(409, 'finish the merge before amending', { operation });
  // A merge can be concluded even when the result equals HEAD.
  if (!amend && operation !== 'merge' && !entries.some(isStaged)) throw repo.fail(409, 'nothing is staged', { nothingStaged: true });

  const args = ['commit', '--cleanup=whitespace', '--file=-', ...(amend ? ['--amend'] : []), ...(noVerify ? ['--no-verify'] : [])];
  const result = await repo.write(args, { input: message, timeout: HOOK_MS });
  if (result.code !== 0) {
    const hooks = noVerify ? ['prepare-commit-msg'] : ['pre-commit', 'prepare-commit-msg', 'commit-msg'];
    throw await commandFailure(repo, result, 'commit', hooks);
  }
  return committed(repo);
}

const hasRef = async (repo, ref) => (await repo.query(['rev-parse', '--verify', '--quiet', ref])) !== null;

async function switchArgs(repo, name, create) {
  if (create) return ['switch', '-c', name];
  if (await hasRef(repo, `refs/heads/${name}`)) return ['switch', name];
  const remote = (await repo.remotes()).find((r) => name.startsWith(`${r.name}/`));
  if (remote && await hasRef(repo, `refs/remotes/${name}`)) {
    // A remote branch: switch to its local counterpart, creating a tracking one if needed.
    const local = name.slice(remote.name.length + 1);
    return await hasRef(repo, `refs/heads/${local}`) ? ['switch', local] : ['switch', '--track', '-c', local, `refs/remotes/${name}`];
  }
  return ['switch', name]; // git creates a tracking branch when exactly one remote has the name
}

async function switchFailure(repo, result, name) {
  const text = String(result.stderr);
  const used = /(?:already checked out|already used by worktree) at '([^']+)'/.exec(text);
  if (used) return repo.fail(409, `${name} is checked out in another worktree`, { checkedOutAt: nativePath(used[1]) });
  if (/already exists/.test(text)) return repo.fail(409, `a branch named ${name} already exists`);
  if (/invalid reference|a branch is expected/.test(text)) return repo.fail(404, 'no such branch');
  return commandFailure(repo, result, 'checkout');
}

async function checkout(repo, body) {
  const { branch } = body;
  if (!(await repo.isBranchName(branch))) throw repo.fail(400, 'invalid branch name');
  const operation = await detectOperation(repo.gitDir);
  if (operation) throw repo.fail(409, `finish or abort the ${operation} first`, { operation });
  const before = await repo.branch();
  const args = await switchArgs(repo, branch, body.create === true);
  const result = await repo.write(args, { timeout: HOOK_MS });
  repo.ctx.prCache.delete(repo.id);
  const current = await repo.branch();
  // A failing post-checkout hook makes git exit non-zero after it has switched.
  if (result.code !== 0 && current === before) throw await switchFailure(repo, result, branch);
  return { ok: true, branch: current, output: tidy(result.output) };
}

async function requireOperation(repo) {
  const operation = await detectOperation(repo.gitDir);
  if (!operation) throw repo.fail(409, 'no merge, rebase, cherry-pick or revert is in progress');
  return operation;
}

async function abort(repo) {
  const operation = await requireOperation(repo);
  const result = await repo.write([operation, '--abort'], { timeout: HOOK_MS });
  if (result.code !== 0) throw repo.failure(result, `${operation} --abort`);
  return { ok: true, operation: await detectOperation(repo.gitDir), output: tidy(result.output) };
}

// POST /git/continue
async function resume(repo) {
  const operation = await requireOperation(repo);
  const files = (await readStatus(repo)).entries.filter((e) => e.kind === 'unmerged').map((e) => e.path);
  if (files.length) throw repo.fail(409, 'resolve the conflicts and stage the files first', { conflicts: true, operation, files });
  const result = await repo.write([operation, '--continue'], { timeout: HOOK_MS });
  if (result.code !== 0) {
    if (/now empty/.test(result.output)) {
      throw repo.fail(409, `nothing is left of this change: abort the ${operation} or skip it from a terminal`, { empty: true, operation });
    }
    throw await commandFailure(repo, result, operation, ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-merge-commit']);
  }
  return { ok: true, operation: await detectOperation(repo.gitDir), output: tidy(result.output) };
}

// POST /git/merge-base-update: brings the workspace's base branch into the current branch.
async function updateFromBase(repo, body) {
  const { mode } = body;
  if (mode !== 'merge' && mode !== 'rebase') throw repo.fail(400, 'mode must be "merge" or "rebase"');
  const { base } = repo.ws;
  if (!base) throw repo.fail(409, 'this workspace has no base branch', { noBase: true });
  if (!(await repo.branch())) throw repo.fail(409, 'check out a branch first: HEAD is detached', { detached: true });
  const operation = await detectOperation(repo.gitDir);
  if (operation) throw repo.fail(409, `finish or abort the ${operation} first`, { operation });
  const fetched = await fetchBase(repo, base);
  const sha = await repo.resolveCommit(base);
  if (!sha) throw repo.fail(409, `the base branch ${base} does not exist`);
  if ((await repo.read(['merge-base', '--is-ancestor', sha, 'HEAD'])).code === 0) {
    return { ok: true, upToDate: true, fetched, output: '' };
  }
  const args = mode === 'merge' ? ['merge', '--no-edit', base] : ['rebase', base];
  const result = await repo.write(args, { timeout: HOOK_MS });
  if (result.code !== 0) throw await commandFailure(repo, result, mode, ['pre-rebase', 'pre-merge-commit', 'commit-msg']);
  return { ok: true, upToDate: false, fetched, output: tidy(result.output) };
}

module.exports = { commit, checkout, abort, resume, updateFromBase };
