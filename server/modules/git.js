'use strict';
// Source control for a workspace: the /git/* routes. Every request names it with `ws`.
const { createContext } = require('./git/context');
const { status } = require('./git/status');
const { diff, file } = require('./git/diff');
const { stage, unstage, discard, stageHunk, unstageHunk, discardHunk } = require('./git/changes');
const { commit, checkout, abort, resume, updateFromBase } = require('./git/commit');
const { log, commitDetail, branches } = require('./git/history');
const { push, pull, fetch } = require('./git/remote');
const { pullRequest, createPullRequest } = require('./git/github');
const { commitMessage } = require('./git/ai');
const { search, replace } = require('./git/search');
const { conflict, resolve } = require('./git/conflict');
const forge = require('./git/forge/routes');

const SMALL_BODY = 64 * 1024;
const PATHS_BODY = 1024 * 1024; // thousands of paths, or of selected lines
const TEXT_BODY = 256 * 1024; // commit messages, PR descriptions
const FILE_BODY = 8 * 1024 * 1024; // the resolved text of a conflicted file

exports.register = (app) => {
  const ctx = createContext(app);
  const get = (path, handler) => app.route('GET', path, async (req, res, query) => {
    // fresh=1: a result computed before this request arrived may not answer it.
    const since = query.get('fresh') === '1' ? ctx.reads.now() : 0;
    return handler(await ctx.open(query.get('ws'), since), query, res);
  });
  const post = (path, handler, cap = SMALL_BODY) => app.route('POST', path, async (req) => {
    const body = await app.readJson(req, cap);
    return handler(await ctx.open(body.ws), body);
  });
  // Queued per worktree (index and files), or per repository for ref traffic.
  const mutation = (path, handler, cap) => post(path, (repo, body) => ctx.mutate(repo, () => handler(repo, body)), cap);
  const network = (path, handler, cap) => post(path, (repo, body) => ctx.network(repo, () => handler(repo, body)), cap);

  get('/git/status', status);
  get('/git/diff', diff);
  get('/git/file', file);
  get('/git/log', log);
  get('/git/commit', commitDetail);
  get('/git/branches', branches);
  get('/git/pr', pullRequest);
  get('/git/conflict', conflict);

  mutation('/git/stage', stage, PATHS_BODY);
  mutation('/git/unstage', unstage, PATHS_BODY);
  mutation('/git/discard', discard, PATHS_BODY);
  mutation('/git/stage-hunk', stageHunk, PATHS_BODY);
  mutation('/git/unstage-hunk', unstageHunk, PATHS_BODY);
  mutation('/git/discard-hunk', discardHunk, PATHS_BODY);
  mutation('/git/commit', commit, TEXT_BODY);
  mutation('/git/checkout', checkout);
  mutation('/git/merge-base-update', updateFromBase);
  mutation('/git/abort', abort);
  mutation('/git/continue', resume);
  mutation('/git/pull', (repo, body) => ctx.network(repo, () => pull(repo, body)));
  network('/git/push', push);
  network('/git/fetch', fetch);
  network('/git/pr/create', createPullRequest, TEXT_BODY);
  post('/git/ai/commit-message', commitMessage);
  // Project search reads only, but its pattern and options do not belong in an address.
  post('/git/search', search, TEXT_BODY);
  mutation('/git/replace', replace, PATHS_BODY);
  mutation('/git/resolve', resolve, FILE_BODY);
  // Pull request status, merge and issues, through the repository's provider.
  forge.register(app, ctx);
};
