'use strict';
// POST /git/push, /git/pull and /git/fetch. Never prompts, never plain --force.
const { detectOperation } = require('./status');
const { commandFailure, networkFailure } = require('./failures');
const { tidy } = require('./repo');

const BASE_FETCH_MS = 20 * 1000;

// ssh has to fail instead of asking; a command the user configured wins.
async function netOptions(repo) {
  const { env } = repo;
  const custom = env.GIT_SSH_COMMAND || env.GIT_SSH || await repo.config('core.sshCommand');
  return { timeout: repo.networkTimeout, env: custom ? env : Object.assign({}, env, { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }) };
}

const remoteNames = async (repo) => (await repo.remotes()).map((r) => r.name).filter((name) => !name.startsWith('-'));

function remoteOfRef(remotes, ref) {
  const short = String(ref || '').replace(/^refs\/remotes\//, '');
  return remotes.find((name) => short.startsWith(`${name}/`)) || null;
}

// The remote and remote ref a push of `branch` updates, and whether to record them as upstream.
async function pushTarget(repo, branch, setUpstream) {
  const [remotes, upstream, pushRemote, pushDefault, mode, autoSetup] = await Promise.all([
    remoteNames(repo), repo.upstream(branch), repo.config(`branch.${branch}.pushRemote`), repo.config('remote.pushDefault'),
    repo.config('push.default'), repo.config('push.autoSetupRemote')]);
  if (!remotes.length) throw repo.fail(409, 'this repository has no remote', { noRemote: true });
  const tracked = upstream && upstream.remote !== '.' ? upstream : null; // "." is a local branch
  const fallback = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
  const remote = pushRemote || pushDefault || (tracked && tracked.remote) || fallback;
  if (!remote || remote.startsWith('-')) {
    throw repo.fail(409, 'there are several remotes and none is the default: set an upstream from a terminal', { noUpstream: true });
  }
  const own = `refs/heads/${branch}`;
  if (setUpstream) return { remote, ref: own, track: true };
  // Triangular workflow (pulled from one remote, pushed to another): git uses the same name.
  const triangular = !!tracked && tracked.remote !== remote;
  if (mode === 'current' || triangular || (tracked && tracked.ref === own)) return { remote, ref: own, track: false };
  if (tracked && mode === 'upstream') return { remote, ref: tracked.ref, track: false };
  if (!tracked && autoSetup === 'true') return { remote, ref: own, track: true };
  const reason = tracked ? `the upstream ${tracked.short} has another name than ${branch}` : `${branch} has no upstream branch yet`;
  throw repo.fail(409, `${reason}: publish the branch to push it`, { noUpstream: true });
}

async function pushFailure(repo, result) {
  const output = tidy(result.output);
  const rejected = String(result.stdout).split('\n').filter((line) => line.startsWith('!'));
  if (rejected.length) {
    const reason = (/\(([^)]*)\)\s*$/.exec(rejected[0]) || [])[1] || 'rejected';
    if (rejected.some((line) => line.includes('[remote rejected]'))) {
      return repo.fail(422, `the remote rejected the push (${reason})`, { output });
    }
    return repo.fail(409, `the remote has commits this branch does not have (${reason}): pull first`, { diverged: true, output });
  }
  // Exit code 1 means the remote was reached (git dies with 128 otherwise), so it is the
  // pre-push hook that said no, whatever its output looks like.
  if (result.code === 1 && await repo.hasHook(['pre-push'])) {
    return repo.fail(422, 'push failed: a git hook rejected it', { hookOutput: output });
  }
  return networkFailure(repo, result, 'push') || repo.failure(result, 'push');
}

