'use strict';
// What POST /workspaces/create needs to start a workspace from an issue or a pull request.
// Nothing is created or fetched here: routes.js posts `create`, the core does the rest.
const { slug } = require('../../../lib/names');
const { issuePrompt, pullRequestPrompt } = require('./prompts');

const NAME_CHARS = 100;
const SLUG_CHARS = 40;

// A workspace name: one line, no control characters, bounded.
function nameOf(label, title) {
  const text = `${label} ${title}`.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, NAME_CHARS).join('').trim();
}

const localBranches = async (repo) => (await repo.text(['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(Boolean);
// git cannot have both "a" and "a/b".
const clashes = (branches, name) => branches.some((b) => b === name || b.startsWith(`${name}/`) || name.startsWith(`${b}/`));

async function freeBranch(repo, wanted) {
  const branches = await localBranches(repo);
  for (let i = 1; i <= 50; i++) {
    const candidate = i === 1 ? wanted : `${wanted}-${i}`;
    if (!clashes(branches, candidate) && await repo.isBranchName(candidate)) return candidate;
  }
  return null; // the server picks one from the name
}

// The base new workspaces of this repository start from, or null for the server's default.
async function defaultBase(repo) {
  const project = repo.ws.projectId ? await repo.ctx.app.projects.get(repo.ws.projectId) : null;
  return (project && project.defaultBase) || repo.ws.base || null;
}

async function issueSeed(repo, provider, issue) {
  // "ENG-12" already says what it is; a bare number does not.
  const prefix = /^\d+$/.test(issue.id) ? `issue-${issue.id}` : slug(issue.id);
  const words = slug(issue.title).slice(0, SLUG_CHARS).replace(/[-._]+$/, '');
  const prompt = issuePrompt(provider, issue);
  return {
    provider: provider.id,
    source: { type: 'issue', id: issue.id, key: issue.key, title: issue.title, url: issue.url, state: issue.state },
    create: {
      name: nameOf(issue.key, issue.title),
      branch: await freeBranch(repo, [prefix, words].filter(Boolean).join('-')),
      base: await defaultBase(repo),
      prompt: prompt.text
    },
    promptTruncated: prompt.truncated
  };
}

async function worktreeOf(repo, branch) {
  const blocks = (await repo.text(['worktree', 'list', '--porcelain'])).split('\n\n');
  return blocks.some((block) => block.split('\n').includes(`branch refs/heads/${branch}`));
}

// `create` is the body the workspace is made with: the branch starts at the head of the pull
// request, fetched from the ref the forge keeps for it (forks included), while `base` stays the
// base branch. `checkout` says what is here already; `blocked` why it cannot be created.
async function pullRequestSeed(repo, provider, remotes, pr) {
  const usable = !!pr.head && await repo.isBranchName(pr.head);
  const remote = pr.repo ? provider.remoteOf(remotes, pr.repo) : null;
  const sha = /^[0-9a-f]{40,64}$/.test(pr.headSha || '') ? pr.headSha : null;
  const [headPresent, tracking, exists, remoteBase, localBase] = await Promise.all([
    sha ? repo.resolveCommit(sha) : null,
    usable && remote && !pr.crossRepository ? repo.resolveCommit(`refs/remotes/${remote}/${pr.head}`) : null,
    usable ? repo.query(['rev-parse', '--verify', '--quiet', `refs/heads/${pr.head}`]) : null,
    remote && pr.base ? repo.resolveCommit(`refs/remotes/${remote}/${pr.base}`) : null,
    pr.base ? repo.resolveCommit(`refs/heads/${pr.base}`) : null
  ]);
  // A fork's branch is often called like one of ours ("main"), so it gets a name of its own.
  const own = usable && !pr.crossRepository;
  const branch = own ? pr.head
    : await freeBranch(repo, `pr-${pr.number}-${slug(pr.head || '').slice(0, SLUG_CHARS)}`.replace(/[-._]+$/, '')) || `pr-${pr.number}`;
  const checkedOut = own && exists ? await worktreeOf(repo, pr.head) : false;
  const prompt = pullRequestPrompt(provider, pr);
  let blocked = null;
  if (checkedOut) blocked = { code: 'pr.branchCheckedOut', message: `branch "${pr.head}" is already checked out in a workspace or folder`, params: { branch: pr.head } };
  else if (!remote && !headPresent) blocked = { code: 'pr.noRemote', message: 'no remote of this repository points at the pull request, and its commits are not here', params: { number: pr.number } };
  const create = {
    name: nameOf(`#${pr.number}`, pr.title), branch,
    base: remoteBase ? `${remote}/${pr.base}` : localBase ? pr.base : await defaultBase(repo),
    prompt: prompt.text
  };
  if (remote) create.fetch = { remote, ref: provider.pullRequestRef(pr) };
  if (sha && (remote || headPresent)) create.start = sha;
  if (own && remote) create.upstream = `${remote}/${pr.head}`;
  if (own && exists) create.reuseBranch = true;
  return {
    provider: provider.id,
    source: { type: 'pr', id: String(pr.number), key: `#${pr.number}`, title: pr.title, url: pr.url, state: pr.state },
    create,
    promptTruncated: prompt.truncated,
    blocked,
    checkout: {
      head: pr.head, headSha: pr.headSha, base: pr.base, crossRepository: pr.crossRepository, headOwner: pr.headOwner,
      remote, ref: provider.pullRequestRef(pr),
      // The remote-tracking branch, when it is at the head of the pull request.
      trackingRef: tracking && tracking === sha ? `${remote}/${pr.head}` : null,
      headPresent: !!headPresent,
      branchExists: !!exists, branchAtHead: !!exists && exists === sha,
      branchCheckedOut: checkedOut
    }
  };
}

module.exports = { issueSeed, pullRequestSeed };
