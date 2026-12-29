'use strict';
// GET /git/pr and POST /git/pr/create, through the GitHub CLI.
const { run, which } = require('./run');
const { pushBranch, remoteOfRef, remoteNames } = require('./remote');
const { isGithub, ghAvailable, tidy, firstError } = require('./repo');

const CACHE_MS = 30 * 1000;
const VIEW_MS = 15 * 1000;
const CREATE_MS = 60 * 1000;
const MAX_BODY = 64 * 1024;
const FIELDS = 'number,title,state,isDraft,url,headRefName,baseRefName,mergeable,reviewDecision,statusCheckRollup';
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const WAITING = new Set(['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED']);

// Check runs carry status and conclusion, commit statuses only a state.
function summarizeChecks(rollup) {
  const checks = { passing: 0, failing: 0, pending: 0 };
  for (const check of rollup || []) {
    const result = check.status && check.status !== 'COMPLETED' ? check.status : check.conclusion || check.state;
    if (PASSED.has(result)) checks.passing++;
    else if (!result || WAITING.has(result)) checks.pending++;
    else checks.failing++;
  }
  return checks;
}

function parsePr(stdout) {
  try {
    const { statusCheckRollup, ...pr } = JSON.parse(stdout);
    return { ...pr, checks: summarizeChecks(statusCheckRollup) };
  } catch (e) { return null; }
}

function gh(repo, args, options) {
  const bin = which('gh', repo.env);
  if (!bin) throw repo.fail(503, 'the GitHub CLI (gh) is not installed');
  return run(bin, args, { cwd: repo.root, env: repo.env, ...options });
}

// The pull request of the current branch, or null (none, no gh, not GitHub, not signed in).
async function pullRequest(repo) {
  const [remotes, branch] = await Promise.all([repo.remotes(), repo.branch()]);
  if (!branch || !ghAvailable(repo, remotes)) return null;
  const hit = repo.ctx.prCache.get(repo.id);
  if (hit && hit.branch === branch && Date.now() - hit.at < CACHE_MS) return hit.pr;
  const result = await gh(repo, ['pr', 'view', '--json', FIELDS], { timeout: VIEW_MS });
  const pr = result.code === 0 ? parsePr(String(result.stdout)) : null;
  repo.ctx.prCache.set(repo.id, { branch, at: Date.now(), pr });
  return pr;
}

// `gh pr create` needs the branch on the remote with everything that is committed.
async function pushIfNeeded(repo, branch) {
  const upstream = await repo.upstream(branch);
  const published = !!upstream && upstream.remote !== '.' && upstream.ref === `refs/heads/${branch}`;
  if (published && await repo.resolveCommit(upstream.short) && !(await repo.divergence(upstream.short, 'HEAD')).ahead) return false;
  await pushBranch(repo, branch, { setUpstream: !published });
  return true;
}

function createFailure(repo, result) {
  const output = tidy(result.output);
  if (result.timedOut) return repo.fail(504, 'gh pr create timed out');
  const existing = /already exists:?\s+(https?:\/\/\S+)/.exec(output);
  if (existing) return repo.fail(409, 'there is already a pull request for this branch', { url: existing[1] });
  if (/No commits between/i.test(output)) return repo.fail(409, 'the branch has no commits that the base does not have', { output });
  if (/gh auth login|not logged in|HTTP 401/i.test(output)) {
    return repo.fail(401, 'gh is not signed in: run "gh auth login" in a terminal', { auth: true, output });
  }
  return repo.fail(500, `gh pr create failed: ${firstError(output)}`, { output });
}

async function createPullRequest(repo, body) {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const description = body.body === undefined ? '' : body.body;
  if (!title || title.length > 256 || title.includes('\0')) throw repo.fail(400, 'a title is required (256 characters at most)');
  if (typeof description !== 'string' || Buffer.byteLength(description) > MAX_BODY) throw repo.fail(400, 'invalid body');
  if (!isGithub(repo.env, await repo.remotes())) throw repo.fail(409, 'this repository has no GitHub remote');
  if (!which('gh', repo.env)) throw repo.fail(503, 'the GitHub CLI (gh) is not installed');
  const branch = await repo.branch();
  if (!branch) throw repo.fail(409, 'check out a branch first: HEAD is detached', { detached: true });

  // "origin/main" names the branch "main" on GitHub.
  const wanted = body.base || repo.ws.base || '';
  const remote = remoteOfRef(await remoteNames(repo), wanted);
  const base = remote ? String(wanted).slice(remote.length + 1) : wanted;
  if (base && !(await repo.isBranchName(base))) throw repo.fail(400, 'invalid base branch');

  const pushed = await pushIfNeeded(repo, branch);
  const args = ['pr', 'create', `--title=${title}`, '--body-file=-', `--head=${branch}`,
    ...(base ? [`--base=${base}`] : []), ...(body.draft === true ? ['--draft'] : [])];
  const result = await gh(repo, args, { input: description, timeout: CREATE_MS });
  repo.ctx.prCache.delete(repo.id);
  if (repo.ctx.forgeCache) repo.ctx.forgeCache.drop(repo); // /git/pr/status must see the new pull request
  if (result.code !== 0) throw createFailure(repo, result);
  const url = /https?:\/\/\S+\/pull\/(\d+)/.exec(String(result.stdout));
  if (!url) throw repo.fail(500, 'gh did not report the new pull request', { output: tidy(result.output) });
  return { url: url[0], number: Number(url[1]), pushed };
}

module.exports = { pullRequest, createPullRequest };