async function pushBranch(repo, branch, { setUpstream = false, forceWithLease = false } = {}) {
  const target = await pushTarget(repo, branch, setUpstream);
  // --force-if-includes: a background fetch must not quietly satisfy the lease.
  const force = forceWithLease ? ['--force-with-lease', '--force-if-includes'] : [];
  const args = ['push', '--porcelain', ...force, ...(target.track ? ['--set-upstream'] : []),
    target.remote, `refs/heads/${branch}:${target.ref}`];
  const result = await repo.write(args, await netOptions(repo));
  repo.ctx.prCache.delete(repo.id);
  if (result.code !== 0) throw await pushFailure(repo, result);
  return { ok: true, output: tidy(result.output), remote: target.remote, branch: target.ref.replace(/^refs\/heads\//, ''), setUpstream: target.track };
}

async function currentBranch(repo) {
  const branch = await repo.branch();
  if (!branch) throw repo.fail(409, 'check out a branch first: HEAD is detached', { detached: true });
  return branch;
}

async function push(repo, body) {
  const branch = await currentBranch(repo);
  if (!(await repo.head())) throw repo.fail(409, 'there is nothing to push yet');
  return pushBranch(repo, branch, { setUpstream: body.setUpstream === true, forceWithLease: body.forceWithLease === true });
}

async function pull(repo, body) {
  const branch = await currentBranch(repo);
  if (!(await repo.upstream(branch))) throw repo.fail(409, `${branch} has no upstream branch to pull from`, { noUpstream: true });
  const operation = await detectOperation(repo.gitDir);
  if (operation) throw repo.fail(409, `finish or abort the ${operation} first`, { operation });
  const args = body.rebase === true ? ['pull', '--rebase'] : ['pull', '--no-rebase', '--no-edit'];
  const result = await repo.write(args, await netOptions(repo));
  if (result.code !== 0) {
    // Once a merge or rebase is under way the remote was reached, and hooks may print anything.
    const network = !(await detectOperation(repo.gitDir)) && networkFailure(repo, result, 'pull');
    if (network) throw network;
    if (/no such ref was fetched/.test(result.output)) {
      throw repo.fail(409, 'the upstream branch no longer exists on the remote', { noUpstream: true });
    }
    if (/Not possible to fast-forward/.test(result.output)) {
      throw repo.fail(409, 'the branches have diverged and pull.ff is "only": pull with rebase', { diverged: true });
    }
    throw await commandFailure(repo, result, 'pull', ['pre-merge-commit', 'commit-msg', 'pre-rebase']);
  }
  return { ok: true, output: tidy(result.output) };
}

// The remotes this workspace depends on: those of its upstream and its base, and the default.
async function relevantRemotes(repo) {
  const remotes = await remoteNames(repo);
  const branch = await repo.branch();
  const upstream = branch && await repo.upstream(branch);
  const wanted = [upstream && upstream.remote, remoteOfRef(remotes, repo.ws.base), remotes.includes('origin') ? 'origin' : remotes[0]];
  return [...new Set(wanted)].filter((name) => remotes.includes(name));
}

async function fetch(repo) {
  const remotes = await relevantRemotes(repo);
  if (!remotes.length) throw repo.fail(409, 'this repository has no remote', { noRemote: true });
  const result = await repo.write(['fetch', '--multiple', ...remotes], await netOptions(repo));
  if (result.code !== 0) throw networkFailure(repo, result, 'fetch') || repo.failure(result, 'fetch');
  return { ok: true, output: tidy(result.output) };
}

// Best effort, so that "update from base" means the base as it is now. Offline is not an error.
async function fetchBase(repo, base) {
  const remote = remoteOfRef(await remoteNames(repo), base);
  if (!remote) return false;
  const branch = String(base).replace(/^refs\/remotes\//, '').slice(remote.length + 1);
  if (!(await repo.isBranchName(branch))) return false;
  const options = await netOptions(repo);
  const result = await repo.write(['fetch', remote, branch], { ...options, timeout: Math.min(options.timeout, BASE_FETCH_MS) });
  return result.code === 0;
}

module.exports = { push, pushBranch, pull, fetch, fetchBase, remoteOfRef, remoteNames };
