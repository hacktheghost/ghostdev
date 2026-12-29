'use strict';
// Forge providers: where a repository's pull requests and issues live. The routes (routes.js),
// the prompts (prompts.js) and the workspace seeds (seed.js) only know this contract, so GitLab,
// Linear or Jira are added by writing a provider and listing it here.
//
// A provider exports:
//   id, name, cli            'github', 'GitHub', the program it runs (or null)
//   capabilities             which of the optional functions below it has, by name:
//                            pullRequests, checks, checkLogs, reviewThreads, merge, autoMerge,
//                            issues, issueSearch
//   mergeMethods, issueStates, pullRequestStates    the values the routes accept
//   matches(repo, remotes)   whether this repository is one of its own (may be async: a tracker
//                            that is not a git host can look at its configuration instead)
//   cliPath(repo)            path of its program, or null when it is not installed
//   signedIn(repo, remotes)  true, false or null (unknown)
//   pullRequest(repo, number|null)  -> pull request with checks and reviews, or null
//   pullRequests(repo, { state, search, limit })  -> { items, more }
//   reviewThreads(repo, pr)  -> { items, total, unresolved, truncated }
//   checkLog(repo, pr, check)       -> { text } or null
//   merge(repo, pr, { method, auto })  -> { queued, output }
//   disableAutoMerge(repo, pr)
//   remoteOf(remotes, pr.repo)      -> name of the local remote of that repository, or null
//   pullRequestRef(pr)       -> the ref on that remote that holds the head, forks included
//   issueId(value)           -> the canonical id (a string) or null when it is not valid
//   issues(repo, { state, search, limit })  -> { items, more }
//   issue(repo, id)          -> issue with body and comments
// All of them return the normalised shapes documented in docs/api.md and throw HttpErrors that
// carry a stable `code` (forge.*, pr.*, issue.*).
const github = require('./github');

const PROVIDERS = [github];

// The provider of a repository, or null.
async function forgeOf(repo) {
  const remotes = await repo.remotes();
  for (const provider of PROVIDERS) {
    if (await provider.matches(repo, remotes)) return { provider, remotes };
  }
  return { provider: null, remotes };
}

// The provider, ready to be called for `capability`.
async function requireForge(repo, capability) {
  const { provider, remotes } = await forgeOf(repo);
  if (!provider) {
    throw repo.fail(409, 'this repository has no remote on a supported host (GitHub)', { code: 'forge.none', params: {} });
  }
  if (capability && !provider.capabilities.includes(capability)) {
    throw repo.fail(501, `${provider.name} does not support this here`, { code: 'forge.unsupported', params: { provider: provider.id, capability } });
  }
  if (provider.cli && !provider.cliPath(repo)) {
    throw repo.fail(503, `the ${provider.name} CLI (${provider.cli}) is not installed`, { code: 'forge.cliMissing', params: { cli: provider.cli } });
  }
  return { provider, remotes };
}

module.exports = { forgeOf, requireForge, PROVIDERS };
